import test from 'node:test';
import * as assert from 'node:assert/strict';

import { allocateTurnsByShare, buildExactDailyRollups, exactDailyFractions } from '../exactDailyRollups';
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

const day = (modelUsage: Record<string, { inputTokens: number; outputTokens: number; sessions: number; cachedReadTokens?: number; cacheCreationTokens?: number }>, nanoAiu = 0) => {
	const actualTokens = Object.values(modelUsage).reduce((s, u) => s + u.inputTokens + u.outputTokens, 0);
	const cacheReadTokens = Object.values(modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0);
	return { modelUsage, actualTokens, cacheReadTokens, nanoAiu };
};

test('buildExactDailyRollups: per-model cache reads and writes follow their own recorded days, not the input share', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: {
			[YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 0, sessions: 0, cachedReadTokens: 0, cacheCreationTokens: 50 } }),
			[TODAY]: day({ m: { inputTokens: 100, outputTokens: 0, sessions: 0, cachedReadTokens: 100, cacheCreationTokens: 0 } }),
		},
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, cacheReadTokens: 100, modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0, cachedReadTokens: 100, cacheCreationTokens: 50 } } },
	})!;
	assert.equal(rollups[YESTERDAY].modelUsage.m.cachedReadTokens, 0);
	assert.equal(rollups[TODAY].modelUsage.m.cachedReadTokens, 100);
	assert.equal(rollups[YESTERDAY].modelUsage.m.cacheCreationTokens, 50);
	assert.equal(rollups[TODAY].modelUsage.m.cacheCreationTokens, 0);
	assert.equal(rollups[TODAY].cachedReadTokens, 100, 'agrees with the day-level cache count');
});

test('buildExactDailyRollups: a winning total with another model mix keeps the records\' daily totals', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: { [YESTERDAY]: day({ a: { inputTokens: 900, outputTokens: 0, sessions: 0 } }), [TODAY]: day({ b: { inputTokens: 100, outputTokens: 0, sessions: 0 } }) },
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, modelUsage: { a: { inputTokens: 100, outputTokens: 0, sessions: 0 }, b: { inputTokens: 900, outputTokens: 0, sessions: 0 } } },
	})!;
	assert.equal(rollups[YESTERDAY].actualTokens, 900, 'not reversed to 100 / 900 by the per-model split');
	assert.equal(rollups[TODAY].actualTokens, 100);
	assert.equal(rollups[YESTERDAY].modelUsage.a.inputTokens + rollups[YESTERDAY].modelUsage.b.inputTokens, 900);
});

test('buildExactDailyRollups: with no dated turns the session\'s turns are spread by token share; a turn-free session stays at zero', () => {
	const dailyUsage = { [YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 0, sessions: 0 } }), [TODAY]: day({ m: { inputTokens: 100, outputTokens: 0, sessions: 0 } }) };
	const totals = { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0 } } };
	const spread = buildExactDailyRollups({ dailyUsage, dailyInteractions: {}, interactions: 10, totals })!;
	assert.equal(spread[YESTERDAY].interactions, 9);
	assert.equal(spread[TODAY].interactions, 1);
	const none = buildExactDailyRollups({ dailyUsage, dailyInteractions: {}, interactions: 0, totals })!;
	assert.equal(none[YESTERDAY].interactions + none[TODAY].interactions, 0);
	const dated = buildExactDailyRollups({ dailyUsage, dailyInteractions: { [TODAY]: 3 }, interactions: 10, totals })!;
	assert.equal(dated[TODAY].interactions, 4, 'the 3 dated turns stay on their day, plus 1 of the 7 undated ones');
	assert.equal(dated[YESTERDAY].interactions, 6, '6 of the 7 undated turns by token share');
});

test('buildExactDailyRollups: a winning total with another input/output mix also keeps the records\' daily totals', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: { [YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 0, sessions: 0 } }), [TODAY]: day({ m: { inputTokens: 0, outputTokens: 100, sessions: 0 } }) },
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, modelUsage: { m: { inputTokens: 100, outputTokens: 900, sessions: 0 } } },
	})!;
	assert.equal(rollups[YESTERDAY].actualTokens, 900, 'same model and total, but input/output swapped: the day share is used');
	assert.equal(rollups[TODAY].actualTokens, 100);
});

test('buildExactDailyRollups: with a different model mix, the models\' cache reads still add up to each day\'s cache count', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: {
			[YESTERDAY]: day({ a: { inputTokens: 900, outputTokens: 0, sessions: 0 } }),
			[TODAY]: day({ b: { inputTokens: 100, outputTokens: 0, sessions: 0, cachedReadTokens: 100 } }),
		},
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, cacheReadTokens: 100, modelUsage: { a: { inputTokens: 450, outputTokens: 0, sessions: 0 }, b: { inputTokens: 550, outputTokens: 0, sessions: 0, cachedReadTokens: 100 } } },
	})!;
	const modelCache = (d: string) => Object.values(rollups[d].modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0);
	assert.equal(modelCache(YESTERDAY), 0, 'not 90 by token share: no cache was recorded yesterday');
	assert.equal(rollups[YESTERDAY].actualTokens, 900, 'the records\' daily totals hold');
	assert.equal(rollups[TODAY].actualTokens, 100);
	for (const d of [YESTERDAY, TODAY]) {
		assert.equal(rollups[d].cachedReadTokens, modelCache(d), 'the day\'s cache count agrees with its models');
		for (const u of Object.values(rollups[d].modelUsage)) {
			assert.ok((u.cachedReadTokens ?? 0) + (u.cacheCreationTokens ?? 0) <= u.inputTokens, `cache within input on ${d}: ${JSON.stringify(u)}`);
		}
	}
	assert.equal(rollups[TODAY].modelUsage.b.cachedReadTokens, 55, 'capped at b\'s 55 input tokens today');
});

test('buildExactDailyRollups: with matching models, cache reads and writes fit within each model\'s daily input and keep their totals', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: {
			[YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 50, sessions: 0, cachedReadTokens: 0, cacheCreationTokens: 40 } }),
			[TODAY]: day({ m: { inputTokens: 100, outputTokens: 50, sessions: 0, cachedReadTokens: 90, cacheCreationTokens: 0 } }),
		},
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1100, actualTokens: 1100, thinkingTokens: 0, cacheReadTokens: 90, modelUsage: { m: { inputTokens: 1000, outputTokens: 100, sessions: 0, cachedReadTokens: 90, cacheCreationTokens: 40 } } },
	})!;
	const m = (d: string) => rollups[d].modelUsage.m;
	assert.deepEqual([m(YESTERDAY).inputTokens, m(YESTERDAY).cachedReadTokens, m(YESTERDAY).cacheCreationTokens], [900, 0, 40]);
	assert.deepEqual([m(TODAY).inputTokens, m(TODAY).cachedReadTokens, m(TODAY).cacheCreationTokens], [100, 90, 0]);
	assert.equal(m(YESTERDAY).outputTokens + m(TODAY).outputTokens, 100);
});

test('allocateTurnsByShare: whole turns that add up to the total', () => {
	assert.deepEqual(allocateTurnsByShare(3, { [YESTERDAY]: 0.9, [TODAY]: 0.1 }), { [YESTERDAY]: 3 }, 'not 3 + 1');
	assert.deepEqual(allocateTurnsByShare(10, { [YESTERDAY]: 0.9, [TODAY]: 0.1 }), { [YESTERDAY]: 9, [TODAY]: 1 });
	assert.deepEqual(allocateTurnsByShare(1, { [YESTERDAY]: 0.5, [TODAY]: 0.5 }), { [YESTERDAY]: 1 }, 'a tie goes to the earlier day');
	assert.deepEqual(allocateTurnsByShare(0, { [TODAY]: 1 }), {});
	assert.deepEqual(allocateTurnsByShare(5, {}), {});
});

test('buildExactDailyRollups: a winning total with another cache mix keeps the records\' daily totals', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: {
			[YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 0, sessions: 0, cachedReadTokens: 0 } }),
			[TODAY]: day({ m: { inputTokens: 100, outputTokens: 0, sessions: 0, cachedReadTokens: 100 } }),
		},
		dailyInteractions: { [YESTERDAY]: 1, [TODAY]: 1 },
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, cacheReadTokens: 900, modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0, cachedReadTokens: 900 } } },
	})!;
	assert.equal(rollups[YESTERDAY].actualTokens, 900, 'not 100 / 900 from placing 900 cached tokens on today');
	assert.equal(rollups[TODAY].actualTokens, 100);
	for (const d of [YESTERDAY, TODAY]) {
		const u = rollups[d].modelUsage.m;
		assert.ok((u.cachedReadTokens ?? 0) <= u.inputTokens, `cache within input on ${d}`);
	}
});

test('buildExactDailyRollups: with only some turns dated, the undated ones are still placed and the total holds', () => {
	const rollups = buildExactDailyRollups({
		dailyUsage: { [YESTERDAY]: day({ m: { inputTokens: 900, outputTokens: 0, sessions: 0 } }), [TODAY]: day({ m: { inputTokens: 100, outputTokens: 0, sessions: 0 } }) },
		dailyInteractions: { [TODAY]: 1 },
		interactions: 3,
		totals: { tokens: 1000, actualTokens: 1000, thinkingTokens: 0, modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0 } } },
	})!;
	assert.equal(rollups[YESTERDAY].interactions + rollups[TODAY].interactions, 3, 'one dated turn plus two undated ones');
	assert.ok(rollups[TODAY].interactions >= 1, 'the dated turn stays on its day');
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
