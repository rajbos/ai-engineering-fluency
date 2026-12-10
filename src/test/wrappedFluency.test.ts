import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildWrappedData, type WrappedSessionInput } from '../wrappedBuilder';
import { FLUENCY_MIN_SESSIONS, addWrappedFluency, buildWrappedFluency, quarterEndDays } from '../wrappedFluency';
import { WRAPPED_FLUENCY_CATEGORIES } from '../wrappedData';
import type { SessionFileCache, SessionUsageAnalysis } from '../types';

const NOW = new Date(2026, 11, 9, 12, 0, 0);

function analysis(overrides: Partial<SessionUsageAnalysis> = {}): SessionUsageAnalysis {
	return {
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0,
			terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
		},
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		...overrides,
	} as SessionUsageAnalysis;
}

/** One analysed session active on `day`. */
function sessionOn(day: string, usageAnalysis: SessionUsageAnalysis | undefined, file: string): WrappedSessionInput {
	const modelUsage = { 'model-a': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const session: SessionFileCache = {
		tokens: 1000, interactions: 4, modelUsage, mtime: NOW.getTime(), usageAnalysis,
		dailyRollups: { [day]: { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 4, modelUsage } },
	};
	return { editor: 'VS Code', session, sessionFile: file };
}

/** `count` sessions spread over the days up to `lastDay`, all with the same analysis. */
function sessionsEnding(lastDay: string, count: number, usageAnalysis: SessionUsageAnalysis | undefined, tag: string): WrappedSessionInput[] {
	const end = Date.parse(`${lastDay}T00:00:00.000Z`);
	return Array.from({ length: count }, (_, index) => sessionOn(new Date(end - (index % 20) * 86_400_000).toISOString().slice(0, 10), usageAnalysis, `/logs/${tag}-${index}.jsonl`));
}

const askOnly = (): SessionUsageAnalysis => analysis({ modeUsage: { ask: 4, agent: 0, plan: 0, customAgent: 0, cli: 0 } });
const agentHeavy = (): SessionUsageAnalysis => analysis({
	modeUsage: { ask: 0, agent: 20, plan: 2, customAgent: 0, cli: 0 },
	toolCalls: { total: 60, byTool: { read_file: 20, replace_string_in_file: 15, run_in_terminal: 10, grep_search: 5, file_search: 5, runTests: 5 } },
	mcpTools: { total: 6, byServer: { github: 4, playwright: 2 }, byTool: { 'mcp_github_search': 4, 'mcp_playwright_click': 2 } },
});

test('quarterEndDays: every started quarter ends on its last day, the running one today', () => {
	assert.deepEqual(quarterEndDays(2026, '2026-12-09'), [
		{ quarter: 1, endDay: '2026-03-31' }, { quarter: 2, endDay: '2026-06-30' }, { quarter: 3, endDay: '2026-09-30' }, { quarter: 4, endDay: '2026-12-09' },
	]);
	assert.deepEqual(quarterEndDays(2026, '2026-04-01'), [{ quarter: 1, endDay: '2026-03-31' }, { quarter: 2, endDay: '2026-04-01' }]);
	assert.deepEqual(quarterEndDays(2026, '2026-02-10'), [{ quarter: 1, endDay: '2026-02-10' }]);
	assert.deepEqual(quarterEndDays(2026, '2026-12-31').at(-1), { quarter: 4, endDay: '2026-12-31' });
	assert.deepEqual(quarterEndDays(2028, '2028-03-01'), [{ quarter: 1, endDay: '2028-03-01' }]);
});

test('buildWrappedFluency: undefined when no quarter has enough analysed sessions', async () => {
	assert.equal(await buildWrappedFluency([], NOW), undefined);
	const tooFew = sessionsEnding('2026-12-08', FLUENCY_MIN_SESSIONS - 1, askOnly(), 'few');
	assert.equal(await buildWrappedFluency(tooFew, NOW), undefined);
});

test('buildWrappedFluency: sessions without a usage analysis do not count towards a quarter', async () => {
	const unanalysed = sessionsEnding('2026-12-08', 30, undefined, 'bare');
	assert.equal(await buildWrappedFluency(unanalysed, NOW), undefined);
});

test('buildWrappedFluency: scores only the quarters with enough sessions, oldest first', async () => {
	const inputs = [...sessionsEnding('2026-03-30', 8, askOnly(), 'q1'), ...sessionsEnding('2026-12-08', 8, askOnly(), 'q4')];
	const fluency = await buildWrappedFluency(inputs, NOW);
	assert.ok(fluency);
	assert.deepEqual(fluency.quarters.map(quarter => quarter.quarter), [1, 4]);
	assert.deepEqual(fluency.quarters.map(quarter => quarter.endDay), ['2026-03-31', '2026-12-09']);
	assert.deepEqual(fluency.quarters.map(quarter => quarter.sessions), [8, 8]);
	for (const quarter of fluency.quarters) {
		assert.equal(quarter.stages.length, WRAPPED_FLUENCY_CATEGORIES.length);
		for (const stage of [quarter.overall, ...quarter.stages]) { assert.ok(Number.isInteger(stage) && stage >= 1 && stage <= 4, `stage ${stage}`); }
	}
});

test('buildWrappedFluency: a quarter is scored on its last 30 days only', async () => {
	// Busy in January, silent for the 30 days up to March 31: Q1 has nothing to score.
	const january = sessionsEnding('2026-01-25', 20, agentHeavy(), 'jan');
	assert.equal(await buildWrappedFluency(january, NOW), undefined);
	// The first day of the window counts, the day before it does not.
	const edge = [...Array.from({ length: 5 }, (_, i) => sessionOn('2026-03-02', askOnly(), `/logs/in-${i}.jsonl`)), ...Array.from({ length: 5 }, (_, i) => sessionOn('2026-03-01', askOnly(), `/logs/out-${i}.jsonl`))];
	const fluency = await buildWrappedFluency(edge, NOW);
	assert.deepEqual(fluency?.quarters.map(quarter => [quarter.quarter, quarter.sessions]), [[1, 5]]);
});

test('buildWrappedFluency: identical quarters score identically and report no growth', async () => {
	const inputs = [...sessionsEnding('2026-06-29', 10, askOnly(), 'q2'), ...sessionsEnding('2026-09-29', 10, askOnly(), 'q3')];
	const fluency = await buildWrappedFluency(inputs, NOW);
	assert.ok(fluency);
	assert.deepEqual(fluency.quarters[0].stages, fluency.quarters[1].stages);
	assert.equal(fluency.growth, null);
});

test('buildWrappedFluency: growth names the category that gained the most stages', async () => {
	const inputs = [...sessionsEnding('2026-03-30', 12, askOnly(), 'q1'), ...sessionsEnding('2026-12-08', 12, agentHeavy(), 'q4')];
	const fluency = await buildWrappedFluency(inputs, NOW);
	assert.ok(fluency?.growth, 'moving from ask-only to agent work with tools must show up as growth');
	const first = fluency.quarters[0].stages;
	const last = fluency.quarters.at(-1)!.stages;
	const gains = last.map((stage, index) => stage - first[index]);
	const best = Math.max(...gains);
	assert.ok(best > 0);
	assert.equal(fluency.growth.category, WRAPPED_FLUENCY_CATEGORIES[gains.indexOf(best)], 'the first category with the largest gain');
	assert.equal(fluency.growth.to - fluency.growth.from, best);
	assert.ok(last[WRAPPED_FLUENCY_CATEGORIES.indexOf('agentic')] > first[WRAPPED_FLUENCY_CATEGORIES.indexOf('agentic')], 'agent mode raises the Agentic stage');
});

test('buildWrappedFluency: a single scored quarter has no growth', async () => {
	const fluency = await buildWrappedFluency(sessionsEnding('2026-12-08', 10, agentHeavy(), 'q4'), NOW);
	assert.equal(fluency?.quarters.length, 1);
	assert.equal(fluency?.growth, null);
});

test('buildWrappedFluency: in January the year that just ended is scored, through December 31', async () => {
	const january = new Date(2027, 0, 5, 9, 0, 0);
	const fluency = await buildWrappedFluency(sessionsEnding('2026-12-30', 10, askOnly(), 'dec'), january);
	assert.deepEqual(fluency?.quarters.map(quarter => [quarter.quarter, quarter.endDay]), [[4, '2026-12-31']]);
});

test('addWrappedFluency: puts the timeline on the year period only', async () => {
	const inputs = sessionsEnding('2026-12-08', 10, askOnly(), 'q4');
	const data = buildWrappedData(inputs, { now: NOW, modelPricing: {}, toolNameMap: {} });
	const result = await addWrappedFluency(data, inputs, NOW);
	assert.equal(result, data);
	assert.equal(data.periods.year.fluency?.quarters.length, 1);
	assert.equal(data.periods.last90.fluency, undefined);
	assert.equal(data.periods.last30.fluency, undefined);
	const empty = await addWrappedFluency(buildWrappedData([], { now: NOW, modelPricing: {}, toolNameMap: {} }), [], NOW);
	assert.equal('fluency' in empty.periods.year, false);
});
