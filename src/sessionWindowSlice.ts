/**
 * The part of one long-running session that falls inside a period.
 *
 * Usage Analysis and the Recent Sessions list bucket a session by its last-activity day and
 * then count the whole session into that bucket. That is right for an ordinary session, which
 * lives a few hours, but a GitHub Copilot app Project coordinator lives for weeks: talking to
 * it once today would put weeks of turns, tokens and cost under "Today".
 *
 * Hosts call these helpers **only for project sessions** (`copilotProjects.ts`, `claudeCodeProjects.ts`).
 * Tokens, turns and exact cost come from the session's per-day `dailyRollups`; counters that are
 * not kept per day (tool calls, MCP calls, modes, ...) are scaled by the period's share of the
 * session's tokens (see sliceFraction), one basis for every window. Duration-like and
 * per-session shape metrics (wall time, turns per session, latency samples) are dropped from the
 * slice: a slice is not a session, and its lifetime values would distort period averages.
 */
import { sessionContributesToTotals, sessionCountsAsSession } from './sessionCounting';
import { addModelUsage, isEventOnlyRollup } from './statsHelpers';
import { attributeRoutedModelUsage } from './modelEfficiency';
import type { DailyRollupEntry, ModelUsage, SessionFileCache, SessionUsageAnalysis } from './types';

/** An inclusive range of day keys (YYYY-MM-DD); `endKey` undefined means "up to now". */
export interface DayKeyWindow {
	startKey: string;
	endKey?: string;
}

/** A session restricted to a {@link DayKeyWindow}. */
export interface SessionWindowSlice {
	interactions: number;
	tokens: number;
	actualTokens: number;
	thinkingTokens: number;
	cachedReadTokens: number;
	modelUsage: ModelUsage;
	/** Sum of the in-window days' exact Copilot cost, when the session has one. */
	exactCostDollars?: number;
	/** Sum of the in-window days' dated compactions, when the rollups carry them. */
	compactions?: number;
	/** Share of the session inside the window (0..1), by tokens (see sliceFraction). */
	fraction: number;
	/**
	 * Days with activity inside the window, and over the whole session. A day with only a dated
	 * compaction (no tokens, no turns) is not an active day; `activeDays` 0 marks a slice that holds
	 * only such days, which counts toward context pressure but is no session row.
	 */
	activeDays: number;
	lifetimeActiveDays: number;
}

function inWindow(dayKey: string, window: DayKeyWindow): boolean {
	return dayKey >= window.startKey && (window.endKey === undefined || dayKey <= window.endKey);
}

/** Whether the session keeps the per-day rollups a slice needs. */
export function canSliceSession(sessionData: Pick<SessionFileCache, 'dailyRollups'>): boolean {
	return !!sessionData.dailyRollups && Object.keys(sessionData.dailyRollups).length > 0;
}

/**
 * The session's activity inside `window`, or null when it has no per-day rollups or no
 * rollup day in the window. A window holding only compaction-only days gives a slice with
 * `activeDays` 0 and its compactions. Day keys are compared as the rollups store them.
 */
export function sliceSessionToWindow(
	sessionData: Pick<SessionFileCache, 'dailyRollups'>,
	window: DayKeyWindow,
): SessionWindowSlice | null {
	if (!canSliceSession(sessionData)) { return null; }
	const days = Object.entries(sessionData.dailyRollups!) as [string, DailyRollupEntry][];
	const totalInteractions = days.reduce((sum, [, d]) => sum + (d.interactions || 0), 0);
	const slice: SessionWindowSlice = {
		interactions: 0, tokens: 0, actualTokens: 0, thinkingTokens: 0, cachedReadTokens: 0,
		modelUsage: {}, fraction: 0, activeDays: 0, lifetimeActiveDays: countActiveDays(days),
	};
	let daysInWindow = 0;
	let exactCost = 0;
	let hasExactCost = false;
	for (const [dayKey, day] of days) {
		if (!inWindow(dayKey, window)) { continue; }
		daysInWindow++;
		if (!isEventOnlyRollup(day)) { slice.activeDays++; }
		slice.interactions += day.interactions || 0;
		slice.tokens += day.tokens || 0;
		slice.actualTokens += day.actualTokens || 0;
		slice.thinkingTokens += day.thinkingTokens || 0;
		slice.cachedReadTokens += day.cachedReadTokens || 0;
		addModelUsage(slice.modelUsage, day.modelUsage || {});
		if (typeof day.copilotExactCostDollars === 'number') {
			exactCost += day.copilotExactCostDollars;
			hasExactCost = true;
		}
	}
	if (daysInWindow === 0) { return null; }
	slice.fraction = sliceFraction(slice, days.filter(([dayKey]) => inWindow(dayKey, window)), days, totalInteractions);
	if (hasExactCost) { slice.exactCostDollars = exactCost; }
	const compactions = datedCompactionsInWindow(days, window);
	if (compactions !== undefined) { slice.compactions = compactions; }
	return slice;
}

/**
 * The slice's share of the session, for scaling counters kept only per session (tool calls, modes,
 * compactions). One basis for the whole session, whatever the window, so nested windows grow with
 * the window and disjoint windows add up to at most the session: its share of tokens (the work the
 * agent did, which also covers days with no typed turn), else of turns, else of active days.
 */
function sliceFraction(slice: SessionWindowSlice, windowDays: [string, DailyRollupEntry][], days: [string, DailyRollupEntry][], totalInteractions: number): number {
	// Each day's effective tokens (actual, else estimated), summed the same way for the window and the
	// session, so a day with only estimates cannot weigh differently alone than inside a longer window.
	const dayTokens = (d: Pick<DailyRollupEntry, 'actualTokens' | 'tokens'>) => (d.actualTokens || 0) > 0 ? d.actualTokens : d.tokens || 0;
	const sum = (list: [string, DailyRollupEntry][]) => list.reduce((total, [, d]) => total + dayTokens(d), 0);
	const totalTokens = sum(days);
	if (totalTokens > 0) { return sum(windowDays) / totalTokens; }
	if (totalInteractions > 0) { return slice.interactions / totalInteractions; }
	return slice.lifetimeActiveDays > 0 ? slice.activeDays / slice.lifetimeActiveDays : 0;
}

const effectiveTokens = (d: Pick<SessionFileCache, 'tokens' | 'actualTokens'>): number => ((d.actualTokens ?? 0) > 0 ? d.actualTokens! : d.tokens);

/**
 * Whether a period's slice of a project session adds to the period's totals, and counts as a session
 * there. A slice is judged by the whole session it belongs to: a day with tokens but no typed turn
 * (an agent still working, a coordinator woken by its side sessions), or with a typed turn whose
 * reply landed after midnight, is part of a session that has both, so neither is dropped. A slice
 * with only an exact charge (billing on a day whose calls carried no tokens) contributes that charge
 * when the session contributes, without counting as a session there.
 */
export function sliceCountsInPeriod(
	sliced: Pick<SessionFileCache, 'tokens' | 'actualTokens' | 'interactions' | 'copilotExactCostDollars'>,
	lifetime: Pick<SessionFileCache, 'tokens' | 'actualTokens' | 'interactions'>,
	file: string,
): { contributes: boolean; counts: boolean } {
	const sliceTokens = effectiveTokens(sliced);
	if (sliceTokens <= 0 && sliced.interactions <= 0) {
		const billedOnly = (sliced.copilotExactCostDollars ?? 0) > 0
			&& sessionContributesToTotals({ tokens: effectiveTokens(lifetime), interactions: lifetime.interactions, file });
		return { contributes: billedOnly, counts: false };
	}
	const tokens = sliceTokens > 0 ? sliceTokens : effectiveTokens(lifetime);
	const interactions = sliced.interactions > 0 ? sliced.interactions : (lifetime.interactions > 0 ? 1 : 0);
	return {
		contributes: sessionContributesToTotals({ tokens, interactions, file }),
		counts: sessionCountsAsSession({ tokens, interactions, file }),
	};
}

/** Compactions dated inside `window`, or undefined when the rollups date none (no day has the field). */
function datedCompactionsInWindow(days: readonly [string, DailyRollupEntry][], window: DayKeyWindow): number | undefined {
	if (!days.some(([, d]) => typeof d.compactions === 'number')) { return undefined; }
	return days.reduce((sum, [dayKey, d]) => sum + (inWindow(dayKey, window) ? d.compactions || 0 : 0), 0);
}

/** Rollup days with tokens or turns: a compaction-only day is not an active day. */
function countActiveDays(days: readonly [string, DailyRollupEntry][]): number {
	return days.filter(([, day]) => !isEventOnlyRollup(day)).length;
}

/** Days with activity over the session's whole life (0 when it keeps no rollups). */
export function lifetimeActiveDays(sessionData: Pick<SessionFileCache, 'dailyRollups'>): number {
	return sessionData.dailyRollups ? countActiveDays(Object.entries(sessionData.dailyRollups)) : 0;
}

const scale = (value: number, fraction: number): number => Math.round(value * fraction);

/**
 * A count map scaled by `fraction`. Keys whose count rounds to zero are left out: consumers count
 * distinct keys (tool and MCP diversity), so a zero entry would claim use the slice never had.
 */
function scaleCounts<T extends { [key: string]: number }>(counts: T | undefined, fraction: number, prefer?: { [key: string]: number }): T | undefined {
	if (!counts) { return undefined; }
	const entries = Object.entries(counts).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]));
	// Largest-remainder rounding: the parts add up to the scaled total, as the period's own total does
	// (ten tools used once in a 10% slice give one call to one tool, not a total of 1 over zero tools).
	const target = scale(entries.reduce((sum, [, v]) => sum + v, 0), fraction);
	const exact = entries.map(([key, v]) => ({ key, exact: v * fraction, n: Math.floor(v * fraction) }));
	let remaining = target - exact.reduce((sum, e) => sum + e.n, 0);
	// Equal remainders go first to keys `prefer` names (completions of tools that also failed).
	const preferred = (key: string) => (prefer && Object.hasOwn(prefer, key) ? prefer[key] : 0);
	for (const e of [...exact].sort((a, b) => (b.exact - b.n) - (a.exact - a.n) || preferred(b.key) - preferred(a.key) || a.key.localeCompare(b.key))) {
		if (remaining <= 0) { break; }
		e.n++;
		remaining--;
	}
	const scaled: { [key: string]: number } = {};
	for (const e of exact) { if (e.n > 0) { scaled[e.key] = e.n; } }
	return scaled as T;
}

/**
 * Completed and failed counts per tool (or MCP server) scaled together: completions are rounded
 * first, preferring tools that also failed, and each tool's failures are then capped at its
 * completions, so a failure is never left on a tool the slice shows no completed calls for.
 */
function scaleOutcomes(
	completed: { [key: string]: number } | undefined, failures: { [key: string]: number } | undefined, fraction: number,
): { completed?: { [key: string]: number }; failures?: { [key: string]: number } } {
	const scaledCompleted = scaleCounts(completed, fraction, failures);
	const scaledFailures = scaleCounts(failures, fraction);
	if (!scaledFailures || !scaledCompleted) { return { completed: scaledCompleted, failures: scaledFailures }; }
	const capped: { [key: string]: number } = {};
	for (const [key, n] of Object.entries(scaledFailures)) {
		const max = Object.hasOwn(scaledCompleted, key) ? scaledCompleted[key] : 0;
		if (Math.min(n, max) > 0) { capped[key] = Math.min(n, max); }
	}
	return { completed: scaledCompleted, failures: capped };
}

/** Per-model efficiency counters scaled, with the per-turn latency histogram dropped like the tool latencies. */
function scaleModelEfficiency(efficiency: NonNullable<SessionUsageAnalysis['modelEfficiency']>, fraction: number): NonNullable<SessionUsageAnalysis['modelEfficiency']> {
	const scaled: NonNullable<SessionUsageAnalysis['modelEfficiency']> = {};
	for (const [model, counters] of Object.entries(efficiency)) {
		const { turnLatency: _latency, ...rest } = counters;
		scaled[model] = scaleNumericTree(rest, fraction);
	}
	return scaled;
}

/** Custom-agent requests scaled; each agent's source is kept, and an agent the slice never used is left out. */
function scaleAgentUsage(usage: NonNullable<SessionUsageAnalysis['agentUsage']>, fraction: number): NonNullable<SessionUsageAnalysis['agentUsage']> {
	const byAgent: NonNullable<SessionUsageAnalysis['agentUsage']>['byAgent'] = {};
	for (const [name, entry] of Object.entries(usage.byAgent)) {
		const requests = scale(entry.requests, fraction);
		if (requests > 0) { byAgent[name] = { ...entry, requests }; }
	}
	return { byAgent };
}

/** Every numeric leaf scaled by `fraction`; arrays and strings are kept as they are. */
function scaleNumericTree<T>(value: T, fraction: number): T {
	if (typeof value === 'number') { return scale(value, fraction) as T; }
	if (!value || typeof value !== 'object' || Array.isArray(value)) { return value; }
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		out[key] = scaleNumericTree(child, fraction);
	}
	return out as T;
}

/**
 * The session's usage analysis scaled to a slice holding `fraction` of its turns.
 * Additive counters are scaled; duration, conversation-shape and latency data are dropped.
 */
export function scaleUsageAnalysisToSlice(analysis: SessionUsageAnalysis, fraction: number): SessionUsageAnalysis {
	const { toolCalls, mcpTools } = analysis;
	const toolOutcomes = scaleOutcomes(toolCalls.completedByTool, toolCalls.failuresByTool, fraction);
	const serverOutcomes = scaleOutcomes(mcpTools.completedByServer, mcpTools.failuresByServer, fraction);
	const scaled: SessionUsageAnalysis = {
		...analysis,
		toolCalls: {
			...toolCalls,
			total: scale(toolCalls.total, fraction),
			byTool: scaleCounts(toolCalls.byTool, fraction)!,
			outputTokensByTool: scaleCounts(toolCalls.outputTokensByTool, fraction),
			completedByTool: toolOutcomes.completed,
			failuresByTool: toolOutcomes.failures,
			latencyByTool: undefined,
		},
		mcpTools: {
			...mcpTools,
			total: scale(mcpTools.total, fraction),
			byServer: scaleCounts(mcpTools.byServer, fraction)!,
			byTool: scaleCounts(mcpTools.byTool, fraction)!,
			completedByServer: serverOutcomes.completed,
			failuresByServer: serverOutcomes.failures,
			latencyByServer: undefined,
		},
		modeUsage: scaleNumericTree(analysis.modeUsage, fraction),
		contextReferences: scaleNumericTree(analysis.contextReferences, fraction),
		modelSwitching: {
			...analysis.modelSwitching,
			standardRequests: scale(analysis.modelSwitching.standardRequests, fraction),
			premiumRequests: scale(analysis.modelSwitching.premiumRequests, fraction),
			unknownRequests: scale(analysis.modelSwitching.unknownRequests, fraction),
			totalRequests: scale(analysis.modelSwitching.totalRequests, fraction),
			lowCostRequests: scale(analysis.modelSwitching.lowCostRequests, fraction),
			mediumCostRequests: scale(analysis.modelSwitching.mediumCostRequests, fraction),
			highCostRequests: scale(analysis.modelSwitching.highCostRequests, fraction),
		},
		sessionDuration: undefined,
		conversationPatterns: undefined,
		// Per-event reports that cannot be cut to a period: left out of a slice rather than counted whole.
		cacheBreakage: undefined,
		hydraFusion: undefined,
	};
	if (analysis.autonomyUsage) { scaled.autonomyUsage = scaleNumericTree(analysis.autonomyUsage, fraction); }
	if (analysis.agentUsage) { scaled.agentUsage = scaleAgentUsage(analysis.agentUsage, fraction); }
	if (analysis.thinkingEffort) {
		scaled.thinkingEffort = { ...analysis.thinkingEffort, byEffort: scaleCounts(analysis.thinkingEffort.byEffort, fraction)!, switchCount: scale(analysis.thinkingEffort.switchCount, fraction) };
	}
	if (analysis.skillCalls) { scaled.skillCalls = { ...analysis.skillCalls, total: scale(analysis.skillCalls.total, fraction), byName: scaleCounts(analysis.skillCalls.byName, fraction)! }; }
	if (analysis.agentTypes) { scaled.agentTypes = scaleNumericTree(analysis.agentTypes, fraction); }
	if (analysis.editScope) { scaled.editScope = scaleNumericTree(analysis.editScope, fraction); }
	if (analysis.applyUsage) { scaled.applyUsage = scaleNumericTree(analysis.applyUsage, fraction); }
	if (analysis.modelEfficiency) { scaled.modelEfficiency = scaleModelEfficiency(analysis.modelEfficiency, fraction); }
	if (analysis.correctionCounts) { scaled.correctionCounts = scaleNumericTree(analysis.correctionCounts, fraction); }
	return scaled;
}

/**
 * The usage analysis of a slice: tool and other work counters by the slice's token share; the
 * per-turn counters (mode counts, which feed the per-editor interaction counts, and autonomy) by its
 * share of turns, so they match the slice's own turns (zero when the session has none); and the
 * per-model counters only for the models the slice used, each by that model's own token share.
 */
function sliceUsageAnalysis(analysis: SessionUsageAnalysis, slice: SessionWindowSlice, lifetimeInteractions: number, lifetimeModelUsage: ModelUsage): SessionUsageAnalysis {
	const scaled = scaleUsageAnalysisToSlice(analysis, slice.fraction);
	const turnShare = lifetimeInteractions > 0 ? Math.min(1, slice.interactions / lifetimeInteractions) : 0;
	const sliced: SessionUsageAnalysis = { ...scaled, modeUsage: scaleTurnBuckets(analysis.modeUsage, turnShare) };
	if (analysis.autonomyUsage) { sliced.autonomyUsage = scaleTurnBuckets(analysis.autonomyUsage, turnShare); }
	if (analysis.modelEfficiency) { sliced.modelEfficiency = sliceModelEfficiency(analysis.modelEfficiency, slice, lifetimeModelUsage); }
	return sliced;
}

/**
 * Per-turn buckets scaled so the parts add up to the scaled total (largest remainder, as for tool
 * counts), keeping every field, zeros included. Each turn is in exactly one bucket (the Claude
 * desktop/IDE and Copilot-app buckets are separate from `cli`, not part of it), so all are scaled together.
 */
function scaleTurnBuckets<T extends object>(counts: T, fraction: number): T {
	const numeric = Object.entries(counts).filter((e): e is [string, number] => typeof e[1] === 'number');
	const result: { [key: string]: number } = Object.fromEntries(numeric.map(([k]) => [k, 0]));
	Object.assign(result, scaleCounts(Object.fromEntries(numeric), fraction));
	return { ...counts, ...result } as T;
}

/**
 * Per-model counters of a slice. They are kept per session, not per day, so a model the slice did not
 * use is left out (it must not get calls on a day it never ran), and a model it used is scaled by its
 * own share of that model's tokens (else by the slice's share).
 */
function sliceModelEfficiency(efficiency: NonNullable<SessionUsageAnalysis['modelEfficiency']>, slice: SessionWindowSlice, lifetimeModelUsage: ModelUsage): NonNullable<SessionUsageAnalysis['modelEfficiency']> {
	const tokensOf = (usage: ModelUsage[string] | undefined): number => (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
	// A routed session (auto, hydrafusion) keeps its counters under the router but its tokens under
	// the serving models: re-key both token bases onto the router first, as the Efficiency view does.
	const sliceUsage = attributeRoutedModelUsage(slice.modelUsage, efficiency) ?? {};
	const lifetimeUsage = attributeRoutedModelUsage(lifetimeModelUsage, efficiency) ?? {};
	const sliced: NonNullable<SessionUsageAnalysis['modelEfficiency']> = {};
	for (const [model, counters] of Object.entries(efficiency)) {
		const sliceTokens = tokensOf(sliceUsage[model]);
		if (sliceTokens <= 0) { continue; }
		const lifetimeTokens = tokensOf(lifetimeUsage[model]);
		const share = lifetimeTokens > 0 ? Math.min(1, sliceTokens / lifetimeTokens) : slice.fraction;
		const { turnLatency: _latency, ...rest } = counters;
		sliced[model] = scaleNumericTree(rest, share);
	}
	return sliced;
}

/**
 * A copy of `sessionData` holding only the slice: the shape every period merge already
 * consumes, so callers can pass it where they would pass the whole session.
 */
export function sessionDataForSlice(sessionData: SessionFileCache, slice: SessionWindowSlice): SessionFileCache {
	const { exactCostDollars, compactions, ...rest } = slice;
	return {
		...sessionData,
		interactions: rest.interactions,
		tokens: rest.tokens,
		actualTokens: rest.actualTokens,
		thinkingTokens: rest.thinkingTokens,
		cacheReadTokens: rest.cachedReadTokens,
		modelUsage: rest.modelUsage,
		copilotExactCostDollars: exactCostDollars,
		// Exact per-request debug-log totals cover the whole session; the slice relies on modelUsage.
		debugLogInputTokens: undefined,
		debugLogOutputTokens: undefined,
		usageAnalysis: sessionData.usageAnalysis ? sliceUsageAnalysis(sessionData.usageAnalysis, slice, sessionData.interactions, sessionData.modelUsage ?? {}) : undefined,
		subAgentCalls: sessionData.subAgentCalls ? scale(sessionData.subAgentCalls, slice.fraction) : undefined,
		truncationCount: sessionData.truncationCount ? scale(sessionData.truncationCount, slice.fraction) : undefined,
		// The largest single request is a lifetime peak; a slice cannot say whether it fell inside it.
		maxRequestInputTokens: undefined,
		// Dated compactions are summed for the window; otherwise the lifetime count is scaled.
		compactionCount: compactions !== undefined
			? (compactions > 0 ? compactions : undefined)
			: (sessionData.compactionCount ? scale(sessionData.compactionCount, slice.fraction) : undefined),
	};
}
