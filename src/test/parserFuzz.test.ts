/**
 * PA-01 (docs/SECURITY-TESTING.md): a crafted session file must not make a parser hang
 * (catastrophic or super-linear regex backtracking) or exhaust memory.
 *
 * Deterministic, dependency-free fuzzing: a seeded PRNG mutates valid session logs, and a
 * fixed corpus of adversarial inputs (deep nesting, long character runs, huge array
 * indexes, huge appends, long key paths) goes through every content-taking parser entry
 * point under a wall-clock budget. The budget is generous so a loaded CI machine does not
 * flake it; the regressions it guards against took tens of seconds to minutes.
 *
 * Throwing is allowed (callers catch per file), except for the delta-replay paths, where
 * a throw drops the whole session.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { parseSessionFileContent } from '../sessionParser';
import {
	applyDelta,
	buildReasoningEffortTimeline,
	estimateTokensFromJsonlSession,
	extractAllTokensFromDebugLog,
	extractPerRequestUsageFromRawLines,
	extractTtftSamplesFromDebugLog,
	isJsonlContent,
	isUuidPointerFile,
	reconstructJsonlStateAsync,
} from '../tokenEstimation';
import { analyzeSessionUsage } from '../usageAnalysis';
import { getModelUsageFromSession } from '../sessionModelUsage';
import type { UsageAnalysisDeps } from '../usageAnalysisTypes';
import { editScopeFromToolCall } from '../editScopeFromToolCall';
import { extractFileActivity, extractSessionCwd } from '../fileActivity';
import { analyzeHydraFusionSession } from '../hydrafusion';
import { parseJetBrainsPartition, detectJetBrainsModelHintFromContent } from '../jetbrains';
import { extractDailyFractions } from '../dailyAttribution';
import { readCliInFileUsage } from '../cliUsageRecords';
import { scanSessionContent } from '../sessionRepository';
import { parseRunMetadata } from '../scheduledTaskSources';
import { deserializeIndex } from '../sessionSearchIndex';
import { MAX_DELTA_ARRAY_INDEX } from '../utils/deltaBounds';

/** Per call. The bugs this guards against took 27 s (SEARCH/REPLACE) to minutes (delta index). */
const CALL_BUDGET_MS = 2000;
const SEED = 0x2905;

// ----- seeded PRNG (mulberry32) -----

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const jsonl = (...events: unknown[]): string => events.map(e => JSON.stringify(e)).join('\n');

// ----- valid seed documents, one per log family -----

const SEEDS: string[] = [
	// VS Code Copilot Chat delta JSONL
	jsonl(
		{ kind: 0, v: { version: 3, creationDate: 1, requests: [], inputState: { mode: { id: 'agent' }, selectedModel: { metadata: { configurationSchema: { properties: { reasoningEffort: { default: 'high' } } } } } } } },
		{ kind: 2, k: ['requests'], v: [{ requestId: 'r1', modelId: 'copilot/gpt-4o', message: { text: 'hello', parts: [{ text: 'hello' }] }, response: [{ value: 'hi there' }, { kind: 'thinking', value: 'hmm' }], result: { metadata: { promptTokens: 10, outputTokens: 5 } } }] },
		{ kind: 1, k: ['requests', '0', 'response'], v: [{ kind: 'toolInvocationSerialized', toolId: 'copilot_readFile', toolCallId: 't1', resultDetails: [{ path: '/a/b.ts' }] }] },
		{ kind: 2, k: ['requests', '0', 'response'], v: [{ value: '<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE' }] },
	),
	// VS Code Copilot Chat JSON
	JSON.stringify({ version: 3, requests: [{ modelId: 'copilot/claude-sonnet-4', message: { text: 'q', parts: [{ text: 'q' }] }, response: [{ value: 'a' }], result: { timings: { firstProgress: 10, totalElapsed: 20 } } }] }),
	// Claude Code JSONL
	jsonl(
		{ type: 'user', timestamp: '2026-01-01T00:00:00Z', cwd: '/repo', message: { role: 'user', content: 'do it' } },
		{ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { model: 'claude-sonnet-4', usage: { input_tokens: 3, output_tokens: 4 }, content: [{ type: 'tool_use', id: 'u1', name: 'Edit', input: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' } }, { type: 'tool_use', id: 'u2', name: 'Bash', input: { command: 'rm -f a.txt && rm b.txt' } }] } },
	),
	// Copilot CLI events JSONL
	jsonl(
		{ type: 'session.start', timestamp: '2026-01-01T00:00:00Z', data: { context: { cwd: '/repo' } } },
		{ type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'edit', arguments: { path: '/repo/x.ts', old_str: 'a', new_str: 'b' } } },
		{ type: 'assistant.message', data: { model: 'gpt-5', content: 'ok' } },
		{ type: 'session.shutdown', data: { modelMetrics: { 'gpt-5': { usage: { inputTokens: 1, outputTokens: 2 } } } } },
	),
	// Copilot Chat debug log
	jsonl({ type: 'llm_request', ts: 1, attrs: { model: 'gpt-4o', inputTokens: 5, outputTokens: 6, cachedTokens: 1, ttft: 100 } }),
];

// ----- mutators -----

const NOISE = ['{', '}', '[', ']', '"', '\\', ':', ',', '\n', '\r\n', '\u0000', '﻿', '\uD800', '__proto__', 'kind', '"k":', '1e999', '-0', '<<<', '===', '>>>', 'SEARCH', 'REPLACE', ' ', '\t'];

function mutate(doc: string, rnd: () => number): string {
	let s = doc;
	const ops = 1 + Math.floor(rnd() * 6);
	for (let i = 0; i < ops; i++) {
		const at = Math.floor(rnd() * (s.length + 1));
		switch (Math.floor(rnd() * 6)) {
			case 0: s = s.slice(0, at); break; // truncate
			case 1: s = s.slice(0, at) + NOISE[Math.floor(rnd() * NOISE.length)] + s.slice(at); break; // insert token
			case 2: s = s.slice(0, at) + s.slice(at + 1 + Math.floor(rnd() * 20)); break; // delete span
			case 3: { const len = Math.floor(rnd() * 200); s = s.slice(0, at) + s.slice(at, at + len).repeat(1 + Math.floor(rnd() * 50)) + s.slice(at + len); break; } // duplicate span
			case 4: s = s.slice(0, at) + String.fromCharCode(Math.floor(rnd() * 0x10000)) + s.slice(at + 1); break; // replace char
			default: { const lines = s.split('\n'); lines.sort(() => rnd() - 0.5); s = lines.join('\n'); } // shuffle lines
		}
	}
	return s;
}

/** Fixed adversarial inputs: each targets a known DoS shape for a parser. */
function adversarialCorpus(): Array<[string, string]> {
	const N = 200_000;
	const deep = (open: string, close: string, n: number): string => open.repeat(n) + close.repeat(n);
	const corpus: Array<[string, string]> = [
		['deep arrays', deep('[', ']', 50_000)],
		['deep objects', '{"a":'.repeat(20_000) + '1' + '}'.repeat(20_000)],
		['unclosed deep', '['.repeat(N)],
		['huge string', JSON.stringify({ kind: 0, v: { requests: [{ message: { text: 'x'.repeat(2_000_000) } }] } })],
		['huge array index (kind 1)', jsonl({ kind: 0, v: { requests: [] } }, { kind: 1, k: ['requests', '100000000', 'message', 'text'], v: 'x' })],
		['huge array index (kind 2)', jsonl({ kind: 0, v: { requests: [] } }, { kind: 2, k: ['requests', '100000000', 'response'], v: [{ value: 'x' }] })],
		['many stepping indexes', jsonl({ kind: 0, v: { requests: [] } }, ...Array.from({ length: 2000 }, (_, i) => ({ kind: 1, k: ['requests', String((i + 1) * 1000), 'modelId'], v: 'm' })))],
		['huge append', jsonl({ kind: 0, v: { requests: [] } }, { kind: 2, k: ['requests'], v: new Array(300_000).fill(0) })],
		['long key path', jsonl({ kind: 0, v: {} }, { kind: 1, k: new Array(100_000).fill('a'), v: 1 })],
		['many lines', 'x\n'.repeat(50_000)],
		['crlf only', '\r\n'.repeat(N)],
		['nul bytes', '\u0000'.repeat(N)],
		['lone surrogates', '\uD800'.repeat(N)],
		['search/replace headers', '<<< SEARCH\na\n===\nb\n'.repeat(5000)],
		['angle run', '<'.repeat(N) + ' SEARCHx'],
		['equals run', '<<< SEARCH\n' + '='.repeat(N)],
		['whitespace command', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'Bash', input: { command: 'rm' + ' '.repeat(N) + 'x' } }] } })],
		['comma path', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'Bash', input: { command: 'Remove-Item -Path ' + ','.repeat(300_000) } }] } })],
	];
	// Long runs of each regex-relevant character, with suffixes that force a failed match.
	for (const ch of [' ', '\t', '/', '\\', '-', '.', ':', '"', '#', '?', '(', '[', '@', '0', 'a', '`', '*', '=']) {
		corpus.push([`run of ${JSON.stringify(ch)}`, ch.repeat(N) + '!\n' + ch.repeat(N)]);
	}
	return corpus;
}

// ----- targets: every content-taking parser entry point -----

const deps = { warn: () => { /* ignore */ }, modelPricing: {}, tokenEstimators: {}, toolNameMap: {}, ecosystems: [] } as unknown as UsageAnalysisDeps;
const len = (text: string): number => text.length;
const lines = (s: string): string[] => s.split(/\r?\n/);

type Target = { name: string; run: (content: string) => unknown };

const TARGETS: Target[] = [
	{ name: 'parseSessionFileContent(.jsonl)', run: c => parseSessionFileContent('s.jsonl', c, len) },
	{ name: 'parseSessionFileContent(.json)', run: c => parseSessionFileContent('s.json', c, len) },
	{ name: 'estimateTokensFromJsonlSession', run: c => estimateTokensFromJsonlSession(c) },
	{ name: 'reconstructJsonlStateAsync', run: c => reconstructJsonlStateAsync(lines(c), 1_000_000) },
	{ name: 'extractAllTokensFromDebugLog', run: c => extractAllTokensFromDebugLog(c) },
	{ name: 'extractTtftSamplesFromDebugLog', run: c => extractTtftSamplesFromDebugLog(c) },
	{ name: 'buildReasoningEffortTimeline', run: c => buildReasoningEffortTimeline(lines(c)) },
	{ name: 'extractPerRequestUsageFromRawLines', run: c => extractPerRequestUsageFromRawLines(lines(c)) },
	{ name: 'isJsonlContent / isUuidPointerFile', run: c => [isJsonlContent(c), isUuidPointerFile(c)] },
	{ name: 'analyzeSessionUsage(.jsonl)', run: c => analyzeSessionUsage(deps, 's.jsonl', c) },
	{ name: 'analyzeSessionUsage(.json)', run: c => analyzeSessionUsage(deps, 's.json', c) },
	{ name: 'getModelUsageFromSession(.jsonl)', run: c => getModelUsageFromSession(deps, 's.jsonl', c) },
	{ name: 'getModelUsageFromSession(.json)', run: c => getModelUsageFromSession(deps, 's.json', c) },
	{ name: 'extractFileActivity / extractSessionCwd', run: c => [extractFileActivity(c), extractSessionCwd(c)] },
	{ name: 'editScopeFromToolCall(search_replace)', run: c => editScopeFromToolCall('search_replace', { file_path: 'a', content: c }) },
	{ name: 'analyzeHydraFusionSession', run: c => analyzeHydraFusionSession(c) },
	{ name: 'parseJetBrainsPartition', run: c => [parseJetBrainsPartition(c), detectJetBrainsModelHintFromContent(c)] },
	{ name: 'extractDailyFractions', run: c => [extractDailyFractions(c, true, new Date(0)), extractDailyFractions(c, false, new Date(0))] },
	{ name: 'readCliInFileUsage', run: c => readCliInFileUsage(lines(c)) },
	{ name: 'scanSessionContent', run: c => scanSessionContent(c, undefined, 's.jsonl') },
	{ name: 'parseRunMetadata', run: c => parseRunMetadata(c, 0) },
	{ name: 'deserializeIndex', run: c => deserializeIndex(c) },
];

/** Silence the per-line parse-error logging while fuzzing: thousands of stack traces drown the test output. */
async function quietly(fn: () => Promise<void>): Promise<void> {
	const { error, warn } = console;
	console.error = () => { /* muted */ };
	console.warn = () => { /* muted */ };
	try { await fn(); } finally { console.error = error; console.warn = warn; }
}

/** Run one target on one input; return elapsed ms. Throwing (or rejecting) is tolerated here. */
async function timed(target: Target, content: string): Promise<number> {
	const start = process.hrtime.bigint();
	try { await target.run(content); } catch { /* malformed input may throw; callers catch per file */ }
	return Number(process.hrtime.bigint() - start) / 1e6;
}

function fmt(label: string, target: Target, ms: number): string {
	return `${target.name} on "${label}" took ${ms.toFixed(0)} ms (budget ${CALL_BUDGET_MS} ms)`;
}

// ----- tests -----

test('PA-01: adversarial corpus stays within the time budget for every parser', () => quietly(async () => {
	for (const [label, content] of adversarialCorpus()) {
		for (const target of TARGETS) {
			const ms = await timed(target, content);
			assert.ok(ms < CALL_BUDGET_MS, fmt(label, target, ms));
		}
	}
}));

test('PA-01: seeded mutations of valid logs stay within the time budget for every parser', () => quietly(async () => {
	const rnd = mulberry32(SEED);
	for (let i = 0; i < 400; i++) {
		const content = mutate(SEEDS[i % SEEDS.length], rnd);
		for (const target of TARGETS) {
			const ms = await timed(target, content);
			assert.ok(ms < CALL_BUDGET_MS, fmt(`seed ${SEED} case ${i}`, target, ms));
		}
	}
}));

// ----- regressions for the findings fixed with this check -----

test('PA-01: a huge delta array index is ignored instead of growing the array', () => {
	const huge = { kind: 1, k: ['requests', '4294967294', 'message', 'text'], v: 'x' };
	const state = applyDelta({ requests: [] }, huge) as { requests: unknown[] };
	assert.equal(state.requests.length, 0);
	// Both delta replays (tokenEstimation and sessionParser) agree.
	const parsed = parseSessionFileContent('s.jsonl', jsonl({ kind: 0, v: { requests: [] } }, huge), len);
	assert.equal(parsed.interactions, 0);
	// Stepping just inside the gap on every line still cannot pass the absolute cap.
	let s: unknown = { requests: [] };
	for (let i = 1; i <= 2000; i++) { s = applyDelta(s, { kind: 1, k: ['requests', String(i * 1000)], v: {} }); }
	assert.ok((s as { requests: unknown[] }).requests.length <= MAX_DELTA_ARRAY_INDEX + 1);
});

test('PA-01: ordinary delta indexes, appends and a small gap still apply', () => {
	let s: unknown = { requests: [] };
	s = applyDelta(s, { kind: 2, k: ['requests'], v: [{ a: 1 }, { a: 2 }] });
	s = applyDelta(s, { kind: 1, k: ['requests', '1', 'a'], v: 3 });
	s = applyDelta(s, { kind: 1, k: ['requests', '2'], v: { a: 4 } });
	s = applyDelta(s, { kind: 2, k: ['requests', '5', 'response'], v: 'r' });
	assert.deepEqual((s as { requests: unknown[] }).requests.slice(0, 3), [{ a: 1 }, { a: 3 }, { a: 4 }]);
	assert.deepEqual((s as { requests: Array<{ response?: unknown[] }> }).requests[5]?.response, ['r']);
});

test('PA-01: a 300k-element kind 2 append is applied instead of overflowing the call stack', () => {
	const big = new Array(300_000).fill(0).map((_, i) => ({ i }));
	const state = applyDelta({ requests: [] }, { kind: 2, k: ['requests'], v: big }) as { requests: unknown[] };
	assert.equal(state.requests.length, 300_000);
	const parsed = parseSessionFileContent('s.jsonl', jsonl({ kind: 0, v: { requests: [] } }, { kind: 2, k: ['requests'], v: big }), len);
	assert.equal(parsed.interactions, 0, 'the entries carry no message, so none counts as an interaction');
});

test('PA-01: SEARCH/REPLACE counting matches the original regex on seeded random input', () => {
	// The original single-regex implementation, kept here as the oracle (safe on short input).
	const oracle = (content: string): { added: number; removed: number } => {
		const count = (t: string): number => { if (!t) { return 0; } const l = t.split('\n'); if (l[l.length - 1] === '') { l.pop(); } return l.length; };
		const re = /<{3,}\s*SEARCH\r?\n([\s\S]*?)\r?\n?={3,}\r?\n([\s\S]*?)\r?\n?>{3,}\s*REPLACE/g;
		let added = 0, removed = 0;
		for (let m = re.exec(content); m; m = re.exec(content)) { removed += count(m[1]); added += count(m[2]); }
		return { added, removed };
	};
	const parts = ['<', '<<<', '<<<<<<<', ' ', '\n', '\r\n', 'SEARCH', 'REPLACE', '=', '===', '=======', '>', '>>>', '>>>>>>>', 'a', 'b\n', '\t'];
	const rnd = mulberry32(SEED);
	for (let i = 0; i < 4000; i++) {
		let content = '';
		const n = 1 + Math.floor(rnd() * 24);
		for (let j = 0; j < n; j++) { content += parts[Math.floor(rnd() * parts.length)]; }
		const got = editScopeFromToolCall('search_replace', { file_path: 'a', content });
		const want = oracle(content);
		assert.deepEqual({ added: got?.linesAdded, removed: got?.linesRemoved }, want, `case ${i}: ${JSON.stringify(content)}`);
	}
});

// ----- static sweep: no regex literal in src/ backtracks exponentially -----

/** Regex literals in non-test src/*.ts, found with a small lexer good enough for this codebase. */
function findSrcRegexLiterals(): Array<{ where: string; re: RegExp }> {
	let srcRoot: string | undefined;
	for (let dir = __dirname; !srcRoot; dir = path.dirname(dir)) {
		const candidate = path.join(dir, 'src', 'sessionParser.ts');
		if (fs.existsSync(candidate)) { srcRoot = path.join(dir, 'src'); }
		if (path.dirname(dir) === dir) { break; }
	}
	assert.ok(srcRoot, 'repository src/ found from the compiled test');
	const files: string[] = [];
	const walk = (d: string): void => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const f = path.join(d, e.name);
			if (e.isDirectory()) { if (e.name !== 'test' && e.name !== 'node_modules') { walk(f); } }
			else if (f.endsWith('.ts') && !f.endsWith('.d.ts')) { files.push(f); }
		}
	};
	walk(srcRoot!);
	const out: Array<{ where: string; re: RegExp }> = [];
	// A `/` starts a regex when the previous significant token cannot end an expression.
	const regexAllowedAfter = /[(,=:[!&|?{};+\-*%<>~^]$|\b(?:return|typeof|case|in|of|new|delete|void|throw|else|do|yield|await)$/;
	for (const file of files) {
		const text = fs.readFileSync(file, 'utf8');
		let prev = '';
		for (let i = 0; i < text.length; i++) {
			const c = text[i];
			if (c === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); i = nl < 0 ? text.length : nl; continue; }
			if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 1; continue; }
			if (c === '"' || c === '\'' || c === '`') {
				// Skip the string (template `${}` contents are skipped too; none hold a regex here that matters).
				for (i++; i < text.length && text[i] !== c; i++) { if (text[i] === '\\') { i++; } }
				prev = 'x';
				continue;
			}
			if (c === '/' && regexAllowedAfter.test(prev)) {
				let j = i + 1, inClass = false;
				for (; j < text.length && text[j] !== '\n'; j++) {
					if (text[j] === '\\') { j++; continue; }
					if (text[j] === '[') { inClass = true; } else if (text[j] === ']') { inClass = false; } else if (text[j] === '/' && !inClass) { break; }
				}
				if (j < text.length && text[j] === '/') {
					let k = j + 1;
					while (/[a-z]/.test(text[k] ?? '')) { k++; }
					try {
						const flags = text.slice(j + 1, k).replace(/[gy]/g, '');
						out.push({ where: `${path.relative(srcRoot!, file)}:${text.slice(0, i).split('\n').length}`, re: new RegExp(text.slice(i + 1, j), flags) });
					} catch { /* not a regex after all (e.g. a division the heuristic misread) */ }
					i = k - 1;
					prev = 'x';
					continue;
				}
			}
			if (!/\s/.test(c)) { prev = (prev + c).slice(-8); }
		}
	}
	return out;
}

test('PA-01: no regex literal in src/ backtracks exponentially on short adversarial input', () => {
	const regexes = findSrcRegexLiterals();
	assert.ok(regexes.length > 200, `found ${regexes.length} regex literals; the lexer may be broken`);
	// Exponential backtracking shows on inputs of a few dozen characters: 2^40 steps never finish.
	const units = [' ', 'a', 'A', '0', '/', '\\', '-', '.', '\t', '\n', ':', '_', '"', '@', '#', '(', '[', '<', ',', '=', 'ab', 'a ', ' a', '/a', 'a.', '0.', 'a-', 'a/', '\\a', '\r\n'];
	const slow: string[] = [];
	for (const { where, re } of regexes) {
		for (const unit of units) {
			const body = unit.repeat(Math.ceil(40 / unit.length));
			for (const input of [body + '!', body + '\u0000', 'x' + body + '\n!']) {
				const start = process.hrtime.bigint();
				re.test(input);
				const ms = Number(process.hrtime.bigint() - start) / 1e6;
				if (ms > 250) { slow.push(`${where} ${re} took ${ms.toFixed(0)} ms on ${JSON.stringify(input)}`); }
			}
		}
	}
	assert.deepEqual(slow, []);
});
