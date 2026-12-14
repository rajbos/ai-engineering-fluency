/**
 * PA-03 (docs/SECURITY-TESTING.md): prototype-pollution fuzz through the parsers and merge helpers.
 *
 * Session files are untrusted input. Any string read from one (a tool, MCP server, skill or
 * thinking-effort name, a task category, or a file path whose "extension" becomes a key) may be
 * used as a bracket-notation key into a plain accumulator object. These tests feed the classic
 * gadget keys through the real entry points and assert that:
 *   - `Object.prototype` and the global `Object` gain no properties;
 *   - no accumulator ends up with an own `__proto__` / `constructor` / `prototype` key;
 *   - every count stays a finite number (a key like `toString` must not start from the
 *     inherited function and turn the count into a string).
 *
 * All inputs are synthetic; no files are read from disk.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { analyzeSessionUsage, createEmptySessionUsageAnalysis, type UsageAnalysisDeps } from '../usageAnalysis';
import { createEmptyUsageAnalysisPeriod, mergeUsageAnalysis } from '../usageAnalysisMerge';
import { _mergeLanguageUsage, _temMergeLocUsage, extractEditMetrics } from '../enhancedMetrics';
import { addKeyedCount, isUnsafeObjectKey, ownEntry } from '../utils/protoGuard';
import { createLatencyHistogram, recordLatencyMs } from '../latencyHistogram';
import type { LanguageUsage, SessionUsageAnalysis } from '../types';
import type { SessionRequestRaw } from '../usageAnalysisTypes';

const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/** Inherited members of a plain object: safe to store, but must not be read as a starting value. */
const INHERITED_KEYS = ['toString', 'hasOwnProperty', 'valueOf'] as const;

/**
 * Snapshot the own property names of `Object.prototype` and `Object`, run `fn`, then assert
 * nothing was added. Any added property is removed afterwards so one failure cannot cascade
 * into unrelated tests in the same process.
 */
async function assertNoPollution(fn: () => unknown | Promise<unknown>): Promise<void> {
	const targets: Array<[string, object]> = [['Object.prototype', Object.prototype], ['Object', Object]];
	const before = targets.map(([, t]) => new Set(Reflect.ownKeys(t)));
	try {
		await fn();
	} finally {
		targets.forEach(([name, t], i) => {
			const added = Reflect.ownKeys(t).filter(k => !before[i].has(k));
			for (const k of added) { delete (t as Record<PropertyKey, unknown>)[k]; }
			assert.deepEqual(added.map(String), [], `${name} gained properties`);
		});
	}
	assert.equal(({} as Record<string, unknown>).linesAdded, undefined, 'plain objects must not inherit linesAdded');
	assert.equal(({} as Record<string, unknown>).count, undefined, 'plain objects must not inherit count');
}

/** No own unsafe key, and every value is a finite number. */
function assertCleanCountMap(label: string, map: Record<string, unknown> | undefined): void {
	assert.ok(map, `${label} should exist`);
	for (const key of UNSAFE_KEYS) {
		assert.equal(Object.hasOwn(map!, key), false, `${label} must not have an own "${key}" key`);
	}
	for (const [key, value] of Object.entries(map!)) {
		assert.equal(typeof value, 'number', `${label}["${key}"] must be a number, got ${typeof value}`);
		assert.ok(Number.isFinite(value as number), `${label}["${key}"] must be finite`);
	}
}

function assertCleanLanguageUsage(label: string, usage: LanguageUsage | undefined): void {
	assert.ok(usage, `${label} should exist`);
	for (const key of UNSAFE_KEYS) {
		assert.equal(Object.hasOwn(usage!, key), false, `${label} must not have an own "${key}" key`);
	}
	for (const [ext, entry] of Object.entries(usage!)) {
		assert.ok(Number.isFinite(entry.linesAdded) && Number.isFinite(entry.linesRemoved), `${label}["${ext}"] must hold finite counts`);
	}
}

/** A JSON-parsed map, so "__proto__" is a genuine own key, the way untrusted JSON really arrives. */
function hostileCounts(value: number): Record<string, number> {
	const keys = [...UNSAFE_KEYS, ...INHERITED_KEYS, 'normal'];
	return JSON.parse(`{${keys.map(k => `"${k}": ${value}`).join(',')}}`) as Record<string, number>;
}

function makeDeps(): UsageAnalysisDeps {
	return {
		warn: () => { /* ignore */ },
		modelPricing: {},
		tokenEstimators: {},
		toolNameMap: {},
		ecosystems: [],
	} as unknown as UsageAnalysisDeps;
}

const HOSTILE_PATHS = ['/repo/__proto__', '/repo/a.constructor', '/repo/b.prototype', '/repo/C:\\x\\__proto__', '/repo/d.toString', '/repo/e.ts'];

// ── protoGuard helpers ─────────────────────────────────────────────────────────────────

test('PA-03 protoGuard: isUnsafeObjectKey flags exactly the gadget keys', () => {
	for (const key of UNSAFE_KEYS) { assert.equal(isUnsafeObjectKey(key), true, key); }
	for (const key of [...INHERITED_KEYS, '', 'proto', '__proto', 'Constructor', 'gpt-4o']) {
		assert.equal(isUnsafeObjectKey(key), false, key);
	}
});

test('PA-03 protoGuard: addKeyedCount skips gadget keys and never starts from an inherited member', async () => {
	const map: Record<string, number> = {};
	await assertNoPollution(() => {
		for (const key of [...UNSAFE_KEYS, ...INHERITED_KEYS]) {
			addKeyedCount(map, key, 2);
			addKeyedCount(map, key, 3);
		}
	});
	assertCleanCountMap('map', map);
	for (const key of INHERITED_KEYS) { assert.equal(map[key], 5, key); }
});

test('PA-03 protoGuard: ownEntry returns undefined for gadget keys and an own entry otherwise', async () => {
	const map: Record<string, { n: number }> = {};
	await assertNoPollution(() => {
		for (const key of UNSAFE_KEYS) { assert.equal(ownEntry(map, key, () => ({ n: 0 })), undefined, key); }
		const entry = ownEntry(map, 'toString', () => ({ n: 0 }));
		assert.ok(entry);
		entry!.n++;
		assert.equal(ownEntry(map, 'toString', () => ({ n: 0 })), entry, 'second call returns the same own entry');
	});
	assert.deepEqual(Object.keys(map), ['toString']);
});

// ── Parsers: file paths from a session become language-usage keys ─────────────────────

test('PA-03 Copilot Chat JSON: textEditGroup on a file named __proto__/constructor does not pollute', async () => {
	const session = {
		version: 3,
		creationDate: Date.parse('2026-05-01T10:00:00Z'),
		requests: [{
			message: { text: 'edit' },
			timestamp: Date.parse('2026-05-01T10:00:00Z'),
			response: HOSTILE_PATHS.map(path => ({
				kind: 'textEditGroup',
				uri: { path },
				edits: [[{ text: 'a\nb\n', range: { startLineNumber: 1, endLineNumber: 3 } }]],
			})),
		}],
	};
	let analysis: SessionUsageAnalysis | undefined;
	await assertNoPollution(async () => {
		analysis = await analyzeSessionUsage(makeDeps(), '/home/user/workspaceStorage/x/chatSessions/s.json', JSON.stringify(session));
	});
	assertCleanLanguageUsage('editScope.languageUsage', analysis!.editScope?.languageUsage);
	assert.deepEqual(analysis!.editScope?.languageUsage?.['ts'], { linesAdded: 2, linesRemoved: 2 });
	assert.deepEqual(analysis!.editScope?.languageUsage?.['tostring'], { linesAdded: 2, linesRemoved: 2 });
});

test('PA-03 extractEditMetrics: a hostile file name is skipped, the request totals still count it', async () => {
	const req = {
		response: [{ kind: 'textEditGroup', uri: { path: '/repo/__proto__' }, edits: [[{ text: 'x\n' }]] }],
	} as unknown as SessionRequestRaw;
	let metrics: ReturnType<typeof extractEditMetrics> | undefined;
	await assertNoPollution(() => { metrics = extractEditMetrics(req); });
	assert.equal(metrics!.linesAdded, 1);
	assert.deepEqual(Object.keys(metrics!.languageUsage), []);
});

test('PA-03 Copilot CLI JSONL: edit/apply_patch on files named __proto__/constructor does not pollute', async () => {
	const patch = (path: string) => ['*** Begin Patch', `*** Add File: ${path}`, '+one', '+two', '*** End Patch', ''].join('\n');
	const events: unknown[] = [{ type: 'session.start', data: { selectedModel: 'gpt-5' }, timestamp: '2026-05-01T10:00:00Z' }];
	HOSTILE_PATHS.forEach((path, i) => {
		events.push(
			{ type: 'tool.execution_start', data: { toolCallId: `e${i}`, toolName: 'edit', arguments: { path, old_str: 'x', new_str: 'y' } } },
			{ type: 'tool.execution_complete', data: { toolCallId: `e${i}`, success: true } },
			{ type: 'tool.execution_start', data: { toolCallId: `p${i}`, toolName: 'apply_patch', arguments: patch(path) } },
			{ type: 'tool.execution_complete', data: { toolCallId: `p${i}`, success: true } },
			{ type: 'tool.execution_start', data: { toolCallId: `t${i}`, toolName: UNSAFE_KEYS[i % UNSAFE_KEYS.length], mcpServerName: UNSAFE_KEYS[(i + 1) % UNSAFE_KEYS.length], arguments: {} } },
			{ type: 'tool.execution_complete', data: { toolCallId: `t${i}`, success: true } },
		);
	});
	const content = events.map(e => JSON.stringify(e)).join('\n');
	let analysis: SessionUsageAnalysis | undefined;
	await assertNoPollution(async () => {
		analysis = await analyzeSessionUsage(makeDeps(), '/home/user/.copilot/session-state/abc/events.jsonl', content);
	});
	assertCleanLanguageUsage('editScope.languageUsage', analysis!.editScope?.languageUsage);
	assert.ok(analysis!.editScope?.languageUsage?.['ts'], 'the ordinary file is still counted');
	assertCleanCountMap('toolCalls.byTool', analysis!.toolCalls.byTool);
	assertCleanCountMap('mcpTools.byServer', analysis!.mcpTools.byServer);
	assertCleanCountMap('mcpTools.byTool', analysis!.mcpTools.byTool);
});

// ── Merge helpers: per-session analyses (possibly read back from a JSON cache) into a period ──

test('PA-03 mergeUsageAnalysis: hostile keys in every keyed map are skipped, inherited names count correctly', async () => {
	const analysis = createEmptySessionUsageAnalysis();
	analysis.toolCalls.byTool = hostileCounts(2);
	analysis.toolCalls.outputTokensByTool = hostileCounts(10);
	analysis.toolCalls.completedByTool = hostileCounts(1);
	analysis.toolCalls.failuresByTool = hostileCounts(1);
	analysis.mcpTools.byServer = hostileCounts(3);
	analysis.mcpTools.byTool = hostileCounts(3);
	analysis.mcpTools.completedByServer = hostileCounts(1);
	analysis.mcpTools.failuresByServer = hostileCounts(1);
	analysis.skillCalls = { total: 1, byName: hostileCounts(1) };
	analysis.contextReferences.byKind = hostileCounts(4);
	analysis.contextReferences.byPath = hostileCounts(4);
	analysis.thinkingEffort = { byEffort: hostileCounts(5), switchCount: 0 } as unknown as SessionUsageAnalysis['thinkingEffort'];
	const histogram = createLatencyHistogram();
	recordLatencyMs(histogram, 120);
	const latency = JSON.parse(JSON.stringify(Object.fromEntries([...UNSAFE_KEYS, 'toString', 'normal'].map(k => [k, histogram]))));
	analysis.toolCalls.latencyByTool = latency;
	analysis.mcpTools.latencyByServer = JSON.parse(JSON.stringify(latency));
	analysis.taskClassification = { ...analysis.taskClassification!, primaryCategory: '__proto__' } as unknown as SessionUsageAnalysis['taskClassification'];

	const period = createEmptyUsageAnalysisPeriod();
	await assertNoPollution(() => {
		mergeUsageAnalysis(period, analysis, 'VS Code');
		mergeUsageAnalysis(period, analysis, 'VS Code');
	});

	const maps: Array<[string, Record<string, unknown> | undefined]> = [
		['toolCalls.byTool', period.toolCalls.byTool],
		['toolCalls.outputTokensByTool', period.toolCalls.outputTokensByTool],
		['toolCalls.completedByTool', period.toolCalls.completedByTool],
		['toolCalls.failuresByTool', period.toolCalls.failuresByTool],
		['mcpTools.byServer', period.mcpTools.byServer],
		['mcpTools.byTool', period.mcpTools.byTool],
		['mcpTools.completedByServer', period.mcpTools.completedByServer],
		['mcpTools.failuresByServer', period.mcpTools.failuresByServer],
		['skillCalls.byName', period.skillCalls?.byName],
		['contextReferences.byKind', period.contextReferences.byKind],
		['contextReferences.byPath', period.contextReferences.byPath],
		['thinkingEffortUsage.byEffort', period.thinkingEffortUsage?.byEffort],
		['taskCategoryPrimarySessions', period.taskCategoryPrimarySessions],
	];
	for (const [label, map] of maps) { assertCleanCountMap(label, map); }
	assert.equal(period.toolCalls.byTool['toString'], 4, 'an inherited name is counted from zero');
	assert.equal(period.mcpTools.byServer['hasOwnProperty'], 6);
	assert.equal(period.thinkingEffortUsage?.byEffort['valueOf'], 10);
	assert.equal(period.toolCalls.byTool['normal'], 4);

	for (const [label, map] of [['toolCalls.latencyByTool', period.toolCalls.latencyByTool], ['mcpTools.latencyByServer', period.mcpTools.latencyByServer]] as const) {
		for (const key of UNSAFE_KEYS) { assert.equal(Object.hasOwn(map ?? {}, key), false, `${label} own "${key}"`); }
		assert.equal(map?.['toString']?.count, 2, `${label}.toString merged twice`);
		assert.equal(map?.['normal']?.count, 2, `${label}.normal merged twice`);
	}
});

test('PA-03 language-usage merges: JSON-cached hostile extensions are skipped', async () => {
	const source = JSON.parse(`{${[...UNSAFE_KEYS, 'tostring', 'ts'].map(k => `"${k}": {"linesAdded": 1, "linesRemoved": 1}`).join(',')}}`) as LanguageUsage;
	const a: LanguageUsage = {};
	const b: LanguageUsage = {};
	await assertNoPollution(() => {
		_mergeLanguageUsage(a, source);
		_mergeLanguageUsage(a, source);
		_temMergeLocUsage(b, source);
	});
	assertCleanLanguageUsage('_mergeLanguageUsage', a);
	assertCleanLanguageUsage('_temMergeLocUsage', b);
	assert.deepEqual(a['ts'], { linesAdded: 2, linesRemoved: 2 });
	assert.deepEqual(Object.keys(b).sort(), ['tostring', 'ts']);
});
