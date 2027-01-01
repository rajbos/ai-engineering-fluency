/**
 * "Sessions in the last 30 days" is ONE number on every screen (#2767). One synthetic fixture set
 * is run through every payload that reports it: Details (`usage`), Usage Analysis / Fluency,
 * and the daily stats behind Chart and Efficiency Cost Attribution.
 *
 * Fixture (all VS Code chat-session JSON, so no real data is involved):
 *  - multi-day:      one session with requests on three different days  -> counts ONCE
 *  - single-request: one request today                                  -> counts
 *  - zero-interaction: a file with no requests                          -> never a session
 *  - sub-agent:      a transcript supplied directly to the lower-level tests -> tokens, not a session
 *  - old-events:     events 60 days old in a file touched just now      -> not in the window
 */
import test, { type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'node:util';

import { calculateDailyStats, calculateDetailedStats, calculateUsageAnalysisStats } from '../helpers';
import { disableCache } from '../cliCache';
import { countDistinctSessions, last30DaysStartKey } from '../../../src/sessionCounting';
import { computeCostAttribution, type EfficiencyDeps } from '../../../src/efficiencyAnalysis';

const DAY_MS = 86_400_000;
const execFileAsync = promisify(execFile);

function request(id: string, when: number): Record<string, unknown> {
	return {
		requestId: id, timestamp: when, modelId: 'copilot/gpt-4o',
		message: { text: 'Write a test', parts: [{ text: 'Write a test' }] },
		response: [], result: { promptTokens: 100, outputTokens: 20 },
	};
}

function writeSession(root: string, relative: string, requests: Record<string, unknown>[]): string {
	const filePath = path.join(root, 'workspaceStorage', 'synthetic', 'chatSessions', relative);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify({ requests }));
	// Every file, including the old-events one, was written just now.
	const now = new Date();
	fs.utimesSync(filePath, now, now);
	return filePath;
}

function fixtureFiles(t: TestContext, home?: string): string[] {
	// Under the git-ignored build output: the size-guarded reader refuses os.tmpdir().
	const root = home ? path.join(home, '.vscode-server', 'data', 'User') : fs.mkdtempSync(path.join(__dirname, 'count-consistency-'));
	if (!home) { t.after(() => fs.rmSync(root, { recursive: true, force: true })); }
	const now = Date.now();
	return [
		writeSession(root, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json', [request('m1', now - 9 * DAY_MS), request('m2', now - 5 * DAY_MS), request('m3', now - DAY_MS)]),
		writeSession(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json', [request('s1', now - 60_000)]),
		writeSession(root, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc.json', []),
		...(home ? [] : [writeSession(root, path.join('subagents', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd.json'), [request('a1', now - 120_000)])]),
		writeSession(root, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.json', [request('o1', now - 60 * DAY_MS)]),
	];
}

const deps: EfficiencyDeps = { calculateEstimatedCost: () => 0 } as unknown as EfficiencyDeps;

test('every payload reports the same session count for the last 30 days', async t => {
	disableCache();
	const files = fixtureFiles(t);
	const expected = 2; // multi-day (once) + single-request

	const details = await calculateDetailedStats(files);
	assert.equal(details.last30Days.sessions, expected, 'Details');

	const usage = await calculateUsageAnalysisStats(files);
	assert.equal(usage.last30Days.sessions, expected, 'Usage Analysis / Fluency');

	const dailyStats = await calculateDailyStats(files);
	const window = dailyStats.filter(day => day.date >= last30DaysStartKey(new Date()));
	assert.equal(countDistinctSessions(window), expected, 'Chart');
	// The per-day series stays "active sessions that day": the multi-day session shows on three days.
	assert.equal(window.reduce((sum, day) => sum + day.sessions, 0), expected + 2, 'per-day series');
	// Efficiency Cost Attribution takes the same distinct count (it needs tokens on both sides).
	const attribution = computeCostAttribution(window, window, deps);
	assert.equal(attribution?.cur.sessions, expected, 'Efficiency Cost Attribution');
});

test('a sub-agent transcript adds its tokens to Details but is not a session of its own', async t => {
	disableCache();
	const files = fixtureFiles(t);
	const withSubAgent = await calculateDetailedStats(files);
	const withoutSubAgent = await calculateDetailedStats(files.filter(f => !f.includes('subagents')));
	assert.equal(withSubAgent.last30Days.sessions, withoutSubAgent.last30Days.sessions);
	assert.ok(withSubAgent.last30Days.tokens > withoutSubAgent.last30Days.tokens);
});

function cliHome(t: TestContext): string {
	const home = fs.mkdtempSync(path.join(__dirname, 'contract-home-'));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	return home;
}

async function runCli(home: string, command: string) {
	const env: NodeJS.ProcessEnv = {
		HOME: home,
		USERPROFILE: home,
		APPDATA: path.join(home, 'AppData', 'Roaming'),
		LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
		XDG_CONFIG_HOME: path.join(home, '.config'),
		XDG_DATA_HOME: path.join(home, '.local', 'share'),
		AI_ENGINEERING_FLUENCY_WSL: '0',
		...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
		...(process.env.PATH ? { PATH: process.env.PATH } : {}),
	};
	const cli = path.resolve(__dirname, '..', '..', 'dist', 'cli.js');
	const { stdout } = await execFileAsync(process.execPath, [cli, command, '--json', '--no-cache'], { cwd: home, env, maxBuffer: 64 * 1024 * 1024 });
	return JSON.parse(stdout);
}

test('built CLI reports consistent session counts across its JSON contracts', async t => {
	const home = cliHome(t);
	fixtureFiles(t, home);
	const [details, usage, all, chart] = await Promise.all(
		['usage', 'usage-analysis', 'all', 'chart'].map(command => runCli(home, command))
	);
	assert.equal(details.last30Days.sessions, 2, 'usage: two active parent sessions');
	assert.equal(usage.last30Days.sessions, 2, 'usage-analysis: two active parent sessions');
	assert.equal(all.details.last30Days.sessions, 2, 'all: details');
	assert.equal(all.usage.last30Days.sessions, 2, 'all: usage analysis');
	assert.ok(details.last30Days.tokens > 0, 'the discovered sessions have tokens');
	assert.equal(all.details.last30Days.tokens, details.last30Days.tokens, 'all and usage agree on tokens');
	assert.ok(chart.periods.day.tokensData.some((tokens: number) => tokens > 0), 'chart includes session tokens');
	assert.deepEqual(all.chart.periods.day.tokensData, chart.periods.day.tokensData, 'all and chart agree on daily tokens');
});

test('built CLI returns usable empty JSON contracts without sessions', async t => {
	const home = cliHome(t);
	const [details, usage, all, chart] = await Promise.all(
		['usage', 'usage-analysis', 'all', 'chart'].map(command => runCli(home, command))
	);
	assert.deepEqual(details.last30Days, {});
	assert.deepEqual(all.details.last30Days, {});
	assert.equal(usage.last30Days.sessions, 0);
	assert.equal(all.usage.last30Days.sessions, 0);
	assert.ok(chart.periods.day.tokensData.length > 0);
	assert.ok(chart.periods.day.tokensData.every((tokens: number) => tokens === 0));
	assert.deepEqual(all.chart.periods.day.tokensData, chart.periods.day.tokensData);
});
