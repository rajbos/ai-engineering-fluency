import test from 'node:test';
import * as assert from 'node:assert/strict';
import { canSliceSession, lifetimeActiveDays, scaleUsageAnalysisToSlice, sessionDataForSlice, sliceCountsInPeriod, sliceSessionToWindow } from '../sessionWindowSlice';
import { createEmptyTaskClassificationResult } from '../taskClassification';
import type { DailyRollupEntry, SessionFileCache, SessionUsageAnalysis } from '../types';

function day(interactions: number, tokens: number, cost?: number): DailyRollupEntry {
	return {
		tokens, actualTokens: tokens, thinkingTokens: 10 * interactions, cachedReadTokens: tokens / 2, interactions,
		modelUsage: { 'gpt-6-luna': { inputTokens: tokens - 100, outputTokens: 100, cachedReadTokens: tokens / 2, sessions: 1 } },
		...(cost !== undefined ? { copilotExactCostDollars: cost } : {}),
	};
}

function analysis(): SessionUsageAnalysis {
	return {
		toolCalls: { total: 100, byTool: { view: 60, edit: 40 }, latencyByTool: { view: { count: 1, totalMs: 5, buckets: [] } as never } },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 100 },
		contextReferences: {
			file: 10, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0,
			terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
		},
		mcpTools: { total: 20, byServer: { github: 20 }, byTool: { 'github/pr': 20 } },
		taskClassification: createEmptyTaskClassificationResult(),
		modelSwitching: {
			uniqueModels: ['gpt-6-luna'], modelCount: 1, switchCount: 0, autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0,
			selectedModelExtensions: [], unknownProviderModels: [], tiers: { standard: [], premium: ['gpt-6-luna'], unknown: [] }, hasMixedTiers: false,
			standardRequests: 0, premiumRequests: 100, unknownRequests: 0, totalRequests: 100,
			costBuckets: { low: [], medium: [], high: [], unknown: [] }, hasMixedCosts: false, lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0,
		},
		sessionDuration: { totalDurationMs: 24 * 86_400_000, avgDurationMs: 0, avgFirstProgressMs: 0, avgTotalElapsedMs: 0, avgWaitTimeMs: 0, activeDurationMs: 0 },
		conversationPatterns: { multiTurnSessions: 1, singleTurnSessions: 0, avgTurnsPerSession: 100, maxTurnsInSession: 100 },
	};
}

/** A project coordinator used on three days: 80 turns long ago, 10 last month-ish, 10 today. */
function coordinator(): SessionFileCache {
	return {
		tokens: 1000, actualTokens: 1000, interactions: 100, mtime: 0, copilotExactCostDollars: 10,
		modelUsage: { 'gpt-6-luna': { inputTokens: 900, outputTokens: 100, sessions: 1 } },
		usageAnalysis: analysis(), truncationCount: 4, subAgentCalls: 10,
		firstInteraction: '2026-11-24T08:00:00Z', lastInteraction: '2026-12-18T18:00:00Z',
		dailyRollups: {
			'2026-11-24': day(80, 800, 8),
			'2026-12-15': day(10, 100, 1),
			'2026-12-18': day(10, 100, 1),
		},
	};
}

test('sliceSessionToWindow: only the days inside the window, with their share of the turns', () => {
	const today = sliceSessionToWindow(coordinator(), { startKey: '2026-12-18', endKey: '2026-12-18' })!;
	assert.equal(today.interactions, 10);
	assert.equal(today.tokens, 100);
	assert.equal(today.activeDays, 1);
	assert.equal(today.lifetimeActiveDays, 3);
	assert.equal(today.fraction, 0.1);
	assert.equal(today.exactCostDollars, 1);
	assert.equal(today.modelUsage['gpt-6-luna'].inputTokens, 0);
	assert.equal(today.modelUsage['gpt-6-luna'].outputTokens, 100);

	const month = sliceSessionToWindow(coordinator(), { startKey: '2026-12-01' })!;
	assert.equal(month.interactions, 20);
	assert.equal(month.activeDays, 2);
	assert.equal(month.exactCostDollars, 2);

	const lastMonth = sliceSessionToWindow(coordinator(), { startKey: '2026-11-01', endKey: '2026-11-30' })!;
	assert.equal(lastMonth.interactions, 80);
});

test('sliceSessionToWindow: null without activity in the window or without rollups', () => {
	assert.equal(sliceSessionToWindow(coordinator(), { startKey: '2026-12-19' }), null);
	assert.equal(sliceSessionToWindow(coordinator(), { startKey: '2026-12-16', endKey: '2026-12-17' }), null);
	const noRollups = { ...coordinator(), dailyRollups: undefined };
	assert.equal(canSliceSession(noRollups), false);
	assert.equal(sliceSessionToWindow(noRollups, { startKey: '2000-01-01' }), null);
	assert.equal(lifetimeActiveDays(noRollups), 0);
	assert.equal(lifetimeActiveDays(coordinator()), 3);
});

test('sliceSessionToWindow: a slice without exact cost days leaves exact cost unset', () => {
	const data = coordinator();
	data.dailyRollups = { '2026-12-18': day(5, 50) };
	assert.equal(sliceSessionToWindow(data, { startKey: '2026-12-18' })!.exactCostDollars, undefined);
});

test('scaleUsageAnalysisToSlice: scales additive counters, drops duration, shape and latency data', () => {
	const scaled = scaleUsageAnalysisToSlice(analysis(), 0.1);
	assert.equal(scaled.toolCalls.total, 10);
	assert.deepEqual(scaled.toolCalls.byTool, { view: 6, edit: 4 });
	const tenOnce = scaleUsageAnalysisToSlice({ ...analysis(), toolCalls: { total: 10, byTool: Object.fromEntries([...'abcdefghij'].map(k => [k, 1])) } }, 0.1);
	assert.equal(Object.values(tenOnce.toolCalls.byTool).reduce((a, b) => a + b, 0), tenOnce.toolCalls.total, 'parts add up to the scaled total');
	assert.equal(scaled.toolCalls.latencyByTool, undefined);
	assert.equal(scaled.mcpTools.total, 2);
	assert.deepEqual(scaled.mcpTools.byServer, { github: 2 });
	assert.equal(scaled.modeUsage.cli, 10);
	assert.equal(scaled.contextReferences.file, 1);
	assert.equal(scaled.modelSwitching.totalRequests, 10);
	assert.deepEqual(scaled.modelSwitching.uniqueModels, ['gpt-6-luna'], 'model lists are kept');
	assert.equal(scaled.sessionDuration, undefined, 'a weeks-long wall time must not reach period duration averages');
	assert.equal(scaled.conversationPatterns, undefined);
});

test('sessionDataForSlice: replaces the whole-session totals with the slice', () => {
	const data = coordinator();
	const slice = sliceSessionToWindow(data, { startKey: '2026-12-18' })!;
	const sliced = sessionDataForSlice({ ...data, maxRequestInputTokens: 250_000 }, slice);
	assert.equal(sliced.interactions, 10);
	assert.equal(sliced.tokens, 100);
	assert.equal(sliced.copilotExactCostDollars, 1);
	assert.equal(sliced.usageAnalysis?.toolCalls.total, 10);
	assert.equal(sliced.subAgentCalls, 1);
	assert.equal(sliced.truncationCount, 0);
	assert.equal(sliced.firstInteraction, data.firstInteraction, 'identity fields are kept');
	assert.equal(sliced.maxRequestInputTokens, undefined, 'the lifetime request peak is not the period\'s');
	assert.equal(data.interactions, 100, 'the original is not mutated');
});

test('scaleUsageAnalysisToSlice: counts that round to zero are left out, so a slice does not claim tools it never used', () => {
	const base = analysis();
	base.toolCalls.byTool = { view: 60, rare: 2 };
	base.mcpTools.byServer = { github: 20, tiny: 1 };
	const scaled = scaleUsageAnalysisToSlice(base, 0.1);
	assert.deepEqual(scaled.toolCalls.byTool, { view: 6 });
	assert.deepEqual(scaled.mcpTools.byServer, { github: 2 });
});

test('scaleUsageAnalysisToSlice: autonomy, custom agents and effort are scaled; latency, cache-breakage and Fusion reports are dropped', () => {
	const base = analysis();
	base.autonomyUsage = { autonomous: 80, supervised: 20, plan: 0, other: 0 };
	base.agentUsage = { byAgent: { reviewer: { sessions: 1, requests: 50, source: 'github' }, rare: { sessions: 1, requests: 2, source: 'user' } } };
	base.thinkingEffort = { byEffort: { medium: 100 }, switchCount: 10, defaultEffort: 'medium' };
	base.modelEfficiency = { 'gpt-6-luna': { turns: 100, turnLatency: { count: 100, sumMs: 5000, buckets: [100] } } as never };
	base.cacheBreakage = { events: [] } as never;
	base.hydraFusion = { turns: 100 } as never;
	const scaled = scaleUsageAnalysisToSlice(base, 0.1);
	assert.deepEqual(scaled.autonomyUsage, { autonomous: 8, supervised: 2, plan: 0, other: 0 });
	assert.deepEqual(scaled.agentUsage, { byAgent: { reviewer: { sessions: 1, requests: 5, source: 'github' } } });
	assert.deepEqual(scaled.thinkingEffort, { byEffort: { medium: 10 }, switchCount: 1, defaultEffort: 'medium' });
	const counters = scaled.modelEfficiency!['gpt-6-luna'] as unknown as Record<string, unknown>;
	assert.equal(counters.turns, 10);
	assert.equal(counters.turnLatency, undefined, 'a slice cannot keep the whole session\'s latency buckets');
	assert.equal(scaled.cacheBreakage, undefined);
	assert.equal(scaled.hydraFusion, undefined);
});

test('scaleUsageAnalysisToSlice: a scaled failure stays on a tool with scaled completions', () => {
	const base = analysis();
	base.toolCalls = { total: 2, byTool: { a: 1, b: 1 }, completedByTool: { a: 1, b: 1 }, failuresByTool: { b: 1 } };
	base.mcpTools = { total: 2, byServer: { x: 1, y: 1 }, byTool: {}, completedByServer: { x: 1, y: 1 }, failuresByServer: { y: 1 } };
	const scaled = scaleUsageAnalysisToSlice(base, 0.5);
	assert.deepEqual(scaled.toolCalls.completedByTool, { b: 1 }, 'the tie goes to the tool that also failed');
	assert.deepEqual(scaled.toolCalls.failuresByTool, { b: 1 });
	assert.deepEqual(scaled.mcpTools.completedByServer, { y: 1 });
	assert.deepEqual(scaled.mcpTools.failuresByServer, { y: 1 });
	const capped = scaleUsageAnalysisToSlice({ ...base, toolCalls: { total: 4, byTool: {}, completedByTool: { a: 3, b: 1 }, failuresByTool: { b: 1, c: 2 } } }, 0.5);
	for (const [tool, failed] of Object.entries(capped.toolCalls.failuresByTool ?? {})) {
		assert.ok(failed <= (capped.toolCalls.completedByTool?.[tool] ?? 0), `${tool}: failures never exceed completions`);
	}
});

test('a compaction-only day is no active day, but its window keeps a slice for context pressure', () => {
	const compactionOnly: DailyRollupEntry = { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: 2 };
	const data = { dailyRollups: { '2026-06-01': { ...day(4, 400), compactions: 1 }, '2026-06-02': compactionOnly } };

	assert.equal(lifetimeActiveDays(data), 1);
	const whole = sliceSessionToWindow(data, { startKey: '2026-06-01' })!;
	assert.equal(whole.activeDays, 1, 'one usage day plus a compaction-only day is one active day');
	assert.equal(whole.lifetimeActiveDays, 1);
	assert.equal(whole.compactions, 3);

	const onlyCompaction = sliceSessionToWindow(data, { startKey: '2026-06-02' });
	assert.ok(onlyCompaction, 'the window still yields a slice for its compactions');
	assert.equal(onlyCompaction.activeDays, 0);
	assert.equal(onlyCompaction.interactions, 0);
	assert.equal(onlyCompaction.tokens, 0);
	assert.equal(onlyCompaction.fraction, 0);
	assert.equal(onlyCompaction.compactions, 2);

	assert.equal(sliceSessionToWindow(data, { startKey: '2026-06-03' }), null, 'no rollup day in the window');
});

test('sliceSessionToWindow: one token basis for every window, so nested windows grow and disjoint ones add up', () => {
	const day = (interactions: number, tokens: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, cachedReadTokens: 0, interactions, modelUsage: {} });
	// One turn last month, one turn earlier this month, and a day of agent work today with no typed turn.
	const session = { dailyRollups: { '2026-11-20': day(1, 100), '2026-12-02': day(1, 100), '2026-12-19': day(0, 800) } };
	const today = sliceSessionToWindow(session, { startKey: '2026-12-19', endKey: '2026-12-19' })!;
	const month = sliceSessionToWindow(session, { startKey: '2026-12-01' })!;
	const lastMonth = sliceSessionToWindow(session, { startKey: '2026-11-01', endKey: '2026-11-30' })!;
	assert.equal(today.fraction, 0.8);
	assert.equal(month.fraction, 0.9, 'the month contains today, so it never weighs less');
	assert.ok(Math.abs(month.fraction + lastMonth.fraction - 1) < 1e-12, 'disjoint windows add up to the session');
});

test('sliceCountsInPeriod: a turn-only or token-only day of a session that has both is kept', () => {
	const lifetime = { tokens: 1000, actualTokens: 1000, interactions: 2 };
	const file = '/h/.claude/projects/p/a.jsonl';
	assert.deepEqual(sliceCountsInPeriod({ tokens: 0, actualTokens: 0, interactions: 1 }, lifetime, file), { contributes: true, counts: true }, 'a prompt whose reply landed after midnight');
	assert.deepEqual(sliceCountsInPeriod({ tokens: 800, actualTokens: 800, interactions: 0 }, lifetime, file), { contributes: true, counts: true }, 'agent work with no typed turn');
	assert.deepEqual(sliceCountsInPeriod({ tokens: 0, actualTokens: 0, interactions: 0 }, lifetime, file), { contributes: false, counts: false });
	assert.deepEqual(sliceCountsInPeriod({ tokens: 0, actualTokens: 0, interactions: 0, copilotExactCostDollars: 0.09 }, lifetime, file), { contributes: true, counts: false },
		'a billing-only day adds its charge, not a session');
	assert.deepEqual(sliceCountsInPeriod({ tokens: 0, actualTokens: 0, interactions: 0, copilotExactCostDollars: 0.09 }, { tokens: 0, actualTokens: 0, interactions: 0 }, file), { contributes: false, counts: false },
		'not when the session itself contributes nothing');
});

test('sliceSessionToWindow: a window weighs its days the same way alone or inside a longer window', () => {
	const day = (tokens: number, actualTokens: number) => ({ tokens, actualTokens, thinkingTokens: 0, cachedReadTokens: 0, interactions: 1, modelUsage: {} });
	// 100 estimated-only tokens on one day, 1 actual token on the next.
	const session = { dailyRollups: { '2026-12-18': day(100, 0), '2026-12-19': day(5, 1) } };
	const first = sliceSessionToWindow(session, { startKey: '2026-12-18', endKey: '2026-12-18' })!;
	const both = sliceSessionToWindow(session, { startKey: '2026-12-18' })!;
	assert.equal(first.fraction, 100 / 101);
	assert.equal(both.fraction, 1, 'the whole session, never less than one of its days');
});

test('sessionDataForSlice: mode counts follow the slice\'s turns, work counters its tokens', () => {
	const day = (interactions: number, tokens: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, cachedReadTokens: 0, interactions, modelUsage: {} });
	// One turn on each day, 99% of the tokens on the first.
	const session = { interactions: 2, tokens: 100, actualTokens: 100, modelUsage: {}, dailyRollups: { '2026-12-18': day(1, 99), '2026-12-19': day(1, 1) }, usageAnalysis: analysis() } as unknown as SessionFileCache;
	const slice = sliceSessionToWindow(session, { startKey: '2026-12-19', endKey: '2026-12-19' })!;
	const sliced = sessionDataForSlice(session, slice);
	assert.equal(sliced.usageAnalysis!.modeUsage.cli, 50, 'one of two turns');
	assert.equal(sliced.usageAnalysis!.toolCalls.total, Math.round(analysis().toolCalls.total * 0.01), 'tool calls by token share');
});

test('sessionDataForSlice: autonomy follows the slice\'s turns; per-model counters keep only the slice\'s models', () => {
	const usage = (model: string, tokens: number) => ({ [model]: { inputTokens: tokens - 10, outputTokens: 10, sessions: 1 } });
	const day = (interactions: number, tokens: number, model: string) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, cachedReadTokens: 0, interactions, modelUsage: usage(model, tokens) });
	const base = analysis();
	base.autonomyUsage = { autonomous: 2, supervised: 0, plan: 0, other: 0 };
	base.modelEfficiency = { 'opus-x': { turns: 1 } as never, 'sonnet-x': { turns: 1 } as never };
	// Opus yesterday, Sonnet today; one autonomous turn each, 99% of the tokens yesterday.
	const session = {
		interactions: 2, tokens: 1000, actualTokens: 1000, usageAnalysis: base,
		modelUsage: { ...usage('opus-x', 990), ...usage('sonnet-x', 10) },
		dailyRollups: { '2026-12-18': day(1, 990, 'opus-x'), '2026-12-19': day(1, 10, 'sonnet-x') },
	} as unknown as SessionFileCache;
	const sliced = sessionDataForSlice(session, sliceSessionToWindow(session, { startKey: '2026-12-19', endKey: '2026-12-19' })!);
	assert.equal(sliced.usageAnalysis!.autonomyUsage!.autonomous, 1, 'one of two turns, not the 1% token share');
	assert.deepEqual(Object.keys(sliced.usageAnalysis!.modelEfficiency!), ['sonnet-x'], 'no Opus calls on a day Opus never ran');
	assert.equal((sliced.usageAnalysis!.modelEfficiency!['sonnet-x'] as unknown as { turns: number }).turns, 1, 'all of Sonnet\'s tokens are in the slice');
});

test('sessionDataForSlice: turn buckets keep the slice\'s turn total and their zero fields', () => {
	const day = (tokens: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, cachedReadTokens: 0, interactions: 1, modelUsage: {} });
	const base = analysis();
	base.autonomyUsage = { autonomous: 1, supervised: 1, plan: 0, other: 0 };
	base.modeUsage = { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0, claudeDesktop: 2 };
	const session = { interactions: 2, tokens: 20, actualTokens: 20, modelUsage: {}, usageAnalysis: base, dailyRollups: { '2026-12-18': day(10), '2026-12-19': day(10) } } as unknown as SessionFileCache;
	const sliced = sessionDataForSlice(session, sliceSessionToWindow(session, { startKey: '2026-12-19', endKey: '2026-12-19' })!).usageAnalysis!;
	const autonomy = sliced.autonomyUsage!;
	assert.equal(autonomy.autonomous + autonomy.supervised + autonomy.plan + autonomy.other, 1, 'one turn, not two rounded halves');
	assert.deepEqual(Object.keys(autonomy).sort(), ['autonomous', 'other', 'plan', 'supervised']);
	assert.equal(sliced.modeUsage.cli, 0);
	assert.equal(sliced.modeUsage.claudeDesktop, 1, 'desktop turns are their own bucket, not capped by cli');
	assert.equal(sliced.modeUsage.ask, 0);
	const whole = sessionDataForSlice(session, sliceSessionToWindow(session, { startKey: '2026-12-01', endKey: '2026-12-31' })!).usageAnalysis!;
	assert.equal(whole.modeUsage.claudeDesktop, 2, 'the full session keeps every desktop turn');
});

test('sessionDataForSlice: a routed session keeps the router\'s counters, sized by its serving models\' tokens', () => {
	const usage = (model: string, tokens: number) => ({ [model]: { inputTokens: tokens - 10, outputTokens: 10, sessions: 1 } });
	const day = (tokens: number, model: string) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, cachedReadTokens: 0, interactions: 1, modelUsage: usage(model, tokens) });
	const base = analysis();
	base.modelEfficiency = { auto: { turns: 4 } as never };
	const session = {
		interactions: 2, tokens: 400, actualTokens: 400, usageAnalysis: base,
		modelUsage: { ...usage('gpt-6-luna', 300), ...usage('claude-x', 100) },
		dailyRollups: { '2026-12-18': day(300, 'gpt-6-luna'), '2026-12-19': day(100, 'claude-x') },
	} as unknown as SessionFileCache;
	const whole = sessionDataForSlice(session, sliceSessionToWindow(session, { startKey: '2026-12-01', endKey: '2026-12-31' })!).usageAnalysis!;
	assert.equal((whole.modelEfficiency!.auto as unknown as { turns: number }).turns, 4, 'the full session keeps every router turn');
	const today = sessionDataForSlice(session, sliceSessionToWindow(session, { startKey: '2026-12-19', endKey: '2026-12-19' })!).usageAnalysis!;
	assert.equal((today.modelEfficiency!.auto as unknown as { turns: number }).turns, 1, 'a quarter of the routed tokens');
});
