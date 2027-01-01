/**
 * Tests for the programmatic entry point `@rajbos/ai-engineering-fluency/session`
 * (cli/src/lib/session.ts), run against the TypeScript source bundled by esbuild.tests.js.
 *
 * HOME/USERPROFILE point at a scratch dir before anything resolves the home directory, so the
 * fixtures live at real `~/.claude/projects/...` and `~/.copilot/session-state/...` paths
 * (which is how the adapters recognise them) and the user's own Copilot CLI billing store
 * and OTel export are never read. node --test runs each file in its own process.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { analyzeSessionFile, analyzeSessionFiles } from '../lib/session';
import { processSessionFile, sessionCacheStamp, type SessionDataCache } from '../sessionProcessing';
import { processSessionFileAtVersion } from '../helpers';
import { setCached, getCached } from '../cliCache';
import modelPricingData from '../../../src/modelPricing.json';
import { clearSkippedSessionFiles, getSkippedSessionFiles, MAX_SESSION_FILE_BYTES } from '../../../src/utils/safeFileRead';

// Not under os.tmpdir(): the shared safe file reader refuses to read session files there.
// cli/out/ is git-ignored build output.
const fakeHome = fs.mkdtempSync(path.join(__dirname, '..', 'lib-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

// Compiled test bundles live in cli/out/test/, the fixtures stay in cli/src/test/fixtures/.
const FIXTURES = path.resolve(__dirname, '..', '..', 'src', 'test', 'fixtures');

function placeFixture(fixture: string, ...relative: string[]): string {
	const target = path.join(fakeHome, ...relative);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.copyFileSync(path.join(FIXTURES, fixture), target);
	return target;
}

let counter = 0;
const claudeSession = () => placeFixture('claude-code-session.jsonl',
	'.claude', 'projects', '-work-demo', `11111111-1111-4111-8111-${String(++counter).padStart(12, '0')}.jsonl`);
const copilotCliSession = () => placeFixture('copilot-cli-events.jsonl',
	'.copilot', 'session-state', `22222222-2222-4222-8222-${String(++counter).padStart(12, '0')}`, 'events.jsonl');

type Rates = { inputCostPerMillion: number; outputCostPerMillion: number; cachedInputCostPerMillion: number; cacheCreationCostPerMillion: number };
const pricing = modelPricingData.pricing as unknown as Record<string, Rates>;

/** Provider-rate cost for a model, from the published rates (5-minute cache writes only). */
function providerCost(model: string, t: { input: number; cachedRead: number; cacheCreation: number; output: number }): number {
	const r = pricing[model];
	const uncached = t.input - t.cachedRead - t.cacheCreation;
	return (uncached * r.inputCostPerMillion
		+ t.cachedRead * r.cachedInputCostPerMillion
		+ t.cacheCreation * r.cacheCreationCostPerMillion
		+ t.output * r.outputCostPerMillion) / 1_000_000;
}

test('Claude Code: per-model token totals from usage blocks (replayed message.id counted once)', async () => {
	const usage = await analyzeSessionFile(claudeSession());
	assert.ok(usage, 'expected a result for a Claude Code session');
	assert.match(usage.editorSource, /^Claude (Code|Desktop)/);
	assert.equal(usage.interactions, 2);
	assert.deepEqual(usage.models, ['claude-haiku-4.5', 'claude-sonnet-4.5']);

	const sonnet = usage.modelUsage['claude-sonnet-4.5'];
	// msg_1: 100 + 1000 creation + 5000 read; msg_3: 50 + 6000 read. msg_1's replay is ignored.
	assert.equal(sonnet.inputTokens, 12_150);
	assert.equal(sonnet.outputTokens, 500);
	assert.equal(sonnet.cachedReadTokens, 11_000);
	assert.equal(sonnet.cacheCreationTokens, 1_000);

	const haiku = usage.modelUsage['claude-haiku-4.5'];
	assert.equal(haiku.inputTokens, 400);
	assert.equal(haiku.outputTokens, 80);

	assert.equal(usage.totalTokens, 12_150 + 500 + 400 + 80);
	for (const model of usage.models) {
		assert.equal(usage.modelUsage[model].sessions, 0, 'single-session shape: sessions is always 0');
	}
	assert.equal(usage.copilotNanoAiu, 0);
	assert.equal(usage.copilotCredits, null);
	assert.ok(!Number.isNaN(Date.parse(usage.lastModified)));
});

test('Claude Code: provider-rate USD estimate matches the published model rates', async () => {
	const usage = await analyzeSessionFile(claudeSession());
	assert.ok(usage);
	const expected = providerCost('claude-sonnet-4.5', { input: 12_150, cachedRead: 11_000, cacheCreation: 1_000, output: 500 })
		+ providerCost('claude-haiku-4.5', { input: 400, cachedRead: 0, cacheCreation: 0, output: 80 });
	assert.ok(expected > 0);
	assert.ok(Math.abs(usage.estimatedCostUsd.provider - expected) < 1e-12,
		`provider cost ${usage.estimatedCostUsd.provider} != ${expected}`);
	assert.equal(typeof usage.estimatedCostUsd.copilot, 'number');
});

test('Copilot CLI: copilotNanoAiu is the latest usage_checkpoint and credits = nanoAiu / 1e9', async () => {
	const usage = await analyzeSessionFile(copilotCliSession());
	assert.ok(usage, 'expected a result for a Copilot CLI events.jsonl');
	assert.equal(usage.editorSource, 'Copilot CLI');
	assert.equal(usage.interactions, 2);
	assert.equal(usage.copilotNanoAiu, 3_750_000_000);
	assert.equal(usage.copilotCredits, 3.75);
});

test('cache: an unchanged file is not re-parsed; appending to it is', async () => {
	const file = copilotCliSession();
	const first = await analyzeSessionFile(file);
	const second = await analyzeSessionFile(file);
	assert.ok(first);
	// Every parse builds a new object, so identity proves the second call was a cache hit.
	assert.equal(second, first);
	assert.ok(Object.isFrozen(first), 'cached results are frozen so callers cannot corrupt them');

	fs.appendFileSync(file, [
		JSON.stringify({ type: 'user.message', timestamp: '2026-10-01T09:02:00.000Z', data: { content: 'And push' } }),
		JSON.stringify({ type: 'session.usage_checkpoint', timestamp: '2026-10-01T09:02:30.000Z', data: { totalNanoAiu: 5_000_000_000 } }),
	].join('\n') + '\n');

	const third = await analyzeSessionFile(file);
	assert.ok(third);
	assert.notEqual(third, first);
	assert.equal(third.interactions, 3);
	assert.equal(third.copilotNanoAiu, 5_000_000_000);
	assert.equal(await analyzeSessionFile(file), third);
});

test('cache: JetBrains and VS Code clients refine an unchanged runtime without changing accounting', async () => {
	const files: string[] = [];
	for (const [marker, label] of [['copilot-intellij', 'JetBrains'], ['air-plugin:idea', 'JetBrains'], ['vscode-agent-host', 'VS Code']]) {
		const file = copilotCliSession();
		files.push(file);
		const first = await analyzeSessionFile(file);
		assert.ok(first);
		assert.equal(first.editorSource, 'Copilot CLI');
		assert.equal(await analyzeSessionFile(file), first);
		const before = fs.statSync(file);
		const yaml = path.join(path.dirname(file), 'workspace.yaml');
		fs.writeFileSync(yaml, `client_name: ${marker}\n`);
		const refined = await analyzeSessionFile(file);
		assert.ok(refined);
		assert.deepEqual(refined, { ...first, editorSource: label });
		assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
		assert.ok(Object.isFrozen(refined));
		assert.equal(await analyzeSessionFile(file), refined);
		const uncached = await analyzeSessionFile(file, { cache: false });
		assert.deepEqual(uncached, refined, 'fresh and cached attribution agree');
		fs.rmSync(yaml);
		assert.equal(await analyzeSessionFile(file), refined, 'missing metadata preserves verified cached attribution');
	}
	const results = await analyzeSessionFiles([...files, files[0]]);
	assert.equal(results.size, 3, 'each existing runtime is counted once');
	assert.equal([...results.values()].reduce((total, usage) => total + usage.interactions, 0), 6);
});

test('CLI cache paths persist late JetBrains attribution without reparsing the runtime', async () => {
	const file = copilotCliSession();
	let cached: Awaited<ReturnType<typeof processSessionFile>> = null;
	const cache: SessionDataCache = { get: () => cached, set: (_file, _mtime, _size, data) => { cached = data; } };
	const first = await processSessionFile(file, { cache });
	assert.ok(first);
	assert.equal(first.editorSource, 'Copilot CLI');
	const yaml = path.join(path.dirname(file), 'workspace.yaml');
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n');
	const refined = await processSessionFile(file, { cache });
	assert.deepEqual(refined, { ...first, editorSource: 'JetBrains' });
	assert.equal(cached, refined, 'disk-cache adapter receives the upgraded label');
	fs.rmSync(yaml);
	assert.equal(await processSessionFile(file, { cache }), refined);

	const stat = fs.statSync(file);
	const version = { mtimeMs: stat.mtimeMs, size: stat.size, activityMs: Date.now() };
	const stamp = sessionCacheStamp(version);
	const activityCached = { ...first, baseActivityMs: version.activityMs };
	setCached(file, stamp.mtimeMs, stamp.size, activityCached);
	fs.writeFileSync(yaml, 'client_name: air-plugin:idea\n');
	const activityRefined = await processSessionFileAtVersion(file, false, version);
	assert.deepEqual(activityRefined, { ...activityCached, editorSource: 'JetBrains' });
	assert.deepEqual(getCached(file, stamp.mtimeMs, stamp.size), activityRefined);
});

test('cache: a Copilot Chat debug log changing is picked up without the session file changing', async () => {
	const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
	const hashDir = path.join(fakeHome, 'Code', 'User', 'workspaceStorage', 'abc123hash');
	const sessionFile = path.join(hashDir, 'chatSessions', `${sessionId}.jsonl`);
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	fs.copyFileSync(path.join(FIXTURES, 'vscode-delta-session.jsonl'), sessionFile);
	const debugLog = path.join(hashDir, 'GitHub.copilot-chat', 'debug-logs', sessionId, 'main.jsonl');
	fs.mkdirSync(path.dirname(debugLog), { recursive: true });
	const llmRequest = (inputTokens: number, outputTokens: number) =>
		JSON.stringify({ type: 'llm_request', attrs: { model: 'gpt-4o', inputTokens, outputTokens, cachedTokens: 0 } }) + '\n';
	fs.writeFileSync(debugLog, llmRequest(100, 20));
	const before = fs.statSync(sessionFile);

	const first = await analyzeSessionFile(sessionFile);
	assert.ok(first);
	assert.equal(first.totalTokens, 120, 'debug-log totals replace the session file estimate');
	assert.equal(await analyzeSessionFile(sessionFile), first, 'unchanged sources: cache hit');

	fs.appendFileSync(debugLog, llmRequest(200, 30));
	const second = await analyzeSessionFile(sessionFile);
	assert.ok(second);
	assert.equal(fs.statSync(sessionFile).mtimeMs, before.mtimeMs);
	assert.equal(second.totalTokens, 350);
});

test('cache: a Copilot CLI session is not trusted until the OTel index can have refreshed', async () => {
	// The OTel export is weighed against the billing store for every Copilot CLI session, with or without store rows.
	const file = copilotCliSession();
	const otelFile = path.join(fakeHome, '.copilot', 'otel', 'export.jsonl');
	fs.mkdirSync(path.dirname(otelFile), { recursive: true });
	fs.writeFileSync(otelFile, '');
	const now = Date.now() / 1000;

	// The export just changed: a parse now may have used an index from before that change.
	fs.utimesSync(otelFile, now, now);
	const first = await analyzeSessionFile(file);
	assert.ok(first);
	assert.notEqual(await analyzeSessionFile(file), first, 'inside the OTel refresh window: re-parse');

	// The export last changed long ago: a fresh parse is trusted and then served from cache.
	fs.utimesSync(otelFile, now - 120, now - 120);
	const settled = await analyzeSessionFile(file);
	assert.ok(settled);
	assert.equal(await analyzeSessionFile(file), settled, 'outside the window: cache hit');
	fs.rmSync(path.dirname(otelFile), { recursive: true, force: true });
});

/** A Copilot CLI event log padded past the size cap; the padding is one endless line, as a runaway log would be. */
function oversizedCopilotCliLog(lines: string[]): string {
	const file = path.join(fakeHome, '.copilot', 'session-state', `33333333-3333-4333-8333-${String(++counter).padStart(12, '0')}`, 'events.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, lines.join('\n') + '\n');
	fs.truncateSync(file, MAX_SESSION_FILE_BYTES + 1024);
	return file;
}

const usageRecordLine = (usageId: string, inputTokens: number, model: string, timestamp: string): string => JSON.stringify({
	type: 'session.usage_record', timestamp,
	data: { usage: { model, inputTokens, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 0, accounting: { usageId }, copilotUsage: { totalNanoAiu: 1_000_000_000 } } },
});

test('a Copilot CLI event log over the size cap is counted from its exact usage records instead of skipped', async () => {
	const file = oversizedCopilotCliLog([
		JSON.stringify({ type: 'user.message', data: { content: 'one' } }),
		usageRecordLine('u1', 1000, 'claude-sonnet-4.5', '2026-10-10T12:00:00.000Z'),
		JSON.stringify({ type: 'user.message', data: { content: 'two' } }),
		usageRecordLine('u2', 3000, 'claude-haiku-4.5', '2026-10-12T12:00:00.000Z'),
	]);
	clearSkippedSessionFiles();

	const usage = await analyzeSessionFile(file);
	assert.ok(usage, 'an oversized Copilot CLI log with exact records is not refused');
	assert.equal(usage.totalTokens, 4020);
	assert.equal(usage.interactions, 2);
	assert.deepEqual(usage.models, ['claude-haiku-4.5', 'claude-sonnet-4.5']);
	assert.equal(usage.modelUsage['claude-sonnet-4.5'].inputTokens, 1000);
	assert.equal(usage.modelUsage['claude-haiku-4.5'].cachedReadTokens, 100);
	assert.equal(usage.copilotNanoAiu, 2_000_000_000);
	assert.deepEqual(getSkippedSessionFiles(), [], 'it was read, so it is not listed as skipped');
	assert.equal(await analyzeSessionFile(file), usage, 'and it is cached like any other session');
});

test('a Copilot CLI event log over the size cap with no exact usage is still skipped, and listed', async () => {
	const file = oversizedCopilotCliLog([
		JSON.stringify({ type: 'user.message', data: { content: 'one' } }),
		JSON.stringify({ type: 'assistant.message', data: { model: 'claude-sonnet-4.5', outputTokens: 500, content: 'nothing exact here' } }),
	]);
	clearSkippedSessionFiles();
	assert.equal(await analyzeSessionFile(file), null, 'nothing is estimated from a log that is not loaded');
	assert.deepEqual(getSkippedSessionFiles().map(skipped => skipped.file), [file]);
});

test('other session files over the size cap are still refused', async () => {
	const file = path.join(fakeHome, '.claude', 'projects', '-work-demo', '44444444-4444-4444-8444-444444444444.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, usageRecordLine('u1', 1000, 'claude-sonnet-4.5', '2026-10-10T12:00:00.000Z') + '\n');
	fs.truncateSync(file, MAX_SESSION_FILE_BYTES + 1024);
	assert.equal(await analyzeSessionFile(file), null);
});

test('cache: { cache: false } always re-parses', async () => {
	const file = claudeSession();
	const a = await analyzeSessionFile(file, { cache: false });
	const b = await analyzeSessionFile(file, { cache: false });
	assert.ok(a && b);
	assert.notEqual(a, b);
	assert.deepEqual(a, b);
});

test('concurrent calls on the same file share one parse', async () => {
	const file = claudeSession();
	const [a, b] = await Promise.all([analyzeSessionFile(file), analyzeSessionFile(file)]);
	assert.ok(a);
	assert.equal(a, b);
});

test('bad input resolves to null instead of throwing', async () => {
	assert.equal(await analyzeSessionFile(path.join(fakeHome, 'missing', 'nope.jsonl')), null);
	assert.equal(await analyzeSessionFile(fakeHome), null);
	const empty = path.join(fakeHome, '.copilot', 'session-state', '33333333-3333-4333-8333-333333333333', 'events.jsonl');
	fs.mkdirSync(path.dirname(empty), { recursive: true });
	fs.writeFileSync(empty, '');
	assert.equal(await analyzeSessionFile(empty), null);
});

test('malformed and non-session files resolve to null, not to an all-zero usage', async () => {
	// Path-matched Claude Code file with garbage content: the adapter yields zero events.
	const garbage = path.join(fakeHome, '.claude', 'projects', '-x', '55555555-5555-4555-8555-555555555555.jsonl');
	fs.mkdirSync(path.dirname(garbage), { recursive: true });
	fs.writeFileSync(garbage, '{not json\n\u0000\u0001\n');
	assert.equal(await analyzeSessionFile(garbage), null);

	// Valid JSON that is not a session: the generic parser maps it to zero counts.
	const notASession = path.join(fakeHome, 'notes', 'config.json');
	fs.mkdirSync(path.dirname(notASession), { recursive: true });
	fs.writeFileSync(notASession, JSON.stringify({ hello: 'world', items: [1, 2, 3] }));
	assert.equal(await analyzeSessionFile(notASession), null);
});

test('a session with no activity yet is null until it records some', async () => {
	const file = path.join(fakeHome, '.copilot', 'session-state', '66666666-6666-4666-8666-666666666666', 'events.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ type: 'session.start', timestamp: '2026-10-01T09:00:00.000Z', data: {} }) + '\n');
	assert.equal(await analyzeSessionFile(file), null);

	fs.appendFileSync(file, JSON.stringify({ type: 'user.message', timestamp: '2026-10-01T09:00:01.000Z', data: { content: 'hello' } }) + '\n');
	const usage = await analyzeSessionFile(file);
	assert.ok(usage, 'the cached null is re-checked once the file changes');
	assert.equal(usage.interactions, 1);
});

test('files in the OS temp directory are refused, like everywhere else', async () => {
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aief-lib-temp-'));
	try {
		const file = path.join(tempRoot, '.copilot', 'session-state', '77777777-7777-4777-8777-777777777777', 'events.jsonl');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.copyFileSync(path.join(FIXTURES, 'copilot-cli-events.jsonl'), file);
		assert.equal(await analyzeSessionFile(file), null);
	} finally {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	}
});

test('the temp directory check resolves paths without a synchronous file system call', async t => {
	const oversized = oversizedCopilotCliLog([usageRecordLine('u1', 1000, 'claude-sonnet-4.5', '2026-10-10T12:00:00.000Z')]);
	const regular = claudeSession();
	const native = t.mock.method(fs.realpathSync, 'native');
	assert.ok(await analyzeSessionFile(regular));
	assert.ok(await analyzeSessionFile(oversized));
	// The editor label lookup reads small sidecar files synchronously, by design.
	const resolved = native.mock.calls.map(call => call.arguments[0]);
	assert.deepEqual(resolved.filter(file => file === regular || file === oversized), []);
});

test('analyzeSessionFiles: maps each parsed path and leaves out the ones that failed', async () => {
	const claude = claudeSession();
	const cli = copilotCliSession();
	const missing = path.join(fakeHome, 'missing.jsonl');
	const results = await analyzeSessionFiles([claude, cli, missing, claude]);
	assert.deepEqual([...results.keys()].sort(), [claude, cli].sort());
	assert.equal(results.get(cli)?.copilotNanoAiu, 3_750_000_000);
	assert.equal(results.get(claude)?.filePath, claude);
});
