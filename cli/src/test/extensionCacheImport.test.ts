/**
 * importExtensionSessionCache() seeds the CLI/desktop session cache from the VS Code extension's
 * snapshots: only current entries of regular session files, never writing the snapshots, and
 * tolerating stale, corrupt and incompatible ones. Fixture snapshots and session files live in a
 * temp home, so no real VS Code profile or CLI cache is touched.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { calculateDetailedStats, importExtensionSessionCache, processSessionFile } from '../helpers';
import { getCachePath, getCached, loadCache } from '../cliCache';
import { EXTENSION_SESSION_CACHE_MIN_VERSION } from '../../../src/extensionSessionCache';
import { toLocalDayKey } from '../../../src/utils/dayKeys';

function useTempHome(t: TestContext): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-cache-import-'));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
		fs.rmSync(home, { recursive: true, force: true });
	});
	return home;
}

/** A VS Code chat session file (content irrelevant: an imported entry is served without reading it). */
function sessionFile(home: string, id: string, content = '{"requests":[]}'): { file: string; stat: fs.Stats } {
	const file = path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'workspaceStorage', 'ws1', 'chatSessions', `${id}.json`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const fd = fs.openSync(file, 'w');
	try {
		fs.writeFileSync(fd, content);
		return { file, stat: fs.fstatSync(fd) };
	} finally {
		fs.closeSync(fd);
	}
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

function extensionEntry(stat: fs.Stats, tokens: number, overrides: Record<string, unknown> = {}) {
	return {
		tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 2,
		modelUsage: { 'gpt-5': { inputTokens: tokens - 10, outputTokens: 10 } },
		mtime: Math.round(stat.mtimeMs), size: stat.size,
		usageAnalysis: { toolCalls: { total: 0, byTool: {} }, mcpTools: { total: 0, byServer: {}, byTool: {} } },
		repository: 'https://github.com/example/repo.git', repositoryResolved: true,
		dailyRollups: { '2026-11-02': { tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 2, modelUsage: {} } },
		...overrides,
	};
}

function writeSnapshot(home: string, edition: string, entries: Record<string, unknown>, overrides: Record<string, unknown> = {}): string {
	const file = path.join(home, 'AppData', 'Roaming', edition, 'User', 'globalStorage', 'robbos.ai-engineering-fluency', 'cache_prod.snapshot.json');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, cacheVersion: EXTENSION_SESSION_CACHE_MIN_VERSION, cacheId: 'prod', generatedAt: 1000, entries, ...overrides }));
	return file;
}

test('current entries are imported and served without parsing; stale and DB-backed ones are not; snapshots are never written', async t => {
	const home = useTempHome(t);
	const current = sessionFile(home, '11111111-1111-4111-8111-111111111111');
	const changed = sessionFile(home, '22222222-2222-4222-8222-222222222222');
	const dbSession = path.join(home, '.local', 'share', 'opencode', 'opencode.db#ses_1');
	const stable = writeSnapshot(home, 'Code', {
		[current.file]: extensionEntry(current.stat, 5000),
		// Parsed when the file was smaller: it changed since, so it must be parsed afresh.
		[changed.file]: extensionEntry(changed.stat, 7000, { size: changed.stat.size - 1 }),
		[dbSession]: extensionEntry(current.stat, 9000),
	});
	const insiders = writeSnapshot(home, 'Code - Insiders', {});
	fs.writeFileSync(insiders, '{"schemaVersion":1,"entries":{'); // corrupt
	const before = [stable, insiders].map(readFileState);

	const result = await importExtensionSessionCache([current.file, changed.file, dbSession], {
		snapshotPaths: [stable, insiders], now: new Date(2026, 10, 15),
	});

	assert.equal(result.imported, 1);
	assert.equal(result.candidates, 2, 'the DB-backed session is not a candidate');
	assert.equal(result.stale, 1);
	assert.deepEqual(result.snapshots.map(s => [s.used, s.reason]), [[true, undefined], [false, 'corrupt']]);

	const cached = getCached(current.file, current.stat.mtimeMs, current.stat.size);
	assert.equal(cached?.tokens, 5000);
	assert.equal(cached?.viewAttributesResolved, true);
	assert.deepEqual(cached?.dailyFractions, { '2026-11-02': 1 });
	assert.equal(cached?.editorSource, 'VS Code');
	assert.equal(getCached(changed.file, changed.stat.mtimeMs, changed.stat.size), null);
	// Served from the seeded cache: the file itself ({"requests":[]}) would parse to no tokens.
	assert.equal((await processSessionFile(current.file))?.tokens, 5000);

	assert.deepEqual([stable, insiders].map(readFileState), before, 'snapshots untouched');

	const again = await importExtensionSessionCache([current.file], { snapshotPaths: [stable] });
	assert.equal(again.imported, 0);
	assert.equal(again.alreadyCached, 1, 'an entry already in the cache is kept');
});

test('the most recently written snapshot wins; incompatible and missing snapshots are skipped', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '33333333-3333-4333-8333-333333333333');
	const older = writeSnapshot(home, 'Code', { [session.file]: extensionEntry(session.stat, 100) }, { generatedAt: 1000 });
	const newer = writeSnapshot(home, 'Code - Insiders', { [session.file]: extensionEntry(session.stat, 200) }, { generatedAt: 2000 });
	const devCache = path.join(home, 'dev', 'cache_prod.snapshot.json');
	fs.mkdirSync(path.dirname(devCache), { recursive: true });
	fs.writeFileSync(devCache, JSON.stringify({ schemaVersion: 1, cacheVersion: EXTENSION_SESSION_CACHE_MIN_VERSION - 1, entries: { [session.file]: extensionEntry(session.stat, 300) } }));

	const result = await importExtensionSessionCache([session.file], { snapshotPaths: [older, newer, devCache, path.join(home, 'missing.json')] });
	assert.equal(result.imported, 1);
	assert.equal(getCached(session.file, session.stat.mtimeMs, session.stat.size)?.tokens, 200);
	assert.deepEqual(result.snapshots.map(s => s.reason ?? 'used'), ['used', 'used', `cache-version (${EXTENSION_SESSION_CACHE_MIN_VERSION - 1})`, 'missing']);
});

test('with no usable snapshot nothing is imported', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '44444444-4444-4444-8444-444444444444');
	const result = await importExtensionSessionCache([session.file], { snapshotPaths: [path.join(home, 'none.json')] });
	assert.equal(result.imported, 0);
	assert.equal(result.candidates, 0);
	assert.equal(getCached(session.file, session.stat.mtimeMs, session.stat.size), null);
});

test('imported daily rollups preserve exact Copilot charges through calculateDetailedStats', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '55555555-5555-4555-8555-555555555555');
	const now = new Date();
	const earlier = new Date(now.getTime() - 10 * 86_400_000);
	const todayKey = toLocalDayKey(now);
	const earlierKey = toLocalDayKey(earlier);
	const rollup = (tokens: number, exactCost: number) => ({
		tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 1,
		modelUsage: { 'gpt-5': { inputTokens: tokens - 10, outputTokens: 10, sessions: 0 } },
		copilotExactCostDollars: exactCost,
	});
	const snapshot = writeSnapshot(home, 'Code', {
		[session.file]: extensionEntry(session.stat, 1000, {
			copilotExactCostDollars: 0.10,
			dailyRollups: {
				[earlierKey]: rollup(500, 0.09),
				[todayKey]: rollup(500, 0.01),
			},
		}),
	});

	await importExtensionSessionCache([session.file], { snapshotPaths: [snapshot] });
	assert.equal(getCached(session.file, session.stat.mtimeMs, session.stat.size)?.dailyRollups?.[todayKey].copilotExactCostDollars, 0.01);
	const stats = await calculateDetailedStats([session.file]);
	const todayCosts = stats.today.billingGroupCosts;
	const last30Costs = stats.last30Days.billingGroupCosts;
	assert.ok(todayCosts);
	assert.ok(last30Costs);
	assert.ok(Math.abs(todayCosts['GitHub Copilot'] - 0.01) < 1e-12);
	assert.ok(Math.abs(last30Costs['GitHub Copilot'] - 0.10) < 1e-12);
});

test('a pre-rollups desktop cache is invalidated so current extension entries are imported', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '66666666-6666-4666-8666-666666666666');
	const dayKey = toLocalDayKey(new Date(session.stat.mtimeMs));
	const importedRollups = {
		[dayKey]: {
			tokens: 1000,
			actualTokens: 1000,
			thinkingTokens: 0,
			interactions: 2,
			modelUsage: { 'gpt-5': { inputTokens: 900, outputTokens: 100, sessions: 0 } },
			copilotExactCostDollars: 0.1,
		},
	};

	// This is the version-27 shape written before dailyRollups was added: the entry is current and
	// its view attributes are resolved, but it has no dated rollups to preserve exact charges.
	const cachePath = getCachePath();
	fs.mkdirSync(path.dirname(cachePath), { recursive: true });
	fs.writeFileSync(cachePath, JSON.stringify({
		version: 27,
		entries: {
			[session.file]: {
				mtime: session.stat.mtimeMs,
				size: session.stat.size,
				data: {
					file: session.file,
					lastModified: new Date(session.stat.mtimeMs).toISOString(),
					tokens: 1000,
					actualTokens: 1000,
					thinkingTokens: 0,
					interactions: 2,
					modelUsage: { 'gpt-5': { inputTokens: 900, outputTokens: 100 } },
					copilotNanoAiu: 0,
					dailyFractions: { [dayKey]: 1 },
					editorSource: 'VS Code',
					repository: 'https://github.com/example/repo.git',
					viewAttributesResolved: true,
				},
			},
		},
	}));
	const snapshot = writeSnapshot(home, 'Code', {
		[session.file]: extensionEntry(session.stat, 1000, {
			copilotExactCostDollars: 0.1,
			dailyRollups: importedRollups,
		}),
	});

	loadCache();
	const result = await importExtensionSessionCache([session.file], { snapshotPaths: [snapshot] });

	assert.equal(result.imported, 1, 'the old cache does not suppress the extension re-import');
	assert.equal(result.alreadyCached, 0);
	const cached = getCached(session.file, session.stat.mtimeMs, session.stat.size);
	assert.deepEqual(cached?.dailyRollups, importedRollups);
	assert.equal(cached?.copilotNanoAiu, 10_000_000_000, '$0.10 at 1e-11 dollars per nano-AIU');
});

test('imported rollups keep token counters on the same dated shares as model usage', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '77777777-7777-4777-8777-777777777777');
	const now = new Date();
	const earlier = new Date(now.getTime() - 10 * 86_400_000);
	const todayKey = toLocalDayKey(now);
	const earlierKey = toLocalDayKey(earlier);
	const modelUsage = (inputTokens: number, outputTokens: number) => ({
		'gpt-5': { inputTokens, outputTokens, sessions: 0 },
	});
	const snapshot = writeSnapshot(home, 'Code', {
		[session.file]: extensionEntry(session.stat, 10_000, {
			tokens: 10_000,
			actualTokens: 10_000,
			interactions: 3,
			modelUsage: modelUsage(9000, 1000),
			copilotExactCostDollars: 0.1,
			dailyRollups: {
				[earlierKey]: {
					tokens: 9000, actualTokens: 7500, thinkingTokens: 0, interactions: 1,
					modelUsage: modelUsage(7000, 500), copilotExactCostDollars: 0.075,
				},
				[todayKey]: {
					tokens: 1000, actualTokens: 2500, thinkingTokens: 0, interactions: 2,
					modelUsage: modelUsage(2000, 500), copilotExactCostDollars: 0.025,
				},
			},
		}),
	});

	await importExtensionSessionCache([session.file], { snapshotPaths: [snapshot] });
	const stats = await calculateDetailedStats([session.file]);

	assert.equal(stats.today.tokens, 2500);
	assert.equal(stats.today.actualTokens, 2500);
	assert.equal(stats.today.estimatedTokens, 1000);
	assert.equal(stats.today.modelUsage['gpt-5'].inputTokens, 2000);
	assert.equal(stats.today.modelUsage['gpt-5'].outputTokens, 500);
	assert.equal(stats.today.avgInteractionsPerSession, 2);
	assert.equal(stats.last30Days.tokens, 10_000);
	assert.equal(stats.last30Days.actualTokens, 10_000);
	assert.ok(Math.abs((stats.today.billingGroupCosts?.['GitHub Copilot'] ?? 0) - 0.025) < 1e-12);
	assert.ok(Math.abs((stats.last30Days.billingGroupCosts?.['GitHub Copilot'] ?? 0) - 0.1) < 1e-12);
});

test('empty imported rollups use proportional fallback with session usage and exact charges', async t => {
	const home = useTempHome(t);
	const session = sessionFile(home, '88888888-8888-4888-8888-888888888888');
	const snapshot = writeSnapshot(home, 'Code', {
		[session.file]: extensionEntry(session.stat, 1000, {
			copilotExactCostDollars: 0.1,
			dailyRollups: {},
		}),
	});

	await importExtensionSessionCache([session.file], { snapshotPaths: [snapshot] });
	assert.equal(getCached(session.file, session.stat.mtimeMs, session.stat.size)?.dailyRollups, undefined);
	const stats = await calculateDetailedStats([session.file]);

	assert.equal(stats.today.tokens, 1000);
	assert.ok((stats.today.modelUsage['gpt-5']?.inputTokens ?? 0) > 0);
	assert.ok(Math.abs((stats.today.billingGroupCosts?.['GitHub Copilot'] ?? 0) - 0.1) < 1e-12);
});
