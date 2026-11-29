/**
 * "Sessions in the last 30 days" is ONE number on every screen (#2767). One synthetic fixture set
 * is run through every payload that reports it: Details (`usage`), Usage Analysis / Fluency,
 * and the daily stats behind Chart and Efficiency Cost Attribution.
 *
 * Fixture (all VS Code chat-session JSON, so no real data is involved):
 *  - multi-day:      one session with requests on three different days  -> counts ONCE
 *  - single-request: one request today                                  -> counts
 *  - zero-interaction: a file with no requests                          -> never a session
 *  - sub-agent:      a transcript under `subagents/`                    -> folded into its parent, not a session
 *  - old-events:     events 60 days old in a file touched just now      -> not in the window
 */
import test, { type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateDailyStats, calculateDetailedStats, calculateUsageAnalysisStats } from '../helpers';
import { disableCache } from '../cliCache';
import { countDistinctSessions, last30DaysStartKey } from '../../../src/sessionCounting';
import { computeCostAttribution, type EfficiencyDeps } from '../../../src/efficiencyAnalysis';

const DAY_MS = 86_400_000;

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

function fixtureFiles(t: TestContext): string[] {
	// Under the git-ignored build output: the size-guarded reader refuses os.tmpdir().
	const root = fs.mkdtempSync(path.join(__dirname, 'count-consistency-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const now = Date.now();
	return [
		writeSession(root, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json', [request('m1', now - 9 * DAY_MS), request('m2', now - 5 * DAY_MS), request('m3', now - DAY_MS)]),
		writeSession(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.json', [request('s1', now - 60_000)]),
		writeSession(root, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc.json', []),
		writeSession(root, path.join('subagents', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd.json'), [request('a1', now - 120_000)]),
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
