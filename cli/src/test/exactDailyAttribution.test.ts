/**
 * A Copilot CLI session whose `session.usage_record` events date every LLM call is placed on its
 * days by those records — tokens, models and exact cost — while each day keeps its own turns.
 * The same session without records keeps the turn-weighted split.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateDailyStats, calculateDetailedStats, processSessionFile } from '../helpers';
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

test('calculateDetailedStats: a period with turns and no recorded tokens counts its turns and the session, not tokens', async () => {
	const file = writeSession([
		userMessage(plus(earlier, 0), 1),
		usageRecord('a', plus(earlier, 1), 900, 100, 1_000_000),
		userMessage(plus(today, 0), 2),
		userMessage(plus(today, 5), 3),
	]);
	const stats = await calculateDetailedStats([file]);
	assert.equal(stats.today.sessions, 1);
	assert.equal(stats.today.avgInteractionsPerSession, 2);
	assert.equal(stats.today.tokens, 0);
	assert.deepEqual(stats.today.modelUsage, {}, 'no zero-token model rows');
	assert.equal(stats.last30Days.actualTokens, 1_000);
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

test('daily stats and period totals give each day its own models when the records place them', async () => {
	const file = writeSession([
		userMessage(plus(earlier, 0), 1),
		{ type: 'session.usage_record', timestamp: plus(earlier, 1), data: { usage: { model: 'claude-opus-5.5', inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { usageId: 'x' }, copilotUsage: { totalNanoAiu: 9_000_000_000 } } } },
		userMessage(plus(today, 0), 2),
		{ type: 'session.usage_record', timestamp: plus(today, 1), data: { usage: { model: 'gpt-6-luna', inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { usageId: 'y' }, copilotUsage: { totalNanoAiu: 1_000_000_000 } } } },
	]);
	const days = await calculateDailyStats([file]);
	const todayStats = days.find(d => d.date === TODAY)!;
	const earlierStats = days.find(d => d.date === EARLIER)!;
	assert.deepEqual(Object.keys(todayStats.modelUsage), ['gpt-6-luna'], 'equal-token days do not each get both models');
	assert.deepEqual(Object.keys(earlierStats.modelUsage), ['claude-opus-5.5']);
	const stats = await calculateDetailedStats([file]);
	assert.deepEqual(Object.keys(stats.today.modelUsage), ['gpt-6-luna']);
	assert.equal(stats.today.modelUsage['gpt-6-luna'].inputTokens, 900);
});

test('activityDays: a day with turns and no tokens is still an active day', async () => {
	const { activityDays, sessionLastActivityDay } = await import('../helpers');
	const data = { dailyFractions: { [EARLIER]: 1 }, dailyInteractions: { [EARLIER]: 1, [TODAY]: 1 } };
	assert.deepEqual(activityDays(data), { [EARLIER]: 1, [TODAY]: 0 });
	assert.equal(sessionLastActivityDay(activityDays(data), new Date(0)), TODAY);
	assert.deepEqual(activityDays({ dailyFractions: { [EARLIER]: 1 } }), { [EARLIER]: 1 });
});

test('processSessionFile: undated turns are split like the tokens, in whole turns that add up to the session\'s', async () => {
	const undated = (n: number) => ({ type: 'user.message', id: `u${n}`, data: { content: `turn ${n}` } });
	const data = await processSessionFile(writeSession([
		undated(1),
		usageRecord('a', plus(earlier, 1), 8_800_000, 200_000, 9_000_000_000),
		undated(2),
		usageRecord('b', plus(today, 1), 950_000, 50_000, 1_000_000_000),
		undated(3),
	]));
	assert.ok(data);
	assert.equal(data.interactions, 3);
	assert.deepEqual(data.dailyInteractions, { [EARLIER]: 3 }, 'not 3 + 1');
	const rollups = dailyRollupsFromCliData(data);
	assert.equal(Object.values(rollups).reduce((s, r) => s + r.interactions, 0), 3, 'the rollups agree');
});

test('daily stats keep exact cost billed on a day with no tokens', async () => {
	const file = writeSession([
		userMessage(plus(earlier, 0), 1),
		usageRecord('a', plus(earlier, 1), 900, 100, 1_000_000_000),
		userMessage(plus(today, 0), 2),
		usageRecord('b', plus(today, 1), 0, 0, 9_000_000_000),
	]);
	const days = await calculateDailyStats([file]);
	const exactOn = (date: string) => Object.values(days.find(d => d.date === date)?.modelEfficiency ?? {}).reduce((s, e) => s + (e.exactCost ?? 0), 0);
	assert.ok(Math.abs(exactOn(EARLIER) - 0.01) < 1e-12, `earlier: ${exactOn(EARLIER)}`);
	assert.ok(Math.abs(exactOn(TODAY) - 0.09) < 1e-12, `today's $0.09 is kept, not dropped: ${exactOn(TODAY)}`);
	assert.equal(days.find(d => d.date === TODAY)?.tokens, 0);
});

test('an imported estimated session keeps its turn-only day in the fallback project rollups', async () => {
	const { convertExtensionSessionEntry } = await import('../../../src/extensionSessionCache');
	const entry = {
		tokens: 1_000, actualTokens: 0, thinkingTokens: 0, interactions: 3, mtime: 0, size: 0,
		modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } },
		usageAnalysis: { toolCalls: { total: 0, byTool: {} }, mcpTools: { total: 0, byServer: {}, byTool: {} } },
		dailyRollups: {
			[EARLIER]: { tokens: 1_000, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } } },
			[TODAY]: { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: {} },
		},
	} as unknown as import('../../../src/types').SessionFileCache;
	const { data } = convertExtensionSessionEntry(entry, today);
	assert.equal(data.dailyExactUsage, undefined, 'an estimated session takes the fraction fallback');
	const rollups = dailyRollupsFromCliData({ ...data, dailyInteractions: data.dailyInteractions });
	assert.deepEqual(Object.keys(rollups).sort(), [EARLIER, TODAY].sort());
	assert.equal(rollups[TODAY].interactions, 2, 'the turn-only day keeps its turns');
	assert.equal(rollups[TODAY].tokens, 0);
	assert.deepEqual(rollups[TODAY].modelUsage, {});
	assert.equal(rollups[EARLIER].tokens, 1_000);
});

test('calculateDetailedStats: a billing-only day keeps an otherwise old session in the period that owns its charge', async () => {
	const old = new Date(today.getTime() - 70 * 86_400_000);
	const file = writeSession([
		userMessage(plus(old, 0), 1),
		usageRecord('a', plus(old, 1), 900, 100, 1_000_000_000),
		usageRecord('b', plus(today, 1), 0, 0, 9_000_000_000),
	]);
	const stats = await calculateDetailedStats([file]);
	assert.ok(Math.abs((stats.today.estimatedCostCopilot ?? 0) - 0.09) < 1e-12, `today's $0.09 charge is counted: ${stats.today.estimatedCostCopilot}`);
	assert.equal(stats.today.tokens, 0);
});
