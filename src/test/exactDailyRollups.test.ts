import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildExactDailyRollups, exactDailyFractions } from '../exactDailyRollups';
import { estimateTokensFromJsonlSession } from '../tokenEstimation';
import { usageRecordsSplitTheTotal } from '../cliUsageRecords';

/** Noon local time on 2026-12-<day>, so the local day key is stable in every time zone. */
const at = (day: number, hour = 12): string => new Date(2026, 11, day, hour).toISOString();
const YESTERDAY = '2026-12-17';
const TODAY = '2026-12-18';

function usageRecord(usageId: string, timestamp: string, model: string, inputTokens: number, outputTokens: number, nanoAiu: number, cacheReadTokens = 0): string {
	return JSON.stringify({
		type: 'session.usage_record',
		timestamp,
		data: { usage: { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, accounting: { usageId }, copilotUsage: { totalNanoAiu: nanoAiu } } },
	});
}

const userMessage = (timestamp: string, content: string): string => JSON.stringify({ type: 'user.message', timestamp, data: { content } });

/** One 9M-token turn yesterday and one 1M-token turn today (two turns today, the second costing nothing). */
function unequalTwoDayLog(): string {
	return [
		userMessage(at(17), 'refactor the whole repository'),
		usageRecord('a', at(17, 13), 'claude-opus-5.5', 8_800_000, 200_000, 9_000_000_000, 6_000_000),
		usageRecord('b', at(17, 14), 'gpt-6-luna', 0, 0, 0),
		userMessage(at(18), 'fix the typo'),
		usageRecord('c', at(18, 13), 'gpt-6-luna', 950_000, 50_000, 1_000_000_000, 500_000),
		userMessage(at(18, 15), 'thanks'),
	].join('\n');
}

test('estimateTokensFromJsonlSession: usage records give each day its own models, tokens, cache reads and nano-AIU', () => {
	const result = estimateTokensFromJsonlSession(unequalTwoDayLog());
	assert.equal(result.actualTokens, 10_000_000);
	const days = result.dailyExactUsage!;
	assert.deepEqual(Object.keys(days).sort(), [YESTERDAY, TODAY]);
	assert.equal(days[YESTERDAY].actualTokens, 9_000_000);
	assert.equal(days[YESTERDAY].nanoAiu, 9_000_000_000);
	assert.equal(days[YESTERDAY].cacheReadTokens, 6_000_000);
	assert.deepEqual(Object.keys(days[YESTERDAY].modelUsage), ['claude-opus-5.5'], 'a call with no tokens and no billing adds nothing to its day');
	assert.equal(days[TODAY].actualTokens, 1_000_000);
	assert.deepEqual(Object.keys(days[TODAY].modelUsage), ['gpt-6-luna']);
});

test('estimateTokensFromJsonlSession: no usage records, no per-day exact usage', () => {
	const result = estimateTokensFromJsonlSession([userMessage(at(17), 'hi'), JSON.stringify({ type: 'assistant.message', timestamp: at(17), data: { content: 'hello' } })].join('\n'));
	assert.equal(result.dailyExactUsage, undefined);
});

test('buildExactDailyRollups: places the session on the days its tokens were used, not by turn count', () => {
	const result = estimateTokensFromJsonlSession(unequalTwoDayLog());
	const rollups = buildExactDailyRollups({
		dailyUsage: result.dailyExactUsage!,
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 2 },
		totals: {
			tokens: 10_000_000,
			actualTokens: result.actualTokens,
			thinkingTokens: 0,
			cacheReadTokens: result.cacheReadTokens,
			modelUsage: result.modelUsage,
			exactCostDollars: 100,
		},
		primaryTaskCategory: 'Coding',
	})!;
	// Turn-weighted this would be 1/3 and 2/3; the records put 90% on yesterday.
	assert.equal(rollups[YESTERDAY].actualTokens, 9_000_000);
	assert.equal(rollups[TODAY].actualTokens, 1_000_000);
	assert.equal(rollups[YESTERDAY].tokens, 9_000_000);
	assert.equal(rollups[YESTERDAY].interactions, 1, 'each day keeps its own turns');
	assert.equal(rollups[TODAY].interactions, 2);
	assert.equal(rollups[YESTERDAY].cachedReadTokens, 6_000_000);
	assert.equal(rollups[TODAY].cachedReadTokens, 500_000);
	assert.ok(Math.abs(rollups[YESTERDAY].copilotExactCostDollars! - 90) < 1e-9, 'cost follows each day\'s nano-AIU');
	assert.ok(Math.abs(rollups[TODAY].copilotExactCostDollars! - 10) < 1e-9);
	// Per model: Opus only yesterday, Luna's tokens only today.
	assert.equal(rollups[TODAY].modelUsage['claude-opus-5.5'], undefined);
	assert.equal(rollups[YESTERDAY].modelUsage['claude-opus-5.5'].inputTokens, 8_800_000);
	assert.equal(rollups[TODAY].modelUsage['gpt-6-luna'].inputTokens, 950_000);
	assert.equal(rollups[YESTERDAY].modelUsage['gpt-6-luna'], undefined, 'a zero-token call adds no usage');
	assert.equal(rollups[YESTERDAY].primaryTaskCategory, 'Coding');
});

test('buildExactDailyRollups: a day with turns but no records keeps its turns and no tokens; a day with records and no turn has 0 turns', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: { [YESTERDAY]: { modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } }, actualTokens: 1000, cacheReadTokens: 0, nanoAiu: 0 } },
		dailyInteractions: { [TODAY]: 3 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } } },
	})!;
	assert.deepEqual(rollups[YESTERDAY].interactions, 0);
	assert.equal(rollups[YESTERDAY].actualTokens, 1000);
	assert.equal(rollups[TODAY].interactions, 3);
	assert.equal(rollups[TODAY].actualTokens, 0);
	assert.equal(rollups[TODAY].copilotExactCostDollars, undefined, 'no exact cost, none on the days');
});

test('buildExactDailyRollups: a looked-up total the records match is split by them, including models the records never saw', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: {
			[YESTERDAY]: { modelUsage: { a: { inputTokens: 750, outputTokens: 0, sessions: 0 } }, actualTokens: 750, cacheReadTokens: 0, nanoAiu: 0 },
			[TODAY]: { modelUsage: { a: { inputTokens: 250, outputTokens: 0, sessions: 0 } }, actualTokens: 250, cacheReadTokens: 0, nanoAiu: 0 },
		},
		dailyInteractions: {},
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 40, modelUsage: { b: { inputTokens: 1000, outputTokens: 0, sessions: 0 } }, exactCostDollars: 4 },
	})!;
	assert.equal(rollups[YESTERDAY].modelUsage.b.inputTokens, 750, 'unknown model split by the day\'s share of all recorded tokens');
	assert.equal(rollups[YESTERDAY].thinkingTokens, 30);
	assert.ok(Math.abs(rollups[YESTERDAY].copilotExactCostDollars! - 3) < 1e-9, 'no nano-AIU on the records: cost split by tokens');
});

test('buildExactDailyRollups: records that cover only part of the total leave the turn split in place', () => {
	const dailyUsage = { [TODAY]: { modelUsage: {}, actualTokens: 1000, cacheReadTokens: 0, nanoAiu: 0 } };
	assert.equal(buildExactDailyRollups({ dailyUsage, dailyInteractions: {}, totals: { tokens: 0, actualTokens: 4000, thinkingTokens: 0, modelUsage: {} } }), undefined);
	assert.equal(buildExactDailyRollups({ dailyUsage: {}, dailyInteractions: { [TODAY]: 1 }, totals: { tokens: 0, actualTokens: 4000, thinkingTokens: 0, modelUsage: {} } }), undefined);
	assert.equal(usageRecordsSplitTheTotal(dailyUsage, 1005), true, 'within rounding');
});

test('exactDailyFractions: each day\'s share of the recorded tokens', () => {
	const fractions = exactDailyFractions(estimateTokensFromJsonlSession(unequalTwoDayLog()).dailyExactUsage!);
	assert.ok(Math.abs(fractions[YESTERDAY] - 0.9) < 1e-12);
	assert.ok(Math.abs(fractions[TODAY] - 0.1) < 1e-12);
	assert.deepEqual(exactDailyFractions({}), {});
});

test('buildExactDailyRollups: each cache field follows its own recorded days, not the model\'s input share', () => {
	// Same model: 1M cache writes yesterday, 1M cache reads today (as Claude Code records them).
	const model = 'claude-opus-4.5';
	const day = (input: number, cacheCreation: number, cachedRead: number) => ({
		modelUsage: { [model]: { inputTokens: input, outputTokens: 1_000, sessions: 0, ...(cacheCreation ? { cacheCreationTokens: cacheCreation, cacheCreation1hTokens: cacheCreation } : {}), ...(cachedRead ? { cachedReadTokens: cachedRead } : {}) } },
		actualTokens: input + 1_000, cacheReadTokens: cachedRead, nanoAiu: 0,
	});
	const rollups = buildExactDailyRollups({
		dailyUsage: { [YESTERDAY]: day(1_010_000, 1_000_000, 0), [TODAY]: day(1_010_000, 0, 1_000_000) },
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: {
			tokens: 2_022_000, actualTokens: 2_022_000, thinkingTokens: 0, cacheReadTokens: 1_000_000,
			modelUsage: { [model]: { inputTokens: 2_020_000, outputTokens: 2_000, sessions: 1, cacheCreationTokens: 1_000_000, cacheCreation1hTokens: 1_000_000, cachedReadTokens: 1_000_000 } },
		},
	})!;
	assert.equal(rollups[YESTERDAY].modelUsage[model].cacheCreationTokens, 1_000_000);
	assert.equal(rollups[YESTERDAY].modelUsage[model].cacheCreation1hTokens, 1_000_000);
	assert.equal(rollups[YESTERDAY].modelUsage[model].cachedReadTokens, 0);
	assert.equal(rollups[TODAY].modelUsage[model].cacheCreationTokens, 0);
	assert.equal(rollups[TODAY].modelUsage[model].cachedReadTokens, 1_000_000);
	assert.equal(rollups[TODAY].modelUsage[model].inputTokens, 1_010_000, 'input still follows the input share');
});
