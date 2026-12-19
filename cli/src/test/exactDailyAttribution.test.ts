/**
 * A Copilot CLI session whose `session.usage_record` events date every LLM call is placed on its
 * days by those records — tokens, models and exact cost — while each day keeps its own turns.
 * The same session without records keeps the turn-weighted split.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateDetailedStats, processSessionFile } from '../helpers';
import { disableCache } from '../cliCache';
import { dailyRollupsFromCliData } from '../copilotProjectSessions';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { NANO_AIU_TO_DOLLARS } from '../../../src/tokenEstimation';

// HOME/USERPROFILE point at a scratch dir, so nothing reads the developer's real ~/.copilot stores.
const fakeHome = fs.mkdtempSync(path.join(__dirname, '..', 'exact-daily-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
disableCache();
after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

const today = new Date(); today.setHours(12, 0, 0, 0);
const earlier = new Date(today.getTime() - 10 * 86_400_000);
const TODAY = toLocalDayKey(today);
const EARLIER = toLocalDayKey(earlier);
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000).toISOString();

const userMessage = (at: string, n: number) => ({ type: 'user.message', id: `u${n}`, timestamp: at, data: { content: `turn ${n}` } });
const usageRecord = (usageId: string, at: string, inputTokens: number, outputTokens: number, totalNanoAiu: number, model = 'claude-opus-5.5') => ({
	type: 'session.usage_record',
	timestamp: at,
	data: { usage: { model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { usageId }, copilotUsage: { totalNanoAiu } } },
});

let counter = 0;
function writeSession(events: object[]): string {
	const id = `e0000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
	const file = path.join(fakeHome, '.copilot', 'session-state', id, 'events.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
	return file;
}

/** One 9M-token turn ten days ago, then two turns today that use 1M tokens. */
const unequalSession = () => writeSession([
	userMessage(plus(earlier, 0), 1),
	usageRecord('a', plus(earlier, 1), 8_800_000, 200_000, 9_000_000_000),
	userMessage(plus(today, 0), 2),
	usageRecord('b', plus(today, 1), 950_000, 50_000, 1_000_000_000),
	userMessage(plus(today, 5), 3),
]);

const modelSwitchSession = () => writeSession([
	userMessage(plus(earlier, 0), 1),
	usageRecord('a', plus(earlier, 1), 8_800_000, 200_000, 9_000_000_000, 'claude-sonnet-4.5'),
	userMessage(plus(today, 0), 2),
	usageRecord('b', plus(today, 1), 950_000, 50_000, 1_000_000_000, 'gpt-4o'),
]);

test('processSessionFile: dated usage records split the session by tokens, with turns counted per day', async () => {
	const data = await processSessionFile(unequalSession());
	assert.ok(data);
	assert.equal(data.actualTokens, 10_000_000);
	assert.ok(Math.abs(data.dailyFractions[EARLIER] - 0.9) < 1e-12, JSON.stringify(data.dailyFractions));
	assert.ok(Math.abs(data.dailyFractions[TODAY] - 0.1) < 1e-12);
	assert.deepEqual(data.dailyInteractions, { [EARLIER]: 1, [TODAY]: 2 });
	assert.equal(data.dailyExactUsage?.[EARLIER].actualTokens, 9_000_000);
});

test('dailyRollupsFromCliData: each day\'s tokens, model usage and exact cost come from its own records', async () => {
	const data = (await processSessionFile(unequalSession()))!;
	const rollups = dailyRollupsFromCliData(data, data.copilotNanoAiu * NANO_AIU_TO_DOLLARS);
	assert.equal(rollups[EARLIER].actualTokens, 9_000_000);
	assert.equal(rollups[TODAY].actualTokens, 1_000_000);
	assert.equal(rollups[EARLIER].modelUsage['claude-opus-5.5'].outputTokens, 200_000);
	assert.equal(rollups[TODAY].modelUsage['claude-opus-5.5'].inputTokens, 950_000);
	assert.equal(rollups[EARLIER].interactions, 1);
	assert.equal(rollups[TODAY].interactions, 2);
	assert.ok(Math.abs(rollups[EARLIER].copilotExactCostDollars! - 0.09) < 1e-12);
	assert.ok(Math.abs(rollups[TODAY].copilotExactCostDollars! - 0.01) < 1e-12);
});

test('calculateDetailedStats: today carries only the tokens used today', async () => {
	const stats = await calculateDetailedStats([unequalSession()]);
	assert.equal(stats.today.actualTokens, 1_000_000);
	assert.equal(stats.today.avgInteractionsPerSession, 2, 'today\'s two turns, not a token share of three');
	assert.equal(stats.last30Days.actualTokens, 10_000_000);
});

test('calculateDetailedStats uses exact Copilot charges for each period', async () => {
	const stats = await calculateDetailedStats([unequalSession()]);
	const todayCosts = stats.today.billingGroupCosts;
	const last30Costs = stats.last30Days.billingGroupCosts;
	assert.ok(todayCosts);
	assert.ok(last30Costs);
	assert.ok(Math.abs(todayCosts['GitHub Copilot'] - 0.01) < 1e-12);
	assert.ok(Math.abs(last30Costs['GitHub Copilot'] - 0.10) < 1e-12);
	assert.ok(Math.abs((stats.today.estimatedCostCopilot ?? 0) - 0.01) < 1e-12);
	assert.ok(Math.abs((stats.last30Days.estimatedCostCopilot ?? 0) - 0.10) < 1e-12);
});

test('calculateDetailedStats uses dated models for multi-day sessions', async () => {
	const stats = await calculateDetailedStats([modelSwitchSession()]);
	assert.deepEqual(Object.keys(stats.today.modelUsage), ['gpt-4o']);
	assert.deepEqual(Object.keys(stats.today.editorModelUsage?.['Copilot CLI'] ?? {}), ['gpt-4o']);
	assert.equal(stats.today.modelUsage['claude-sonnet-4.5'], undefined);
	assert.ok(stats.last30Days.modelUsage['claude-sonnet-4.5']);
	assert.ok(stats.last30Days.modelUsage['gpt-4o']);
});

test('processSessionFile: without usage records the session keeps the turn-weighted split', async () => {
	const data = await processSessionFile(writeSession([
		userMessage(plus(earlier, 0), 1),
		{ type: 'assistant.message', timestamp: plus(earlier, 1), data: { content: 'a reply' } },
		userMessage(plus(today, 0), 2),
		userMessage(plus(today, 5), 3),
	]));
	assert.ok(data);
	assert.ok(Math.abs(data.dailyFractions[EARLIER] - 1 / 3) < 1e-12);
	assert.equal(data.dailyInteractions, undefined);
	assert.equal(data.dailyExactUsage, undefined);
});
