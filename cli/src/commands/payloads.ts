/**
 * Shared payload factory functions for CLI command JSON output.
 *
 * Each command emits a specific JSON shape; these helpers centralise the
 * construction so that the `all` command (which bundles every view into one
 * response) and the individual commands stay in sync automatically.
 */
import type { DetailedStats, PeriodStats, UsageAnalysisStats, UsageAnalysisPeriod } from '../../../src/types';
import { buildUsageAnalysisViewData } from '../../../src/usageAnalysisViewBuilder';
import { calculateMaturityScores } from '../../../src/maturityScoring';
import { collectWorkItemReport, type WorkItemSessionInput } from '../../../src/workItemCollector';
import { buildWorkItemsViewData, WORK_ITEMS_WINDOW_DAYS, type WorkItemsViewData } from '../../../src/workItemsViewBuilder';
import { standaloneUsageAnalysisViewInputs, withUsageAnalysisViewStats } from '../usageAnalysisView';
import { createEmptyUsageAnalysisPeriod } from '../../../src/usageAnalysisMerge';
import {
	ENVIRONMENTAL,
	buildCustomizationMatrix,
	createSessionActivityLookup,
	effectiveTokens,
	getSessionMeta,
	processSessionFile,
	sessionActivityTime,
} from '../helpers';
import { getEcosystems, statSessionFile } from '../sessionProcessing';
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

/**
 * Details payload when no session files were found: empty, unless a stored quota reading shows
 * Copilot usage from elsewhere this month, which is then reported with its cost and budget.
 */
export function createNoSessionsDetailsPayload(stats: DetailedStats) {
	return stats.month.untrackedCopilotCostUsd
		? createDetailsPayload(stats)
		: createEmptyDetailsPayload(stats.lastUpdated, budgetFromDetailedStats(stats));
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

// ---------------------------------------------------------------------------
// Aggregations shared by the commands and the `serve` HTTP API
//
// `serve` must be a thin wrapper over the same payloads the commands print, so the
// per-command assembly lives here once and both callers use it.
// ---------------------------------------------------------------------------

/** The `stats --json` shape. */
export interface StatsJsonPayload {
	totalFiles: number;
	processedFiles: number;
	emptyFiles: number;
	totalTokens: number;
	totalThinkingTokens: number;
	totalInteractions: number;
	byEditor: { [editor: string]: { files: number; tokens: number; interactions: number } };
	lastUpdated: string;
}

/** Raw counters behind {@link StatsJsonPayload}, plus the verbose-only folder breakdown. */
export interface StatsSummary extends StatsJsonPayload {
	/** Verbose-only: tokens per parent folder (display aid, not part of the JSON payload). */
	folderCounts?: { [folder: string]: { files: number; tokens: number } };
}

/** Parent-folder label used by the `stats --verbose` folder breakdown. */
export function getDisplayFolder(filePath: string): string {
	const parts = filePath.split(/[/\\]/);
	// Find the meaningful folder (e.g., workspaceStorage/<hash> or chatSessions)
	const chatIdx = parts.indexOf('chatSessions');
	if (chatIdx >= 2) {
		return parts.slice(chatIdx - 1, chatIdx + 1).join('/');
	}
	// Fall back to parent directory
	return parts.slice(-3, -1).join('/');
}

/**
 * Walk every discovered session file once and total up files, turns, tokens and the
 * per-editor breakdown — the aggregation behind `stats --json` (and `GET /stats`).
 */
export async function collectStatsSummary(
	files: string[],
	options: { verbose?: boolean; onProgress?: (completed: number, total: number) => void } = {},
): Promise<StatsSummary> {
	let totalTokens = 0;
	let totalThinkingTokens = 0;
	let totalInteractions = 0;
	let processedCount = 0;
	let emptyCount = 0;
	const editorCounts: { [editor: string]: { files: number; tokens: number; interactions: number } } = {};
	const folderCounts: { [folder: string]: { files: number; tokens: number } } = {};

	for (let i = 0; i < files.length; i++) {
		const data = await processSessionFile(files[i]);

		if (!data || data.tokens === 0) {
			emptyCount++;
			continue;
		}

		processedCount++;
		totalTokens += effectiveTokens(data);
		totalThinkingTokens += data.thinkingTokens;
		totalInteractions += data.interactions;

		if (!editorCounts[data.editorSource]) {
			editorCounts[data.editorSource] = { files: 0, tokens: 0, interactions: 0 };
		}
		editorCounts[data.editorSource].files++;
		editorCounts[data.editorSource].tokens += effectiveTokens(data);
		editorCounts[data.editorSource].interactions += data.interactions;

		if (options.verbose) {
			const folder = getDisplayFolder(files[i]);
			if (!folderCounts[folder]) {
				folderCounts[folder] = { files: 0, tokens: 0 };
			}
			folderCounts[folder].files++;
			folderCounts[folder].tokens += effectiveTokens(data);
		}

		if (options.onProgress) {
			options.onProgress(i + 1, files.length);
		}
	}

	const summary: StatsSummary = {
		totalFiles: files.length,
		processedFiles: processedCount,
		emptyFiles: emptyCount,
		totalTokens,
		totalThinkingTokens,
		totalInteractions,
		byEditor: editorCounts,
		lastUpdated: new Date().toISOString(),
	};
	if (options.verbose) {
		summary.folderCounts = folderCounts;
	}
	return summary;
}

/** The `stats --json` payload from a collected summary (folder breakdown stays display-only). */
export function createStatsPayload(summary: StatsSummary): StatsJsonPayload {
	const { folderCounts: _folderCounts, ...payload } = summary;
	return payload;
}

/** Everyday analogies for a period, from the same constants the `environmental` command prints. */
export function computeContextComparisons(period: PeriodStats): { drivingKm: number; phoneCharges: number; coffeeCups: number; ledHours: number } {
	const co2 = period.co2;
	const water = period.waterUsage;
	return {
		drivingKm: co2 / ENVIRONMENTAL.CO2_PER_KM_DRIVING,
		phoneCharges: co2 / ENVIRONMENTAL.CO2_PER_PHONE_CHARGE,
		coffeeCups: water / ENVIRONMENTAL.WATER_PER_COFFEE_CUP,
		ledHours: co2 / ENVIRONMENTAL.CO2_PER_LED_HOUR,
	};
}

/**
 * Environmental payload for `GET /environmental`: the per-period CO₂/water/tree figures the
 * shared `calculateEnvironmentalImpact()` already attached to the detailed stats, plus the
 * last-30-days analogies the `environmental` command prints.
 */
export function createEnvironmentalPayload(stats: DetailedStats, now = new Date()) {
	const pick = (p: PeriodStats) => ({
		sessions: p.sessions,
		tokens: p.tokens,
		thinkingTokens: p.thinkingTokens,
		co2: p.co2,
		waterUsage: p.waterUsage,
		treesEquivalent: p.treesEquivalent,
		estimatedCost: p.estimatedCost,
		estimatedCostCopilot: p.estimatedCostCopilot ?? 0,
	});
	return {
		periods: {
			today: pick(stats.today),
			month: pick(stats.month),
			lastMonth: pick(stats.lastMonth),
			last30Days: pick(stats.last30Days),
		},
		comparisons: { last30Days: computeContextComparisons(stats.last30Days) },
		lastUpdated: stats.lastUpdated.toISOString(),
		generatedAt: now.toISOString(),
	};
}

/**
 * The `fluency --json` payload (and `GET /fluency`): workspace customization matrix over the
 * session files, maturity scores over the already-computed usage stats, shared payload shape.
 */
export async function buildFluencyPayload(files: string[], usageStats: UsageAnalysisStats) {
	const customizationMatrix = await buildCustomizationMatrix(files);
	const scores = await calculateMaturityScores(customizationMatrix, async () => usageStats, false);
	return createFluencyPayload(scores);
}

/**
 * The `usage-analysis --json` payload (and `GET /usage-analysis`): the shared
 * `withUsageAnalysisViewStats()` enrichment (workspace customization + tool curation from the
 * current directory) over the session stats, then the shared view builder.
 */
export async function buildUsageAnalysisPayload(files: string[], sessionStats: UsageAnalysisStats, now = new Date(), explicitWorkspaceFolders: readonly string[] = []) {
	const stats = await withUsageAnalysisViewStats(files, sessionStats, {
		workspaceFolderPaths: explicitWorkspaceFolders.length > 0 ? [...explicitWorkspaceFolders] : [process.cwd()],
		extraWorkspaceFolders: explicitWorkspaceFolders,
	});
	return createUsageAnalysisPayload(stats, now);
}

/**
 * The work-items payload for `GET /work-items`: sessions active inside the Work view's window
 * become collector inputs (adapter metadata + the CLI's own parse), grouped by the shared
 * `collectWorkItemReport()` and shaped by the shared `buildWorkItemsViewData()` — the same
 * report the VS Code Work panel shows.
 */
export async function buildWorkItemsPayload(files: string[], now = new Date()): Promise<WorkItemsViewData> {
	const since = now.getTime() - WORK_ITEMS_WINDOW_DAYS * 86_400_000;
	const inputs: WorkItemSessionInput[] = [];
	for (const file of files) {
		try {
			const stats = await statSessionFile(file);
			const activeAt = await sessionActivityTime(createSessionActivityLookup(file), stats.mtime);
			if (activeAt.getTime() < since) { continue; }
			const meta = await getSessionMeta(file);
			const data = await processSessionFile(file);
			if (!data) { continue; }
			inputs.push({
				sessionFile: file,
				editor: data.editorSource,
				title: meta?.title,
				repository: data.repository ?? meta?.repository ?? undefined,
				firstInteraction: meta?.firstInteraction ?? null,
				lastInteraction: meta?.lastInteraction ?? null,
				tokens: effectiveTokens(data),
				interactions: data.interactions,
			});
		} catch {
			// Skip sessions that cannot be read; the report covers the rest
		}
	}
	const report = await collectWorkItemReport(getEcosystems(), inputs, { now });
	return buildWorkItemsViewData(report, now);
}
