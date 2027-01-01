/**
 * Pure analysis and computation functions for the CLI.
 *
 * This module contains stateless helpers — functions that transform data without
 * touching the filesystem, ecosystem registry, or cache.  All I/O-heavy and
 * bootstrap-dependent logic lives in helpers.ts.
 */
import { calculateEstimatedCost, NANO_AIU_TO_DOLLARS } from '../../src/tokenEstimation';
import { addEditorUsage, addModelUsage, accumulateCopilotCost, scaleModelUsage, type CopilotCostAccumulator } from '../../src/statsHelpers';
import { sessionCountsAsSession } from '../../src/sessionCounting';
import { normalizePathForComparison, refineEditorLabelForInteractionModeSplit, copilotRuntimeHostSync, detectClaudeCodeEditorVariant, detectRelocatedAgentHomeFromPath, detectVibeSessionEditorVariant, getRepoDisplayName } from '../../src/workspaceHelpers';
import { buildChartData } from '../../src/chartDataBuilder';
import { getBundledModelDisplayName } from '../../src/modelDisplayNames';
import { buildEfficiencyViewData, formatAttributionDateEnUs, NO_PR_VALUE_INPUTS, type EfficiencySessionAnalysis } from '../../src/efficiencyViewBuilder';
import type { EfficiencySessionInput, EfficiencyViewData } from '../../src/efficiencyAnalysis';
import type { ChartDataPayload, DailyTokenStats, DailyRollupEntry, LanguageUsage, ModelUsage, ModelPricing, PeriodStats, UsageAnalysisStats } from '../../src/types';
import type { TaskCategory, TaskCategoryBreakdown } from '../../src/taskClassification';
import type { DailyExactUsage } from '../../src/cliUsageRecords';
import type { UsageSyncActivity } from '../../src/usageSync';
export type { PeriodStats, UsageAnalysisPeriod } from '../../src/types';

/** Type alias for a single model pricing entry from modelPricing.json. */
export type ModelPricingEntry = ModelPricing;

// Import JSON data file used for chart cost estimation
import modelPricingData from '../../src/modelPricing.json';
const modelPricing = modelPricingData.pricing as Record<string, ModelPricingEntry>;

// ── Types ────────────────────────────────────────────────────────────────────────────────

// ── Session data types ─────────────────────────────────────────────────────────────────────

export interface SessionData {
	file: string;
	tokens: number;
	thinkingTokens: number;
	/** Actual LLM tokens from session.shutdown or request-level usage data. 0 means unavailable. */
	actualTokens: number;
	interactions: number;
	modelUsage: ModelUsage;
	/**
	 * Exact GitHub Copilot billing in nano-AI-units (0 when unavailable): the latest
	 * `totalNanoAiu` from a Copilot CLI `session.usage_checkpoint`/`session.shutdown`, the
	 * Copilot CLI billing store, or a Copilot Chat debug log. 1 AI credit = 1e9 nanoAiu.
	 */
	copilotNanoAiu: number;
	lastModified: Date;
	editorSource: string;
	/**
	 * Per-UTC-day token fractions, keyed by "YYYY-MM-DD".
	 * Values sum to 1.0. Built from interaction timestamps extracted from the session file.
	 * Falls back to { [mtimeDateKey]: 1.0 } when no timestamps are available.
	 *
	 * This is the canonical attribution mechanism for all session formats:
	 *  - Copilot CLI JSONL: from user.message event timestamps
	 *  - VS Code delta JSONL: from kind:0/1/2 request timestamps
	 *  - VS Code JSON: from requests[].timestamp fields
	 *  - Ecosystem adapters: mtime fallback (until adapter implements getDailyFractions)
	 */
	dailyFractions: Record<string, number>;
	/** Repository the session worked in, via the shared resolveSessionRepository(); absent when none. */
	repository?: string;
	/** Task attribution, via the shared resolveSessionTaskAttribution(). */
	taskCategory?: TaskCategory;
	taskCategoryShares?: TaskCategoryBreakdown;
	/** Session-level lines of code, via the shared sessionLocFromUsageAnalysis(). */
	linesAdded?: number;
	linesRemoved?: number;
	languageUsage?: LanguageUsage;
	/**
	 * The slice of the session's usage analysis the Efficiency view reads (per-model turn
	 * counters, active duration, apply usage, skill calls). Kept slim because it is cached.
	 */
	usageAnalysis?: EfficiencySessionAnalysis;
	/** Set once the view attributes above were derived (see processSessionFileForViews in helpers.ts). */
	/** Sub-agent/delegation tool calls in the session, via the shared countSessionSubAgentCalls(); absent when zero. */
	subAgentCalls?: number;
	/** Automatic context compactions (Copilot CLI, the larger of compactions and truncations); absent when none. */
	compactionCount?: number;
	/**
	 * Turns per local day, when `dailyFractions` are token shares rather than turn shares (a
	 * Copilot CLI log split by its dated usage records, or a Mistral Vibe project session split by
	 * model work). Absent otherwise.
	 */
	dailyInteractions?: Record<string, number>;
	/** Automatic context compactions per local day, from adapters that date them (Vibe projects). */
	dailyCompactions?: Record<string, number>;
	/** Dated rollups imported from an extension snapshot, including per-day exact Copilot charges. */
	dailyRollups?: Record<string, DailyRollupEntry>;
	/**
	 * Exact usage per local day from the session's `session.usage_record` events, set only when
	 * they account for the session's total (then `dailyFractions` are their token shares). Per-day
	 * rollups build each day's models and exact cost from it (buildExactDailyRollups).
	 */
	dailyExactUsage?: Record<string, DailyExactUsage>;
	viewAttributesResolved?: true;
	/** What `sync` uploads about the session beyond its numbers, set once it was looked up (see processSessionFileForSync). */
	syncDetails?: {
		title?: string;
		lastActivity?: string;
		/** Kind of task, lines of code and tool calls. Absent in entries from before these were uploaded. */
		activity?: UsageSyncActivity;
		/** DB-backed sessions: the session's own last-activity time these were read at, as `viewActivityMs`. */
		activityMs?: number;
	};
	/** `repository` was looked up without the other view attributes (sessions outside the recent window). */
	repositoryResolved?: true;
	/**
	 * DB-backed sessions: the session's own last-activity time the view attributes were derived
	 * for. The entry is keyed by the shared database's stat, so a different value means they are
	 * outdated (see sessionVersion in helpers.ts).
	 */
	viewActivityMs?: number;
	/**
	 * DB-backed sessions: the session's own last-activity time this base parse (tokens,
	 * interactions, model usage, day split) was made at; see processSessionFileAtVersion.
	 */
	baseActivityMs?: number;
}

// ── Billing group helpers ────────────────────────────────────────────────────────────────────
// These used to be a hand-maintained copy of chartDataBuilder.ts's table and helpers. The copy
// drifted: it never gained the `glm` prefix, so GLM models (which Mistral Vibe routes to, and
// which are priced in modelPricing.json) billed to the catch-all "Other" group in the CLI while
// the extension grouped them under Z.ai. It also matched on the raw id rather than
// getModelLookupCandidates(), so `copilot/`-prefixed and custom-endpoint ids fell through too.
// Importing the shared implementation removes that whole class of drift — see AGENTS.md,
// "CLI Must Reuse Shared Functions".

// ── Pure helpers ───────────────────────────────────────────────────────────────────────────────────────

/** Returns actual tokens when available (more accurate), else falls back to estimated. */
export function effectiveTokens(data: SessionData): number {
	if (!data) { return 0; }
	return data.actualTokens > 0 ? data.actualTokens : data.tokens;
}

/** Determine editor source from file path, returning the same friendly display names used by the VS Code extension. */
export function getEditorSourceFromPath(filePath: string, warn?: (message: string) => void): string {
	const normalized = normalizePathForComparison(filePath);
	// Eclipse Copilot conversations live in the workspace metadata; check before the
	// generic VS Code fallthrough (the path can pass through a 'code' folder).
	if (normalized.includes('com.microsoft.copilot.eclipse')) { return 'Eclipse'; }
	// JetBrains must be checked before the broad /.copilot/ check (both use /.copilot/).
	if (normalized.includes('/.copilot/jb/')) { return 'JetBrains'; }
	// Copilot CLI: check specific sub-paths to avoid misclassifying JetBrains or other /.copilot/ entries.
	// Sessions the Copilot desktop app launched carry `client_name: github/autopilot` in their
	// workspace.yaml; label them 'Copilot App' like the extension's Copilot CLI adapter does.
	if (normalized.includes('/.copilot/session-store.db#') || normalized.includes('/.copilot/session-state/')) {
		// Sessions an editor ran itself (JetBrains, the VS Code agent host) get that editor's label.
		const runtimeHost = copilotRuntimeHostSync(filePath, warn);
		if (runtimeHost) { return runtimeHost; }
		return refineEditorLabelForInteractionModeSplit(filePath, 'Copilot CLI', warn);
	}
	if (normalized.includes('/.crush/crush.db#')) { return 'Crush'; }
	// Hermes (<HERMES_HOME>/state.db#<id>) and Devin CLI (<...>/devin/cli/sessions.db#<id>)
	// virtual DB session paths — mirrors detectCliAgentStoreFromPath in src/workspaceHelpers.ts.
	if (normalized.includes('hermes/state.db#')) { return 'Hermes'; }
	if (normalized.includes('devin/cli/sessions.db#')) { return 'Devin CLI'; }
	// Cline task files live under <variant>/User/globalStorage/saoudrizwan.claude-dev/
	// — must be checked before the generic /cursor/ and VS Code fallthrough below.
	if (normalized.includes('/saoudrizwan.claude-dev/tasks/')) { return 'Cline'; }
	// Kilo Code (OpenCode fork): virtual DB session paths <...>/.local/share/kilo/kilo.db#ses_<id>.
	if (normalized.includes('/kilo/kilo.db#')) { return 'Kilo Code'; }
	if (normalized.includes('/opencode/')) { return 'OpenCode'; }
	// OpenAI Codex CLI (~/.codex): must be checked before the generic 'code'-based
	// fallbacks below ('codex' contains 'code' and would misclassify as VS Code).
	if (normalized.includes('/.codex/')) { return 'Codex CLI'; }
	// $CODEX_HOME / $VIBE_HOME / $HERMES_HOME pointing at a folder not named like the default.
	const relocatedAgent = detectRelocatedAgentHomeFromPath(normalized, process.env, filePath);
	if (relocatedAgent) { return relocatedAgent; }
	if (normalized.includes('/.pi/agent/sessions/')) { return 'Pi'; }
	// Kiro CLI (~/.kiro/sessions/cli) and Kiro IDE (kiro.kiroagent global storage) are separate editors.
	if (normalized.includes('/.kiro/sessions/cli/')) { return 'Kiro CLI'; }
	if (normalized.includes('/kiro.kiroagent/workspace-sessions/')) { return 'Kiro'; }
	if (normalized.includes('/.continue/sessions/')) { return 'Continue'; }
	if (normalized.includes('/claude-code-sessions/')) { return 'Claude Desktop Cowork'; }
	if (normalized.includes('/local-agent-mode-sessions/')) { return 'Claude Desktop Cowork'; }
	if (normalized.includes('/.claude/projects/')) { return detectClaudeCodeEditorVariant(filePath); }
	if (normalized.includes('/.vibe/logs/session/')) { return detectVibeSessionEditorVariant(filePath); }
	// Antigravity must be checked before Gemini CLI: both live under ~/.gemini/.
	if (/\/\.gemini\/antigravity(?:-cli)?\/brain\//.test(normalized)) { return 'Antigravity'; }
	if (normalized.includes('/.gemini/tmp/') && normalized.includes('/chats/session-') && normalized.endsWith('.jsonl')) { return 'Gemini CLI'; }
	// Cursor was renamed Grok Build; ~/.grok is its CLI folder. Old Cursor paths keep working.
	if (normalized.includes('/cursor/') || normalized.includes('/.grok/')) { return 'Grok Build'; }
	if (normalized.includes('/code - insiders/')) { return 'VS Code Insiders'; }
	if (normalized.includes('/code - exploration/')) { return 'VS Code Exploration'; }
	if (normalized.includes('/vscodium/')) { return 'VSCodium'; }
	if (normalized.includes('.vscode-server-insiders/')) { return 'VS Code Server (Insiders)'; }
	if (normalized.includes('.vscode-server')) { return 'VS Code Server'; }
	// Visual Studio / SSMS Copilot Chat sessions. Mirrors isVisualStudioPath() and
	// isSsmsPath() in src/workspaceHelpers.ts — keep the three roots and the
	// `/sessions/` requirement in step across both.
	if (normalized.includes('/copilot-chat/') && normalized.includes('/sessions/')) {
		if (normalized.includes('/ssmsgithubcopilot/copilot-chat/')) { return 'SSMS'; }
		if (normalized.includes('/.vs/') || normalized.includes('/vsgithubcopilot/copilot-chat/')) { return 'Visual Studio'; }
	}
	return 'VS Code';
}

/**
 * Run async tasks with bounded concurrency.
 * Items are processed up to `limit` at a time, avoiding I/O and memory saturation.
 */
export async function runWithConcurrency<T, R>(
	items: T[],
	fn: (item: T, index: number) => Promise<R>,
	limit = 20
): Promise<(R | undefined)[]> {
	if (items.length === 0) { return []; }
	const results: (R | undefined)[] = new Array(items.length);
	let idx = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (idx < items.length) {
			const i = idx++;
			try { results[i] = await fn(items[i], i); } catch { results[i] = undefined; }
		}
	});
	await Promise.all(workers);
	return results;
}

// ── Period stats factories and accumulators ────────────────────────────────────────────────────────────────────

export function createEmptyPeriodStats(): PeriodStats {
	return {
		tokens: 0,
		thinkingTokens: 0,
		estimatedTokens: 0,
		actualTokens: 0,
		sessions: 0,
		avgInteractionsPerSession: 0,
		avgTokensPerSession: 0,
		modelUsage: {},
		editorUsage: {},
		editorModelUsage: {},
		co2: 0,
		treesEquivalent: 0,
		waterUsage: 0,
		estimatedCost: 0,
	};
}

export interface PeriodAggregationOptions {
	/** Matching daily rollups for dated model attribution and Copilot charges. */
	dailyRollups?: Record<string, DailyRollupEntry>;
	/** Use dated rollups for token counters and model maps instead of proportional scaling. */
	useDailyModelUsage?: boolean;
	/** Accumulate exact and estimated Copilot-only charges for this period. */
	copilotCostAccumulator?: CopilotCostAccumulator;
}

interface DailyRollupTotals {
	tokens: number;
	estimatedTokens: number;
	actualTokens: number;
	thinkingTokens: number;
	interactions: number;
	estimatedTokensWithActual: number;
	modelUsage: ModelUsage;
}

function hasDailyRollups(rollups: Record<string, DailyRollupEntry> | undefined): rollups is Record<string, DailyRollupEntry> {
	return !!rollups && Object.keys(rollups).length > 0;
}

function sumDailyRollupTotals(rollups: Record<string, DailyRollupEntry>): DailyRollupTotals {
	const totals: DailyRollupTotals = {
		tokens: 0, estimatedTokens: 0, actualTokens: 0, thinkingTokens: 0,
		interactions: 0, estimatedTokensWithActual: 0, modelUsage: {},
	};
	for (const day of Object.values(rollups)) {
		const estimated = day.tokens;
		const actual = day.actualTokens;
		totals.tokens += actual > 0 ? actual : estimated;
		totals.estimatedTokens += estimated;
		totals.actualTokens += actual;
		totals.thinkingTokens += day.thinkingTokens;
		totals.interactions += day.interactions;
		if (actual > 0) { totals.estimatedTokensWithActual += estimated; }
		addModelUsage(totals.modelUsage, day.modelUsage);
	}
	return totals;
}

function accumulatePeriodCopilotCost(
	acc: CopilotCostAccumulator,
	editor: string,
	data: SessionData,
	fraction: number,
	dailyRollups: Record<string, DailyRollupEntry> | undefined,
): void {
	if (hasDailyRollups(dailyRollups)) {
		for (const day of Object.values(dailyRollups)) {
			accumulateCopilotCost(acc, editor, day.modelUsage, day.copilotExactCostDollars);
		}
		return;
	}
	const exactCostDollars = data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined;
	accumulateCopilotCost(
		acc, editor, scaleModelUsage(data.modelUsage, fraction),
		exactCostDollars === undefined ? undefined : exactCostDollars * fraction,
	);
}

interface PeriodTokenCounts {
	display: number;
	thinking: number;
	actual: number;
	estimated: number;
	/** Estimated tokens of the part that also has actual counts; undefined when there is none. */
	estimatedWithActual: number | undefined;
}

/** The session's token counters for this period: from matching rollups, else the proportional split. */
function periodTokenCounts(data: SessionData, fraction: number, rollupTotals: DailyRollupTotals | undefined): PeriodTokenCounts {
	if (rollupTotals) {
		return {
			display: rollupTotals.tokens,
			thinking: rollupTotals.thinkingTokens,
			actual: rollupTotals.actualTokens,
			estimated: rollupTotals.estimatedTokens,
			estimatedWithActual: rollupTotals.estimatedTokensWithActual > 0 ? rollupTotals.estimatedTokensWithActual : undefined,
		};
	}
	const actual = Math.round(data.actualTokens * fraction);
	const estimated = Math.round(data.tokens * fraction);
	return {
		display: Math.round(effectiveTokens(data) * fraction),
		thinking: Math.round(data.thinkingTokens * fraction),
		actual,
		estimated,
		estimatedWithActual: actual > 0 ? estimated : undefined,
	};
}

function addPeriodTokenCounts(period: PeriodStats, tokens: PeriodTokenCounts): void {
	period.tokens += tokens.display;
	period.thinkingTokens += tokens.thinking;
	period.estimatedTokens += tokens.estimated;
	period.actualTokens += tokens.actual;
	if (tokens.estimatedWithActual !== undefined) {
		period.estimatedTokensWithActual = (period.estimatedTokensWithActual ?? 0) + tokens.estimatedWithActual;
	}
}

/** Per-editor model usage, for the billing-group cost breakdown. */
function addEditorModelUsage(period: PeriodStats, editor: string, modelUsage: ModelUsage): void {
	period.editorModelUsage ??= {};
	period.editorModelUsage[editor] ??= {};
	addModelUsage(period.editorModelUsage[editor], modelUsage);
}

/** Folds one counted session's turns into the running average (call after `period.sessions++`). */
function addSessionInteractions(period: PeriodStats, interactions: number): void {
	const totalInteractions = period.avgInteractionsPerSession * (period.sessions - 1) + interactions;
	period.avgInteractionsPerSession = period.sessions > 0 ? totalInteractions / period.sessions : 0;
}

/** Totals of the matching daily rollups, when the caller asked to use them and has any. */
function periodRollupTotals(options: PeriodAggregationOptions | undefined): DailyRollupTotals | undefined {
	const dailyRollups = options?.dailyRollups;
	return options?.useDailyModelUsage && hasDailyRollups(dailyRollups) ? sumDailyRollupTotals(dailyRollups) : undefined;
}

/**
 * Adds `fraction` of a session to a period. `periodInteractions` is the session's counted turns in
 * the period, for a session whose fractions are token shares (see `SessionData.dailyInteractions`);
 * otherwise turns are split by `fraction` like everything else. `periodModelUsage` is the
 * session's own model usage on the period's days, when it keeps per-day model usage.
 */
export function aggregateIntoPeriod(period: PeriodStats, data: SessionData, fraction: number, periodInteractions?: number, options?: PeriodAggregationOptions): void {
	const rollupTotals = periodRollupTotals(options);
	const tokens = periodTokenCounts(data, fraction, rollupTotals);
	addPeriodTokenCounts(period, tokens);

	// A sub-agent transcript adds its tokens but is folded into its parent session, not counted as one.
	const countsAsSession = sessionCountsAsSession({ tokens: effectiveTokens(data), interactions: data.interactions, file: data.file });
	if (countsAsSession) { period.sessions++; }
	if ((data.subAgentCalls ?? 0) > 0) { period.subAgentSessions = (period.subAgentSessions ?? 0) + 1; }

	const modelUsage = rollupTotals?.modelUsage ?? scaleModelUsage(data.modelUsage, fraction);
	addModelUsage(period.modelUsage, modelUsage);

	const editor = data.editorSource;
	addEditorModelUsage(period, editor, modelUsage);

	const copilotAccumulator = options?.copilotCostAccumulator;
	if (copilotAccumulator) {
		accumulatePeriodCopilotCost(copilotAccumulator, editor, data, fraction, options?.dailyRollups);
	}

	// Use counted turns when supplied, otherwise the matching rollups, then the proportional split.
	if (countsAsSession) {
		addSessionInteractions(period, periodInteractions ?? rollupTotals?.interactions ?? Math.round(data.interactions * fraction));
	}

	addEditorUsage(period.editorUsage, editor, tokens.display, undefined, countsAsSession);
}

// ── Chart payload ─────────────────────────────────────────────────────────────────────────────────────────

/** Host settings the CLI passes to the shared chart builder; the extension reads these from its config. */
export interface CliChartOptions {
	backendConfigured?: boolean;
	compactNumbers?: boolean;
	/** Injectable for tests. */
	now?: Date;
}

/**
 * The chart webview's payload, built by the same shared `buildChartData()` the extension uses —
 * the CLI only supplies its host dependencies. There is deliberately no CLI-side copy of the
 * period/bucket/dataset logic: a field the webview starts requiring (e.g. `periodKeys`, #2304)
 * reaches every host at once. See #2316 and AGENTS.md, "CLI Must Reuse Shared Functions".
 */
export function buildChartPayload(dailyStats: DailyTokenStats[], options: CliChartOptions = {}): ChartDataPayload {
	return buildChartData(dailyStats, {
		getRepoDisplayName,
		calculateEstimatedCost: (modelUsage, pricingSource) => calculateEstimatedCost(modelUsage, modelPricing, pricingSource),
		backendConfigured: options.backendConfigured ?? false,
		compactNumbers: options.compactNumbers ?? false,
		now: options.now,
		getModelDisplayName: getBundledModelDisplayName,
	});
}

/** The zero-state chart payload (no session files): the same builder over no days, so the shape cannot drift. */
export function createEmptyChartPayload(now: Date = new Date()): ChartDataPayload {
	return buildChartPayload([], { now });
}

/** Inputs the CLI gathers for the Efficiency view; see `buildEfficiencyPayload`. */
export interface CliEfficiencyInputs {
	dailyStats: DailyTokenStats[];
	usage: UsageAnalysisStats;
	sessionInputs: EfficiencySessionInput[];
	now?: Date;
}

/**
 * The Efficiency webview's payload, built by the same shared `buildEfficiencyViewData()` the
 * extension uses. The CLI has no PR data, team backend or display settings, so those take
 * their "not configured" values. Nothing here answers the TTFT tab's request, so it is hidden.
 */
export function buildEfficiencyPayload(inputs: CliEfficiencyInputs): EfficiencyViewData {
	return buildEfficiencyViewData({
		dailyStats: inputs.dailyStats,
		usage: inputs.usage,
		sessionInputs: inputs.sessionInputs,
		now: inputs.now ?? new Date(),
		calculateEstimatedCost: (modelUsage, pricingSource) => calculateEstimatedCost(modelUsage, modelPricing, pricingSource),
		prValueInputs: NO_PR_VALUE_INPUTS,
		formatAttributionDate: formatAttributionDateEnUs,
		backendConfigured: false,
		compactNumbers: false,
		isDebugMode: false,
		ttftAvailable: false,
	});
}

// ── Formatting utilities ────────────────────────────────────────────────────────────────────────────────

/** Format a number with thousand separators */
export function fmt(n: number): string {
	if (n == null || !Number.isFinite(n)) { return '0'; }
	return Math.round(n).toLocaleString('en-US');
}

/** Format token counts for display */
export function formatTokens(tokens: number): string {
	if (tokens == null || !Number.isFinite(tokens) || tokens < 0) { return '0'; }
	if (tokens >= 1_000_000_000) {
		return `${(tokens / 1_000_000_000).toFixed(1)}B`;
	}
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1)}M`;
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(1)}K`;
	}
	return tokens.toString();
}
