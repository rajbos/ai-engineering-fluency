/**
 * Reading the VS Code extension's session-cache snapshot for another host (the desktop app):
 * envelope checks, per-entry currency against the file's stat, and conversion to the CLI/desktop
 * session parse. Fixture snapshots live in temp dirs; nothing reads a real VS Code profile.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	EXTENSION_SESSION_CACHE_MIN_VERSION,
	convertExtensionSessionEntry,
	dailyFractionsFromRollups,
	dailyInteractionsFromRollups,
	dailyExactUsageFromRollups,
	dailyChargesCoverSession,
	dailyRollupsCoverSession,
	reconcileDailyRollups,
	getExtensionOtelIndexSnapshotPaths,
	getExtensionSessionCacheSnapshotPaths,
	isExtensionEntryCurrent,
	readExtensionSessionCacheSnapshot,
} from '../extensionSessionCache';
import { createEmptyTaskClassificationResult } from '../taskClassification';
import type { SessionFileCache, SessionUsageAnalysis } from '../types';
import { buildExactDailyRollups } from '../exactDailyRollups';
import { addSessionToDailyStats, sortedDailyStats } from '../statsHelpers';
import type { DailyTokenStats } from '../types';

function tempDir(t: import('node:test').TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-cache-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** A file's content and mtime read through one open handle, so both describe the same file. */
function readFileState(file: string): { text: string; mtimeMs: number } {
	const fd = fs.openSync(file, 'r');
	try {
		return { text: fs.readFileSync(fd, 'utf8'), mtimeMs: fs.fstatSync(fd).mtimeMs };
	} finally {
		fs.closeSync(fd);
	}
}

function writeSnapshot(dir: string, envelope: unknown): string {
	const file = path.join(dir, 'cache_prod.snapshot.json');
	fs.writeFileSync(file, typeof envelope === 'string' ? envelope : JSON.stringify(envelope));
	return file;
}

const envelope = (entries: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
	schemaVersion: 1, cacheVersion: EXTENSION_SESSION_CACHE_MIN_VERSION, cacheId: 'prod', generatedAt: 1_000, entryCount: Object.keys(entries).length, entries, ...overrides,
});

/** A usage analysis with the parts the conversion reads; the rest is irrelevant to it. */
function analysis(overrides: Partial<SessionUsageAnalysis> = {}): SessionUsageAnalysis {
	return {
		toolCalls: { total: 3, byTool: { read_file: 2, runSubagent: 1 }, failuresByTool: { read_file: 1 } },
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		taskClassification: { ...createEmptyTaskClassificationResult(), primaryCategory: 'Debugging', turnCount: 2, categoryShares: { ...createEmptyTaskClassificationResult().categoryShares, Conversation: 0, Debugging: 1 } },
		editScope: { singleFileEdits: 1, multiFileEdits: 0, totalEditedFiles: 1, avgFilesPerSession: 1, linesAdded: 12, linesRemoved: 4, languageUsage: { TypeScript: { linesAdded: 12, linesRemoved: 4 } } },
		sessionDuration: { totalDurationMs: 60_000, avgDurationMs: 60_000, avgFirstProgressMs: 0, avgTotalElapsedMs: 0, avgWaitTimeMs: 0, activeDurationMs: 30_000 },
		...overrides,
	} as unknown as SessionUsageAnalysis;
}

function entry(overrides: Partial<SessionFileCache> = {}): SessionFileCache {
	return {
		tokens: 900,
		actualTokens: 1_000,
		thinkingTokens: 50,
		interactions: 4,
		modelUsage: { 'gpt-5': { inputTokens: 800, outputTokens: 200 } },
		mtime: 1_790_000_000_123,
		size: 2048,
		usageAnalysis: analysis(),
		title: 'Fix the flaky test',
		repository: 'https://github.com/example/repo',
		repositoryResolved: true,
		copilotExactCostDollars: 0.04,
		dailyRollups: {
			'2026-11-01': { tokens: 300, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: {} },
			'2026-11-02': { tokens: 600, actualTokens: 0, thinkingTokens: 0, interactions: 3, modelUsage: {} },
		},
		...overrides,
	} as SessionFileCache;
}

test('snapshot paths: each VS Code edition\'s global storage, per platform, prod cache only', () => {
	assert.deepEqual(getExtensionSessionCacheSnapshotPaths({ platform: 'win32', homedir: 'C:\\Users\\u', appData: 'D:\\Roaming' }).map(p => p.replace(/\\/g, '/')), [
		'D:/Roaming/Code/User/globalStorage/robbos.ai-engineering-fluency/cache_prod.snapshot.json',
		'D:/Roaming/Code - Insiders/User/globalStorage/robbos.ai-engineering-fluency/cache_prod.snapshot.json',
	]);
	assert.match(getExtensionSessionCacheSnapshotPaths({ platform: 'win32', homedir: 'C:\\Users\\u' })[0].replace(/\\/g, '/'), /^C:\/Users\/u\/AppData\/Roaming\/Code\//);
	assert.match(getExtensionSessionCacheSnapshotPaths({ platform: 'darwin', homedir: '/Users/u' })[1].replace(/\\/g, '/'), /^\/Users\/u\/Library\/Application Support\/Code - Insiders\//);
	assert.match(getExtensionSessionCacheSnapshotPaths({ platform: 'linux', homedir: '/home/u', xdgConfigHome: '/cfg' })[0].replace(/\\/g, '/'), /^\/cfg\/Code\//);
	assert.match(getExtensionOtelIndexSnapshotPaths({ platform: 'linux', homedir: '/home/u' })[0].replace(/\\/g, '/'), /^\/home\/u\/\.config\/Code\/User\/globalStorage\/robbos\.ai-engineering-fluency\/copilot-cli-otel-index\.json$/);
});

test('a well-formed snapshot is read; unsafe keys are dropped; the file is not modified', async t => {
	const dir = tempDir(t);
	const text = `{"schemaVersion":1,"cacheVersion":${EXTENSION_SESSION_CACHE_MIN_VERSION + 1},"cacheId":"prod","generatedAt":42,"entries":{"C:/a.jsonl":{"tokens":1},"__proto__":{"tokens":2}}}`;
	const file = writeSnapshot(dir, text);
	const before = readFileState(file);
	const result = await readExtensionSessionCacheSnapshot(file);
	assert.equal(result.ok, true);
	if (!result.ok) { return; }
	assert.equal(result.snapshot.cacheVersion, EXTENSION_SESSION_CACHE_MIN_VERSION + 1, 'a newer extension build is accepted');
	assert.equal(result.snapshot.generatedAt, 42);
	assert.deepEqual([...result.snapshot.entries.keys()], ['C:/a.jsonl']);
	assert.equal(before.text, text);
	assert.deepEqual(readFileState(file), before, 'the snapshot is not modified');
});

test('unusable snapshots are skipped with a reason, never thrown', async t => {
	const dir = tempDir(t);
	const cases: Array<[unknown, string]> = [
		['{"schemaVersion":1,"entries":{', 'corrupt'],
		['', 'corrupt'],
		[envelope({}, { schemaVersion: 2 }), 'schema'],
		[envelope({}, { entries: [] }), 'schema'],
		[{ schemaVersion: 1, cacheVersion: EXTENSION_SESSION_CACHE_MIN_VERSION }, 'schema'],
		[envelope({}, { cacheId: 'dev' }), 'cache-id'],
		[envelope({}, { cacheVersion: EXTENSION_SESSION_CACHE_MIN_VERSION - 1 }), 'cache-version'],
		[envelope({}, { cacheVersion: '89' }), 'cache-version'],
	];
	for (const [content, reason] of cases) {
		const result = await readExtensionSessionCacheSnapshot(writeSnapshot(dir, content));
		assert.equal(result.ok, false, JSON.stringify(content));
		if (!result.ok) { assert.equal(result.reason, reason, JSON.stringify(content)); }
	}
	const missing = await readExtensionSessionCacheSnapshot(path.join(dir, 'nope', 'cache_prod.snapshot.json'));
	assert.deepEqual(missing.ok ? null : missing.reason, 'missing');
	const versionOverride = await readExtensionSessionCacheSnapshot(writeSnapshot(dir, envelope({}, { cacheVersion: 80 })), { minCacheVersion: 80 });
	assert.equal(versionOverride.ok, true, 'the version gate is adjustable for callers that know better');
});

test('snapshots from before the Visual Studio session limits (v101) are refused, so over-limit sessions lose their old counts', async t => {
	const result = await readExtensionSessionCacheSnapshot(writeSnapshot(tempDir(t), envelope({}, { cacheVersion: 101 })));
	assert.equal(result.ok ? 'used' : result.reason, 'cache-version');
});

test('an entry is current only for the same size and mtime (to the millisecond), and only when it is a full parse', () => {
	const stat = { mtimeMs: 1_790_000_000_123.4567, size: 2048 };
	assert.equal(isExtensionEntryCurrent(entry(), stat), true, 'the extension stores whole milliseconds');
	assert.equal(isExtensionEntryCurrent(entry(), { ...stat, mtimeMs: 1_790_000_000_122.9 }), true);
	assert.equal(isExtensionEntryCurrent(entry(), { ...stat, mtimeMs: 1_790_000_000_125 }), false, 'file written since');
	assert.equal(isExtensionEntryCurrent(entry(), { ...stat, size: 2049 }), false, 'file grew');
	assert.equal(isExtensionEntryCurrent(entry({ detailsOnly: true }), stat), false, 'details-only placeholder');
	assert.equal(isExtensionEntryCurrent(entry({ size: undefined }), stat), false);
	assert.equal(isExtensionEntryCurrent(entry({ usageAnalysis: undefined }), stat), false);
	assert.equal(isExtensionEntryCurrent({ ...entry(), tokens: 'many' }, stat), false);
	assert.equal(isExtensionEntryCurrent({ ...entry(), interactions: -1 }, stat), false);
	assert.equal(isExtensionEntryCurrent(null, stat), false);
	assert.equal(isExtensionEntryCurrent([], stat), false);
});

test('daily rollups are validated before an entry is accepted or converted', () => {
	const stat = { mtimeMs: 1_790_000_000_123.4567, size: 2048 };
	const validRollup = entry().dailyRollups!['2026-11-01'];
	const invalidRollups: unknown[] = [
		{ 'not-a-day': validRollup },
		{ '2026-02-31': validRollup },
		{ '2026-11-01': null },
		{ '2026-11-01': { ...validRollup, tokens: 'many' } },
		{ '2026-11-01': { ...validRollup, modelUsage: { 'gpt-5': null } } },
	];
	for (const dailyRollups of invalidRollups) {
		assert.equal(isExtensionEntryCurrent({ ...entry(), dailyRollups }, stat), false, JSON.stringify(dailyRollups));
	}

	const malformed = { ...entry(), dailyRollups: { '2026-11-01': null } } as unknown as SessionFileCache;
	const malformedData = convertExtensionSessionEntry(malformed, new Date(2026, 10, 20, 12)).data;
	assert.equal(malformedData.dailyRollups, undefined);
	const emptyData = convertExtensionSessionEntry(entry({ dailyRollups: {} }), new Date(2026, 10, 20, 12)).data;
	assert.equal(emptyData.dailyRollups, undefined);
	assert.deepEqual(emptyData.dailyFractions, { '2026-11-20': 1 });
});

test('day fractions come from the per-day token split, else interactions, else the file\'s day', () => {
	const fallback = new Date(2026, 10, 20, 12);
	assert.deepEqual(dailyFractionsFromRollups(entry().dailyRollups, fallback), { '2026-11-01': 1 / 3, '2026-11-02': 2 / 3 });
	assert.deepEqual(dailyFractionsFromRollups({
		'2026-11-03': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: {} },
		'2026-11-04': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 3, modelUsage: {} },
	}, fallback), { '2026-11-03': 0.25, '2026-11-04': 0.75 });
	assert.deepEqual(dailyFractionsFromRollups(undefined, fallback), { '2026-11-20': 1 });
	assert.deepEqual(dailyFractionsFromRollups({ 'not-a-day': { tokens: 5 }, '2026-11-05': 'junk' }, fallback), { '2026-11-20': 1 });
});

test('per-day turns come from the rollups, so token-share fractions keep each day\'s own turns', () => {
	// A Copilot CLI session placed by its usage records: 90% of tokens on the day with one turn.
	const rollups = {
		'2026-11-01': { tokens: 9_000, actualTokens: 9_000, thinkingTokens: 0, interactions: 1, modelUsage: {} },
		'2026-11-02': { tokens: 1_000, actualTokens: 1_000, thinkingTokens: 0, interactions: 2, modelUsage: {} },
		'2026-11-03': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {} },
	};
	const { data } = convertExtensionSessionEntry(entry({ interactions: 3, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.deepEqual(data.dailyFractions, { '2026-11-01': 0.9, '2026-11-02': 0.1 });
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 1, '2026-11-02': 2 });
	assert.equal(dailyInteractionsFromRollups(undefined), undefined);
	assert.equal(dailyInteractionsFromRollups({ '2026-11-01': { interactions: 0 } }), undefined, 'no turns counted, none carried');
	assert.deepEqual(dailyInteractionsFromRollups({ 'not-a-day': { interactions: 2 }, '2026-11-05': { interactions: -1 }, '2026-11-06': { interactions: 4 } }), { '2026-11-06': 4 });
});

test('per-day usage comes from the rollups, so rollups rebuilt from the import match the extension\'s', () => {
	// A Copilot CLI session placed by its usage records: Opus on the first day, Luna on the second.
	const rollups = {
		'2026-11-01': { tokens: 9_000, actualTokens: 9_000, thinkingTokens: 0, cachedReadTokens: 6_000, interactions: 1, copilotExactCostDollars: 0.09, modelUsage: { 'claude-opus-5.5': { inputTokens: 8_800, outputTokens: 200, cachedReadTokens: 6_000, sessions: 0 } } },
		'2026-11-02': { tokens: 1_000, actualTokens: 1_000, thinkingTokens: 0, cachedReadTokens: 0, interactions: 2, copilotExactCostDollars: 0.01, modelUsage: { 'gpt-6-luna': { inputTokens: 950, outputTokens: 50, sessions: 0 } } },
	};
	const modelUsage = { 'claude-opus-5.5': { inputTokens: 8_800, outputTokens: 200, cachedReadTokens: 6_000, sessions: 0 }, 'gpt-6-luna': { inputTokens: 950, outputTokens: 50, sessions: 0 } };
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 10_000, interactions: 3, modelUsage, copilotExactCostDollars: 0.1, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.equal(data.dailyExactUsage?.['2026-11-01'].nanoAiu, 9_000_000_000);
	assert.equal(data.dailyExactUsage?.['2026-11-02'].cacheReadTokens, 0);

	const rebuilt = buildExactDailyRollups({
		dailyUsage: data.dailyExactUsage!,
		dailyInteractions: data.dailyInteractions!,
		totals: { tokens: data.tokens, actualTokens: data.actualTokens, thinkingTokens: 0, cacheReadTokens: 6_000, modelUsage: data.modelUsage, exactCostDollars: data.copilotNanoAiu * 1e-11 },
	})!;
	assert.deepEqual(rebuilt['2026-11-01'].modelUsage, rollups['2026-11-01'].modelUsage, 'each day keeps its own models, not a token share of both');
	assert.deepEqual(rebuilt['2026-11-02'].modelUsage, rollups['2026-11-02'].modelUsage);
	assert.equal(rebuilt['2026-11-02'].interactions, 2);
	assert.ok(Math.abs(rebuilt['2026-11-01'].copilotExactCostDollars! - 0.09) < 1e-12);
	assert.equal(rebuilt['2026-11-01'].cachedReadTokens, 6_000);
});

test('import to daily stats: a day with turns and no tokens keeps its turns and gets no tokens', () => {
	const rollups = {
		'2026-11-01': { tokens: 1_000, actualTokens: 1_000, thinkingTokens: 0, interactions: 1, modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } } },
		'2026-11-02': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: {} },
	};
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 1_000, interactions: 3, modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } }, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.deepEqual(data.dailyFractions, { '2026-11-01': 1 }, 'the turn-only day has no token share');
	const map = new Map<string, DailyTokenStats>();
	addSessionToDailyStats(map, { editorType: 'Copilot CLI', tokens: data.tokens, interactions: data.interactions, modelUsage: data.modelUsage, dailyFractions: data.dailyFractions, dailyInteractions: data.dailyInteractions });
	const days = sortedDailyStats(map);
	assert.deepEqual(days.map(d => [d.date, d.tokens, d.interactions]), [['2026-11-01', 1_000, 1], ['2026-11-02', 0, 2]], 'all 3 turns counted');
	assert.deepEqual(days[1].modelUsage, {}, 'no zero-token model rows on the turn-only day');
});

test('accepted per-day usage also sets the day fractions, from actual tokens rather than estimated ones', () => {
	const rollups = {
		'2026-11-01': { tokens: 100, actualTokens: 9_990, thinkingTokens: 0, interactions: 1, copilotExactCostDollars: 0.09, modelUsage: { m: { inputTokens: 9_990, outputTokens: 0, sessions: 0 } } },
		'2026-11-02': { tokens: 0, actualTokens: 10, thinkingTokens: 0, interactions: 1, copilotExactCostDollars: 0.01, modelUsage: { m: { inputTokens: 10, outputTokens: 0, sessions: 0 } } },
	};
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 10_000, modelUsage: { m: { inputTokens: 10_000, outputTokens: 0, sessions: 0 } }, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.ok(data.dailyExactUsage);
	assert.ok(Math.abs(data.dailyFractions['2026-11-01'] - 0.999) < 1e-12, JSON.stringify(data.dailyFractions));
	assert.ok(Math.abs(data.dailyFractions['2026-11-02'] - 0.001) < 1e-12, 'the second day keeps its share, not 0 from its estimated tokens');
});

test('per-day usage is carried only when the rollups account for the session\'s exact total', () => {
	assert.equal('dailyExactUsage' in convertExtensionSessionEntry(entry(), new Date()).data, false, 'rollups with no actual tokens: none carried');
	const partial = { '2026-11-01': { tokens: 0, actualTokens: 400, interactions: 1, modelUsage: {} } };
	assert.equal(dailyExactUsageFromRollups(partial, 1_000), undefined, 'rollups covering 40% would misplace the rest');
	assert.equal(dailyExactUsageFromRollups(partial, 0), undefined, 'an estimated session has no exact total to place');
	const junk = dailyExactUsageFromRollups({
		'not-a-day': { actualTokens: 5 },
		'2026-11-02': { actualTokens: 1_000, modelUsage: { good: { inputTokens: 900, outputTokens: 100 }, bad: { inputTokens: 'x', outputTokens: 1 }, ['__proto__']: { inputTokens: 1, outputTokens: 1 } } },
	}, 1_000)!;
	assert.deepEqual(Object.keys(junk), ['2026-11-02']);
	assert.deepEqual(Object.keys(junk['2026-11-02'].modelUsage), ['good'], 'malformed and unsafe model keys are dropped');
});

test('conversion: totals, exact billing, view attributes and the Efficiency slice', () => {
	const lastModified = new Date(2026, 10, 20, 12);
	const { data, usageAnalysis } = convertExtensionSessionEntry(entry(), lastModified);
	assert.equal(data.tokens, 1_000, 'the actual total wins, as in the desktop\'s own parse');
	assert.equal(data.actualTokens, 1_000);
	assert.equal(data.thinkingTokens, 50);
	assert.equal(data.interactions, 4);
	assert.deepEqual(data.modelUsage, { 'gpt-5': { inputTokens: 800, outputTokens: 200 } });
	assert.equal(data.copilotNanoAiu, 4_000_000_000, '$0.04 at 1e-11 $/nanoAIU');
	assert.deepEqual(data.dailyFractions, { '2026-11-01': 1 / 3, '2026-11-02': 2 / 3 });
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 1, '2026-11-02': 3 });
	assert.equal(data.repository, 'https://github.com/example/repo');
	assert.equal(data.taskCategory, 'Debugging');
	assert.equal(data.linesAdded, 12);
	assert.equal(data.linesRemoved, 4);
	assert.deepEqual(data.languageUsage, { TypeScript: { linesAdded: 12, linesRemoved: 4 } });
	assert.equal(data.subAgentCalls, 1);
	assert.equal(data.viewAttributesResolved, true);
	assert.deepEqual(data.usageAnalysis?.toolCalls, { total: 3, byTool: {}, failuresByTool: { read_file: 1 } }, 'trimmed like the desktop\'s own cache');
	assert.equal(data.usageAnalysis?.sessionDuration?.activeDurationMs, 30_000);
	assert.equal(usageAnalysis.toolCalls.total, 3, 'the full analysis is handed back for the usage stats');
});

test('conversion: estimated totals, no repository, unresolved attributes, no billing', () => {
	const { data } = convertExtensionSessionEntry(entry({
		actualTokens: 0, repository: '', repositoryResolved: undefined, copilotExactCostDollars: undefined, thinkingTokens: undefined,
		usageAnalysis: analysis({ editScope: undefined, toolCalls: { total: 0, byTool: {} } } as Partial<SessionUsageAnalysis>),
	}), new Date());
	assert.equal(data.tokens, 900);
	assert.equal(data.actualTokens, 0);
	assert.equal(data.thinkingTokens, 0);
	assert.equal(data.copilotNanoAiu, 0);
	assert.equal('repository' in data, false, 'no repository is absent, as in the desktop\'s parse');
	assert.equal(data.viewAttributesResolved, undefined, 'without a repository lookup the desktop still resolves the view attributes itself');
	const noneFound = convertExtensionSessionEntry(entry({ repository: '', repositoryResolved: true }), new Date()).data;
	assert.equal(noneFound.viewAttributesResolved, undefined, 'nor when the extension found no repository: the desktop may find one');
	assert.equal('linesAdded' in data, false, 'lines not measured stay absent');
	assert.equal('subAgentCalls' in data, false);
});

test('the accepted cache version tracks the extension\'s CACHE_VERSION', () => {
	// A bump there means entries carry figures the parser no longer produces. Check the conversion
	// in src/extensionSessionCache.ts still holds and raise EXTENSION_SESSION_CACHE_MIN_VERSION with it.
	// Walk up from the compiled test to the repository root, reading the file directly at each level.
	let source: string | undefined;
	for (let dir = __dirname; source === undefined; dir = path.dirname(dir)) {
		try {
			source = fs.readFileSync(path.join(dir, 'vscode-extension', 'src', 'extension.ts'), 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(dir) === dir) { throw error; }
		}
	}
	const match = /private static readonly CACHE_VERSION = (\d+);/.exec(source);
	assert.ok(match, 'CACHE_VERSION found in extension.ts');
	assert.equal(Number(match![1]), EXTENSION_SESSION_CACHE_MIN_VERSION);
});

test('conversion: compactions are the larger of compactions and truncations, as in the CLI\'s own parse', () => {
	assert.equal(convertExtensionSessionEntry(entry({ compactionCount: 3, truncationCount: 5 }), new Date()).data.compactionCount, 5);
	assert.equal(convertExtensionSessionEntry(entry({ compactionCount: 4, truncationCount: 1 }), new Date()).data.compactionCount, 4);
	assert.equal(convertExtensionSessionEntry(entry({ truncationCount: 2 }), new Date()).data.compactionCount, 2, 'truncation-only sessions still count');
	assert.equal('compactionCount' in convertExtensionSessionEntry(entry(), new Date()).data, false);
});

test('conversion: dated turns and compactions survive when the rollups\' turns do not follow their tokens', () => {
	// A Vibe project session: the prompt on the 1st, the answer and a compaction on the 2nd.
	const vibe = entry({
		interactions: 1,
		dailyRollups: {
			'2026-11-01': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: {} },
			'2026-11-02': { tokens: 900, actualTokens: 1_000, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: 1 },
		},
	});
	const { data } = convertExtensionSessionEntry(vibe, new Date(2026, 10, 2, 12));
	assert.deepEqual(data.dailyFractions, { '2026-11-02': 1 });
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 1 });
	assert.deepEqual(data.dailyCompactions, { '2026-11-02': 1 });
	// Rollups that date no compaction carry no compaction map.
	assert.equal('dailyCompactions' in convertExtensionSessionEntry(entry(), new Date()).data, false);
});

test('imported per-day turns never add up to more than the session\'s turns', () => {
	const rollups = {
		'2026-11-01': { tokens: 500, actualTokens: 0, thinkingTokens: 0, interactions: 4, modelUsage: {} },
		'2026-11-02': { tokens: 500, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: {} },
	};
	const { data } = convertExtensionSessionEntry(entry({ interactions: 3, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 2, '2026-11-02': 1 }, 'scaled down to 3, keeping the 2:1 proportion');
	assert.deepEqual(dailyInteractionsFromRollups(rollups, 10), { '2026-11-01': 4, '2026-11-02': 2 }, 'within the total: kept as they are');
	assert.equal(dailyInteractionsFromRollups(rollups, 0), undefined, 'a session without turns gets none per day');
});

test('retained imported rollups carry the normalized per-day turns, not the raw ones', () => {
	const rollups = {
		'2026-11-01': { tokens: 500, actualTokens: 500, thinkingTokens: 0, interactions: 4, modelUsage: { m: { inputTokens: 450, outputTokens: 50, sessions: 0 } } },
		'2026-11-02': { tokens: 500, actualTokens: 500, thinkingTokens: 0, interactions: 2, modelUsage: { m: { inputTokens: 450, outputTokens: 50, sessions: 0 } } },
	};
	const { data } = convertExtensionSessionEntry(entry({ interactions: 3, copilotExactCostDollars: undefined, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.ok(data.dailyRollups, 'rollups that cover the session are kept');
	assert.deepEqual(Object.fromEntries(Object.entries(data.dailyRollups).map(([day, r]) => [day, r.interactions])), { '2026-11-01': 2, '2026-11-02': 1 },
		'the same 2 + 1 as dailyInteractions, not 4 + 2');
	assert.equal(rollups['2026-11-01'].interactions, 4, 'the snapshot entry itself is not changed');
});

test('imported rollups are kept only when they cover the session\'s tokens; partial charges are dropped', () => {
	const day = (actualTokens: number, cost?: number) => ({ tokens: actualTokens, actualTokens, thinkingTokens: 0, interactions: 1, ...(cost === undefined ? {} : { copilotExactCostDollars: cost }), modelUsage: { m: { inputTokens: actualTokens, outputTokens: 0, sessions: 0 } } });
	const convert = (dailyRollups: Record<string, ReturnType<typeof day>>, overrides: Partial<SessionFileCache> = {}) =>
		convertExtensionSessionEntry(entry({ actualTokens: 1_000, interactions: 2, copilotExactCostDollars: 0.1, modelUsage: { m: { inputTokens: 1_000, outputTokens: 0, sessions: 0 } }, dailyRollups, ...overrides }), new Date(2026, 10, 20, 12)).data;

	assert.equal(convert({ '2026-11-01': day(400, 0.04) }).dailyRollups, undefined, '400 of 1,000 tokens: the rest would be lost');
	const partialCharges = convert({ '2026-11-01': day(600, 0.01), '2026-11-02': day(400, 0.03) });
	assert.ok(partialCharges.dailyRollups, 'tokens covered: the dated models are kept');
	assert.deepEqual(Object.values(partialCharges.dailyRollups).map(r => r.copilotExactCostDollars), [undefined, undefined], '$0.04 of $0.10: the partial charges are dropped');
	assert.deepEqual(Object.values(partialCharges.dailyExactUsage ?? {}).map(u => u.nanoAiu), [0, 0], 'and not carried in the per-day usage either');
	assert.equal(partialCharges.copilotNanoAiu, 10_000_000_000, 'the session keeps its whole $0.10');
	assert.ok(convert({ '2026-11-01': day(600, 0.06), '2026-11-02': day(400, 0.04) }).dailyRollups, 'full tokens and charges: kept');
	assert.ok(convert({ '2026-11-01': day(600), '2026-11-02': day(400) }).dailyRollups, 'no per-day charges: kept, the CLI spreads the total');
	const estimated = convert({ '2026-11-01': { ...day(0), tokens: 300 } }, { actualTokens: 0, tokens: 900, copilotExactCostDollars: undefined });
	assert.equal(estimated.dailyRollups, undefined, 'an estimated session checks estimated tokens: 300 of 900');
	assert.equal(dailyRollupsCoverSession({ '2026-11-01': day(990) }, { tokens: 1_000, actualTokens: 1_000 }), true, '99% is enough');
	assert.equal(dailyChargesCoverSession({ '2026-11-01': day(990, 0.099) }, 0.1), true, '99% of the charge is enough');
	assert.equal(dailyChargesCoverSession({ '2026-11-01': day(990, 0.04) }, 0.1), false);
	assert.equal(dailyChargesCoverSession({ '2026-11-01': day(990) }, 0.1), true, 'no per-day charges: the total is spread by share');
});

test('reconcileDailyRollups: scaled model fields add up to each day and to the session, cache within input', () => {
	const day = () => ({ tokens: 330, actualTokens: 330, thinkingTokens: 0, interactions: 1, cachedReadTokens: 100, modelUsage: { m: { inputTokens: 165, outputTokens: 165, cachedReadTokens: 100, cacheCreationTokens: 65, sessions: 0 } } });
	const rollups = reconcileDailyRollups({ '2026-11-01': day(), '2026-11-02': day(), '2026-11-03': day() }, { tokens: 1_000, actualTokens: 1_000 });
	const days = Object.values(rollups);
	assert.equal(days.reduce((s, d) => s + d.actualTokens, 0), 1_000);
	for (const d of days) {
		const m = d.modelUsage.m;
		assert.equal(m.inputTokens + m.outputTokens, d.actualTokens, `models match their day: ${JSON.stringify(d)}`);
		assert.ok((m.cachedReadTokens ?? 0) + (m.cacheCreationTokens ?? 0) <= m.inputTokens, 'cache within input');
		assert.equal(d.cachedReadTokens, m.cachedReadTokens, 'the day\'s cache reads agree with its models');
	}
	assert.equal(days.reduce((s, d) => s + d.modelUsage.m.inputTokens + d.modelUsage.m.outputTokens, 0), 1_000, 'not 1,002');
});

test('an import whose rollups date no turns still places every turn, in the retained rollups too', () => {
	const rollups = {
		'2026-11-01': { tokens: 900, actualTokens: 900, thinkingTokens: 0, interactions: 0, modelUsage: { m: { inputTokens: 900, outputTokens: 0, sessions: 0 } } },
		'2026-11-02': { tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 0, modelUsage: { m: { inputTokens: 100, outputTokens: 0, sessions: 0 } } },
	};
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 1_000, interactions: 3, copilotExactCostDollars: undefined, modelUsage: { m: { inputTokens: 1_000, outputTokens: 0, sessions: 0 } }, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 3 }, 'all three turns by the 90%/10% token share, in whole turns');
	const retained = Object.values(data.dailyRollups ?? {}).reduce((sum, r) => sum + r.interactions, 0);
	assert.equal(retained, 3, 'not 0');
	assert.equal('dailyInteractions' in convertExtensionSessionEntry(entry({ interactions: 0 }), new Date()).data, false, 'a session without turns gets none per day');
});

test('an estimated import with only some turns dated still places every turn', () => {
	const rollups = {
		'2026-11-01': { tokens: 600, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: { m: { inputTokens: 600, outputTokens: 0, sessions: 0 } } },
		'2026-11-02': { tokens: 300, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: { m: { inputTokens: 300, outputTokens: 0, sessions: 0 } } },
	};
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 0, tokens: 900, interactions: 3, copilotExactCostDollars: undefined, modelUsage: { m: { inputTokens: 900, outputTokens: 0, sessions: 0 } }, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	assert.deepEqual(data.dailyInteractions, { '2026-11-01': 2, '2026-11-02': 1 }, 'the dated turn, plus the two undated ones by token share');
	assert.deepEqual(Object.fromEntries(Object.entries(data.dailyRollups ?? {}).map(([d, r]) => [d, r.interactions])), data.dailyInteractions, 'retained rollups agree');
});

test('imported per-day model usage keeps the 1-hour cache-write tokens', () => {
	const days = dailyExactUsageFromRollups({
		'2026-11-01': { actualTokens: 1_000, modelUsage: { m: { inputTokens: 900, outputTokens: 100, cacheCreationTokens: 300, cacheCreation1hTokens: 120 } } },
	}, 1_000)!;
	assert.equal(days['2026-11-01'].modelUsage.m.cacheCreationTokens, 300);
	assert.equal(days['2026-11-01'].modelUsage.m.cacheCreation1hTokens, 120);
});

test('import to rebuilt rollups: 1-hour cache writes stay on the day they were made', () => {
	const dayA = { m: { inputTokens: 1_500_000, outputTokens: 0, cacheCreationTokens: 1_000_000, cacheCreation1hTokens: 1_000_000, sessions: 0 } };
	const dayB = { m: { inputTokens: 1_500_000, outputTokens: 0, cacheCreationTokens: 1_000_000, cacheCreation1hTokens: 0, sessions: 0 } };
	const rollups = {
		'2026-11-01': { tokens: 0, actualTokens: 1_500_000, thinkingTokens: 0, interactions: 1, modelUsage: dayA },
		'2026-11-02': { tokens: 0, actualTokens: 1_500_000, thinkingTokens: 0, interactions: 1, modelUsage: dayB },
	};
	const modelUsage = { m: { inputTokens: 3_000_000, outputTokens: 0, cacheCreationTokens: 2_000_000, cacheCreation1hTokens: 1_000_000, sessions: 0 } };
	const { data } = convertExtensionSessionEntry(entry({ actualTokens: 3_000_000, interactions: 2, modelUsage, dailyRollups: rollups }), new Date(2026, 10, 20, 12));
	const rebuilt = buildExactDailyRollups({
		dailyUsage: data.dailyExactUsage!,
		dailyInteractions: data.dailyInteractions!,
		totals: { tokens: data.tokens, actualTokens: data.actualTokens, thinkingTokens: 0, modelUsage: data.modelUsage },
	})!;
	assert.equal(rebuilt['2026-11-01'].modelUsage.m.cacheCreation1hTokens, 1_000_000, 'not 500k on each day');
	assert.equal(rebuilt['2026-11-02'].modelUsage.m.cacheCreation1hTokens, 0);
	assert.equal(rebuilt['2026-11-02'].modelUsage.m.cacheCreationTokens, 1_000_000);
});
