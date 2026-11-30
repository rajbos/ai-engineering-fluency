/**
 * Shared payload factory functions for CLI command JSON output.
 *
 * Each command emits a specific JSON shape; these helpers centralise the
 * construction so that the `all` command (which bundles every view into one
 * response) and the individual commands stay in sync automatically.
 */
import type { DetailedStats, UsageAnalysisStats, UsageAnalysisPeriod } from '../../../src/types';
import { buildUsageAnalysisViewData } from '../../../src/usageAnalysisViewBuilder';
import { standaloneUsageAnalysisViewInputs } from '../usageAnalysisView';
import { createEmptyUsageAnalysisPeriod } from '../analysis';
import { computeBudgetStatus, type BudgetStatus } from '../../../src/budgets';
import { getBudgetConfig } from '../config';

/**
 * The active monthly budget for the CLI config, computed from detailed stats via the
 * shared src/budgets.ts. Null when no budget limit is configured. `usage --json`,
 * `all --json` and `segment --json` all expose this as their `budget` key.
 */
export function budgetFromDetailedStats(stats: DetailedStats, now = new Date()): BudgetStatus | null {
	return computeBudgetStatus(getBudgetConfig(), {
		monthTokens: stats.month.tokens,
		monthCostUsd: stats.month.estimatedCostCopilot ?? 0,
		monthModelUsage: stats.month.modelUsage,
		now,
	});
}

// ---------------------------------------------------------------------------
// Empty-state payloads (returned when no session files are discovered)
// ---------------------------------------------------------------------------

/** Empty details/usage payload (no session files found). */
export function createEmptyDetailsPayload(now = new Date(), budget: BudgetStatus | null = null) {
	return {
		today: {}, month: {}, lastMonth: {}, last30Days: {},
		lastUpdated: now.toISOString(), backendConfigured: false,
		budget,
	};
}

/** Empty chart payload — built by the shared chart builder, see analysis.ts. */
export { createEmptyChartPayload } from '../analysis';

/**
 * Empty usage-analysis payload (no session files found): the same shared builder over empty
 * stats, so the zero-state response carries every field the view reads instead of a
 * hand-written subset.
 */
export function createEmptyUsageAnalysisPayload(now = new Date()) {
	return createUsageAnalysisPayload(createEmptyUsageAnalysisStats(now), now);
}

/**
 * Usage-analysis stats for "no session files". Commands that run in a workspace still pass
 * these through `withUsageAnalysisViewStats()`, so configured MCP servers and skills reach the
 * curation analysis even without session data (as the standalone `curation` command does).
 */
export function createEmptyUsageAnalysisStats(now = new Date()): UsageAnalysisStats {
	return {
		today: createEmptyUsageAnalysisPeriod(),
		last30Days: createEmptyUsageAnalysisPeriod(),
		month: createEmptyUsageAnalysisPeriod(),
		lastMonth: createEmptyUsageAnalysisPeriod(),
		// Empty buckets, as the populated path always has: without them the webview asks the
		// host to load recent sessions, which hosts other than VS Code never answer.
		recentSessions: { last7: [], last30: [], currentMonth: [] },
		lastUpdated: now,
	};
}

/** Empty fluency/maturity payload (no session files found). */
export function createEmptyFluencyPayload() {
	return {};
}

// ---------------------------------------------------------------------------
// Full payloads (returned when session files are present)
// ---------------------------------------------------------------------------

/** Full details/usage payload built from computed stats. `budget` defaults to the CLI config's active monthly budget. */
export function createDetailsPayload(stats: DetailedStats, budget: BudgetStatus | null = budgetFromDetailedStats(stats)) {
	return {
		today:      stats.today,
		month:      stats.month,
		lastMonth:  stats.lastMonth,
		last30Days: stats.last30Days,
		lastUpdated: stats.lastUpdated.toISOString(),
		backendConfigured: false,
		budget,
	};
}

/**
 * Full usage-analysis payload: the shared `buildUsageAnalysisViewData()` the extension and
 * desktop app use, over stats from `withUsageAnalysisViewStats()`. Fields the view does not
 * read but CLI consumers do (`recentSessions`, `agenticDailyTrend`, …) pass through from
 * the stats.
 * Intentionally machine-readable: each period may carry an optional `autonomyUsage`
 * ({ autonomous, supervised, plan, other } prompt counts); it is absent when no session reported a mode.
 * It may also carry `agentUsage.byAgent` ({ [agent name as logged]: { sessions, requests, source } }), absent when no custom agent was used.
 */
export function createUsageAnalysisPayload(stats: UsageAnalysisStats, now = new Date()) {
	const locale = Intl.DateTimeFormat().resolvedOptions().locale;
	return {
		...stats,
		...buildUsageAnalysisViewData({ ...stats, lastUpdated: now }, standaloneUsageAnalysisViewInputs(locale)),
	};
}

/** Full fluency/maturity payload built from scored results. */
export function createFluencyPayload(scores: {
	overallStage: number;
	overallLabel: string;
	categories: { category: string; icon: string; stage: number; evidence: string[]; tips: string[] }[];
	period: UsageAnalysisPeriod;
	lastUpdated: string;
}) {
	return {
		overallStage: scores.overallStage,
		overallLabel: scores.overallLabel,
		categories:   scores.categories,
		period:       scores.period,
		lastUpdated:  scores.lastUpdated,
		backendConfigured: false,
	};
}
