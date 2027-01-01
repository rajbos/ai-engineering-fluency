import type { DailyModelEfficiency, DailyModelEfficiencyEntry, DailyTokenStats, ModelSessionRecord } from './types';
import type { DeltaUnit, EfficiencySessionInput } from './efficiencyAnalysis';
// The Efficiency webview bundles this module and resolves `displayName` there, from the pricing data
// the host injects. Don't switch to modelDisplayNames.ts: it would add the pricing JSON to the bundle.
import { getModelDisplayName } from './webview/shared/modelUtils';
import { getModelBillingProvider } from './chartDataBuilder';
import { buildEfficiencyBuckets, DEFAULT_TREND_WEEKS, fmtKey, getMondayOfWeek, indexBucketsByDay, startOfDay, type EfficiencyBucket, type EfficiencyRange } from './efficiencyBuckets';
import { addRetryShare, cacheContractViolated, createEmptyDailyModelEfficiencyEntry, deriveModelEfficiencyRates, medianTurnSeconds, mergeDailyModelEfficiency, mergeTurnLatency, outputTokensPerSecond, retryShareOf, turnTokenBasis } from './modelEfficiency';
import { getHarnessKind, type HarnessKind } from './editorIcons';

/**
 * Model and harness comparison — pure computations behind the Efficiency view's Models and
 * Compare tabs: per-model period profiles, session filters, comparison windows, picker
 * reconciliation and the head-to-head verdict.
 *
 * Only types may be imported from efficiencyAnalysis.ts, which re-exports this module.
 */

// ---------------------------------------------------------------------------
// Model comparison
// ---------------------------------------------------------------------------

/**
 * What the Models tab prices work with: `provider` is token counts at provider/API rates
 * (the default); `exact` is the Copilot AIU billing the session reported. The two are
 * never mixed — a side without exact billing renders "—" on the exact basis.
 */
export type ModelCostBasis = 'provider' | 'exact';

/**
 * One model's efficiency profile over a time window, derived from the daily
 * per-model aggregates. Costs use provider/API rates (the basis carried by
 * `ModelEfficiencyCounters.cost`), so "cheaper per edit turn" is a statement
 * about the model, not about a Copilot billing plan.
 *
 * Every ratio is null when its denominator is 0 or below the sample floor.
 */
export interface ModelPeriodMetrics {
	model: string;
	displayName: string;
	/** Human label for the window this was computed over, e.g. "Aug 2026". */
	periodLabel: string;
	sessions: number;
	/** Token-weighted session equivalents — the denominator for per-session ratios. */
	sessionShare: number;
	calls: number;
	editTurns: number;
	tokens: number;
	/** Cost on the basis named by `costBasis`; 0 when that basis is unavailable for this side. */
	cost: number;
	/** Which cost the cost-based rows use. */
	costBasis: ModelCostBasis;
	/** True when every session folded into this side carries exact Copilot billing. */
	exactCostAvailable: boolean;
	/** Lines added + removed over the sessions that measured lines; null when none did ("not measured", never 0). */
	loc: number | null;
	/** Session equivalents that measured lines (of `sessionShare`): the coverage behind `loc` and `costPerKloc`. */
	locSessionShare: number;
	costPerEditTurn: number | null;
	costPerSession: number | null;
	costPerKloc: number | null;
	dollarsPerMTokens: number | null;
	tokensPerEditTurn: number | null;
	tokensPerSession: number | null;
	oneShotRate: number | null;
	/** Retries per edit turn: a ratio that can exceed 1 ("Retries per edit turn"), never a share. */
	retryRate: number | null;
	/** Share (0..1) of edit turns with at least one retry ("Edit retry share"); null below the edit-turn floor or for data that predates the counter. */
	retryShare: number | null;
	selfCorrectionRate: number | null;
	cacheReadShare: number | null;
	/** Input tokens per turn not served from the prompt cache; an upper bound when `cacheReadsReported` is false. */
	freshInputTokensPerCall: number | null;
	/** Input tokens per turn served from the prompt cache. */
	cachedInputTokensPerCall: number | null;
	/** True when the window carries any cache-read tokens; false means the source cannot report them. */
	cacheReadsReported: boolean;
	activeMinutesPerSession: number | null;
	applyRate: number | null;
	/** Median end-to-end turn duration (includes tool runs and approval waits); null when no turn was timed. */
	medianTurnSeconds: number | null;
	/** Output tokens per second over timed turns that reported output tokens; null when none did. */
	outputTokensPerSecond: number | null;
	/** Share of this model's tokens per task category (0..1), for confounder context. */
	taskMix: { [category: string]: number };
	/** True when the window carries enough sessions for the ratios to be trusted. */
	sampleSufficient: boolean;
	/** True when the window carries enough edit turns for the edit-based rates. */
	editSampleSufficient: boolean;
	/** What the mixed-model / outlier session filter did to this side. */
	filtering: ModelFilterOutcome;
}

const FILTER_UNAVAILABLE_CAVEAT = 'This data predates per-session records, so the mixed-model and outlier filters could not be applied. Refresh the stats to enable them.';
/** Minimum session equivalents before a model's period ratios are trusted. */
export const MIN_SESSION_SHARE_FOR_COMPARE = 5;
/** Minimum edit turns before a model's edit-based rates are trusted. */
const MIN_EDIT_TURNS_FOR_COMPARE = 10;
/** Task-mix divergence (in share points) above which a confounder caveat is raised. */
const TASK_MIX_DIVERGENCE_THRESHOLD = 0.2;
/** Differences below this percentage are treated as noise, not signal. */
const COMPARE_NOISE_PCT = 10;

/**
 * The minimal slice of a day needed for model comparisons. `DailyTokenStats`
 * satisfies this shape, so the webview can be handed a trimmed payload instead
 * of the full daily stats array.
 */
export interface ModelDailyInput {
	/** Local day key, YYYY-MM-DD. */
	date: string;
	modelEfficiency?: DailyModelEfficiency;
	taskCategoryUsage?: { [category: string]: { tokens: number; sessions: number } };
	/**
	 * Editor/agent this slice belongs to. The payload carries one row per
	 * (day, editor) pair, so merging every row reproduces the unsplit day
	 * exactly while an editor-scoped view can take just its own rows. Absent on
	 * rows whose editor could not be determined.
	 */
	editor?: string;
}

/**
 * Splits one day's per-model efficiency counters into one row per editor, so
 * the Models tab can scope to an editor.
 *
 * Merging every row of a day reproduces the unsplit day exactly: the counters
 * are written per editor from the same sessions, and the day's task-category
 * tokens are apportioned by each editor's share of the day's model tokens, so
 * the shares sum back to 1. Returns an empty array when the day carries no
 * editor split, leaving the caller to ship the unsplit row.
 */
export function splitModelDayByEditor(day: DailyTokenStats): ModelDailyInput[] {
	const byEditor = day.editorModelEfficiency;
	if (!byEditor || Object.keys(byEditor).length === 0) { return []; }
	const editorTokens = new Map<string, number>();
	let dayTokens = 0;
	for (const [editor, efficiency] of Object.entries(byEditor)) {
		const tokens = Object.values(efficiency).reduce((sum, e) => sum + e.inputTokens + e.outputTokens, 0);
		editorTokens.set(editor, tokens);
		dayTokens += tokens;
	}
	const rows: ModelDailyInput[] = [];
	for (const [editor, efficiency] of Object.entries(byEditor)) {
		if (Object.keys(efficiency).length === 0) { continue; }
		const share = dayTokens > 0 ? (editorTokens.get(editor) ?? 0) / dayTokens : 0;
		const row: ModelDailyInput = { date: day.date, modelEfficiency: efficiency, editor };
		if (day.taskCategoryUsage && share > 0) {
			const scaled: { [category: string]: { tokens: number; sessions: number } } = {};
			for (const [category, usage] of Object.entries(day.taskCategoryUsage)) {
				scaled[category] = { tokens: usage.tokens * share, sessions: usage.sessions * share };
			}
			row.taskCategoryUsage = scaled;
		}
		rows.push(row);
	}
	return rows;
}

/**
 * Narrows day rows to one editor. Rows without an editor are unattributed
 * usage and are deliberately excluded rather than silently folded into
 * whichever editor is selected.
 */
export function selectModelDaysForEditor(days: ModelDailyInput[], editor?: string): ModelDailyInput[] {
	return editor ? days.filter(d => d.editor === editor) : days;
}

/**
 * Underlying model vendors present in `days`, alphabetically.
 *
 * This is the model's own provider ({@link getModelBillingProvider}), not
 * whoever bills for the call — a Claude model used through Copilot is an
 * Anthropic model on a GitHub Copilot bill, and conflating the two would make
 * the filter lie. The one place the two blur is a BYOK custom endpoint, which
 * that helper labels with the user's own provider group (e.g.
 * "Mistral (Custom)") because the call is served by, and billed by, that
 * endpoint; the filter surfaces that label verbatim rather than guessing at
 * the model behind it.
 */
export function listModelVendors(days: ModelDailyInput[]): string[] {
	const vendors = new Set<string>();
	for (const day of days) {
		for (const model of Object.keys(day.modelEfficiency ?? {})) { vendors.add(getModelBillingProvider(model)); }
	}
	return Array.from(vendors).sort((a, b) => a.localeCompare(b));
}

/** Keeps only the models served by `vendor`; no vendor means no narrowing. */
export function filterModelsByVendor<T extends { model: string }>(models: T[], vendor?: string): T[] {
	return vendor ? models.filter(m => getModelBillingProvider(m.model) === vendor) : models;
}

/**
 * Distributes a day's task-category tokens across the models active that day,
 * weighted by each model's share of the day's tokens. Task categories are
 * classified per session, not per model, so this is the closest attribution
 * available — it is used for context only, never to score a model.
 */
function accumulateTaskMix(day: ModelDailyInput, model: string, target: Map<string, number>): void {
	const categories = day.taskCategoryUsage;
	if (!categories || !day.modelEfficiency) { return; }
	const dayModelTokens = Object.values(day.modelEfficiency).reduce((sum, e) => sum + e.inputTokens + e.outputTokens, 0);
	if (dayModelTokens === 0) { return; }
	const entry = day.modelEfficiency[model];
	if (!entry) { return; }
	const share = (entry.inputTokens + entry.outputTokens) / dayModelTokens;
	for (const [category, usage] of Object.entries(categories)) {
		target.set(category, (target.get(category) ?? 0) + usage.tokens * share);
	}
}

function normalizeMix(raw: Map<string, number>): { [category: string]: number } {
	const total = [...raw.values()].reduce((a, b) => a + b, 0);
	const mix: { [category: string]: number } = {};
	if (total === 0) { return mix; }
	for (const [category, value] of raw) { mix[category] = value / total; }
	return mix;
}

/** Safe division: null when the denominator is zero or the gate is closed. */
function gatedRatio(numerator: number, denominator: number, gate = true): number | null {
	return gate && denominator > 0 ? numerator / denominator : null;
}

/**
 * Aggregates one model's daily efficiency entries across `days` into a single
 * comparable profile. Returns null when the model never appears in the window.
 */
export function computeModelPeriodMetrics(
	days: ModelDailyInput[],
	model: string,
	periodLabel: string,
	filter: ModelSessionFilter = UNFILTERED_MODEL_SESSIONS,
	/** Pooled outlier cutoff from {@link computeOutlierCutoffTokens}; sessions above it are excluded. */
	outlierCutoffTokens: number | null = null,
	costBasis: ModelCostBasis = 'provider',
): ModelPeriodMetrics | null {
	const entries = days.map(day => day.modelEfficiency?.[model]);
	if (!entries.some(Boolean)) { return null; }
	const taskMixRaw = new Map<string, number>();
	for (const day of days) { accumulateTaskMix(day, model, taskMixRaw); }

	const hasRecords = entries.some(entry => entry?.sessionRecords?.length);
	const needsRecords = !filter.includeMixedSessions || outlierCutoffTokens !== null;
	const filtering: ModelFilterOutcome = { applied: needsRecords && hasRecords, unavailable: needsRecords && !hasRecords, excludedMixed: 0, excludedOutliers: 0 };
	const totals = filtering.applied
		? totalsFromSessionRecords(entries, filter, outlierCutoffTokens, filtering)
		: totalsFromDayAggregates(model, entries);
	return finishPeriodMetrics(model, periodLabel, totals, taskMixRaw, filtering, costBasis);
}

function totalsFromDayAggregates(model: string, entries: (DailyModelEfficiencyEntry | undefined)[]): DailyModelEfficiencyEntry {
	const totals = createEmptyDailyModelEfficiencyEntry();
	for (const entry of entries) {
		if (entry) { mergeDailyModelEfficiency({ [model]: totals }, { [model]: entry }); }
	}
	return totals;
}

/** Sums the sessions that survive the filter, counting what it dropped into `outcome`. */
function totalsFromSessionRecords(
	entries: (DailyModelEfficiencyEntry | undefined)[],
	filter: ModelSessionFilter,
	outlierCutoffTokens: number | null,
	outcome: ModelFilterOutcome,
): DailyModelEfficiencyEntry {
	const totals = createEmptyDailyModelEfficiencyEntry();
	for (const rec of entries.flatMap(entry => entry?.sessionRecords ?? [])) {
		if (rec.mixed && !filter.includeMixedSessions) { outcome.excludedMixed++; }
		else if (outlierCutoffTokens !== null && rec.inputTokens + rec.outputTokens > outlierCutoffTokens) { outcome.excludedOutliers++; }
		else { addSessionRecord(totals, rec); }
	}
	return totals;
}

function addSessionRecord(totals: DailyModelEfficiencyEntry, rec: ModelSessionRecord): void {
	totals.sessions += 1;
	totals.sessionShare += rec.share;
	totals.calls += rec.calls;
	totals.editTurns += rec.editTurns;
	totals.oneShotEditTurns += rec.oneShotEditTurns;
	totals.retries += rec.retries;
	addRetryShare(totals, rec);
	totals.selfCorrections += rec.selfCorrections;
	totals.inputTokens += rec.inputTokens;
	totals.outputTokens += rec.outputTokens;
	totals.cachedReadTokens += rec.cachedReadTokens;
	if (rec.tokenOnly) {
		// Tokens booked without turns on this model: kept out of the per-turn ratios.
		totals.tokenOnlyInputTokens = (totals.tokenOnlyInputTokens ?? 0) + rec.inputTokens;
		totals.tokenOnlyOutputTokens = (totals.tokenOnlyOutputTokens ?? 0) + rec.outputTokens;
		totals.tokenOnlyCachedReadTokens = (totals.tokenOnlyCachedReadTokens ?? 0) + rec.cachedReadTokens;
	}
	totals.cost += rec.cost;
	if (rec.exactCost !== undefined) {
		totals.exactCost = (totals.exactCost ?? 0) + rec.exactCost;
		totals.exactCostSessions = (totals.exactCostSessions ?? 0) + 1;
	}
	if (rec.loc !== undefined) {
		totals.linesAdded += rec.loc;
		totals.locSessionShare = (totals.locSessionShare ?? 0) + rec.share;
		totals.locCost = (totals.locCost ?? 0) + rec.cost;
		if (rec.exactCost !== undefined) { totals.locExactCost = (totals.locExactCost ?? 0) + rec.exactCost; }
	}
	totals.applies += rec.applies;
	totals.codeBlocks += rec.codeBlocks;
	if (rec.activeDurationMs > 0) {
		totals.activeDurationMs += rec.activeDurationMs;
		totals.durationSessionShare += rec.share;
	}
	mergeTurnLatency(totals, rec);
}

/**
 * Which sessions the Models tab compares. Default: single-model sessions only,
 * with the heaviest 5% (by tokens, pooled across both sides) trimmed so a few
 * runaway sessions do not decide the verdict.
 */
export interface ModelSessionFilter {
	/** Keep sessions that mixed several models (their duration/LOC are token-share splits). */
	includeMixedSessions: boolean;
	/** Drop sessions above this percentile of session tokens. */
	outlierTrim: 'none' | 'p95' | 'p90';
}

export const DEFAULT_MODEL_SESSION_FILTER: ModelSessionFilter = { includeMixedSessions: false, outlierTrim: 'p95' };
/** No narrowing: the day aggregates are used as they are. */
export const UNFILTERED_MODEL_SESSIONS: ModelSessionFilter = { includeMixedSessions: true, outlierTrim: 'none' };

/** Minimum sessions before an outlier cutoff is computed: trimming a handful of sessions is just deleting data. */
const MIN_SESSIONS_FOR_OUTLIER_TRIM = 20;

/** What the session filter did to one side's data. */
export interface ModelFilterOutcome {
	/** True when per-session records were used to narrow the data. */
	applied: boolean;
	/** True when a filter was requested but the data carries no per-session records. */
	unavailable: boolean;
	excludedMixed: number;
	excludedOutliers: number;
}

/**
 * The session-token cutoff above which sessions count as outliers, pooled across
 * every side being compared so both are trimmed by the same yardstick. Null when
 * trimming is off or there are too few sessions to trim meaningfully.
 */
export function computeOutlierCutoffTokens(
	groups: { days: ModelDailyInput[]; model: string }[],
	filter: ModelSessionFilter,
): number | null {
	if (filter.outlierTrim === 'none') { return null; }
	const tokens: number[] = [];
	for (const { days, model } of groups) {
		for (const day of days) {
			for (const rec of day.modelEfficiency?.[model]?.sessionRecords ?? []) {
				if (rec.mixed && !filter.includeMixedSessions) { continue; }
				tokens.push(rec.inputTokens + rec.outputTokens);
			}
		}
	}
	if (tokens.length < MIN_SESSIONS_FOR_OUTLIER_TRIM) { return null; }
	tokens.sort((x, y) => x - y);
	const q = filter.outlierTrim === 'p90' ? 0.9 : 0.95;
	const pos = (tokens.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return tokens[lo] + (tokens[hi] - tokens[lo]) * (pos - lo);
}

/**
 * Lines coverage of one side. "Not measured" is null, never 0: only sessions whose adapter detects
 * edits contribute lines, and the cost per 1K lines uses the cost of those same sessions. Entries
 * written before coverage was tracked carry no coverage fields: lines > 0 there means the session
 * measured them, and all of that entry's cost is the matching cost.
 */
function periodLocCoverage(totals: DailyModelEfficiencyEntry, cost: number, costBasis: ModelCostBasis, exactCostAvailable: boolean): { loc: number | null; locSessionShare: number; locCost: number } {
	const legacy = totals.locSessionShare === undefined && totals.linesAdded + totals.linesRemoved > 0;
	const locSessionShare = legacy ? totals.sessionShare : totals.locSessionShare ?? 0;
	const loc = locSessionShare > 0 ? totals.linesAdded + totals.linesRemoved : null;
	if (legacy) { return { loc, locSessionShare, locCost: cost }; }
	const exact = exactCostAvailable ? totals.locExactCost ?? 0 : 0;
	return { loc, locSessionShare, locCost: costBasis === 'exact' ? exact : totals.locCost ?? 0 };
}

function finishPeriodMetrics(
	model: string,
	periodLabel: string,
	totals: DailyModelEfficiencyEntry,
	taskMixRaw: Map<string, number>,
	filtering: ModelFilterOutcome,
	costBasis: ModelCostBasis,
): ModelPeriodMetrics {
	const tokens = totals.inputTokens + totals.outputTokens;
	// Per-turn ratios must not see tokens that no turn of this model accounts for.
	const turn = turnTokenBasis(totals);
	const turnInput = turn.input;
	const turnCached = Math.min(turn.cachedRead, turnInput);
	const turnTokens = turn.input + turn.output;
	const cacheBroken = cacheContractViolated(totals);
	// Exact billing counts only when it covers every session on this side; a partial figure
	// would understate the cost, and mixing it with estimates would compare two bases.
	const exactCostAvailable = totals.sessions > 0 && (totals.exactCostSessions ?? 0) >= totals.sessions;
	const costUsable = costBasis === 'provider' || exactCostAvailable;
	const cost = costBasis === 'exact' ? (exactCostAvailable ? totals.exactCost ?? 0 : 0) : totals.cost;
	const { loc, locSessionShare, locCost } = periodLocCoverage(totals, cost, costBasis, exactCostAvailable);
	const enoughSessions = totals.sessionShare >= MIN_SESSION_SHARE_FOR_COMPARE;
	const enoughEdits = totals.editTurns >= MIN_EDIT_TURNS_FOR_COMPARE;

	return {
		model,
		displayName: getModelDisplayName(model),
		periodLabel,
		sessions: totals.sessions,
		sessionShare: totals.sessionShare,
		calls: totals.calls,
		editTurns: totals.editTurns,
		tokens,
		cost,
		costBasis,
		exactCostAvailable,
		loc,
		locSessionShare,
		costPerEditTurn: gatedRatio(cost, totals.editTurns, enoughEdits && costUsable),
		costPerSession: gatedRatio(cost, totals.sessionShare, enoughSessions && costUsable),
		costPerKloc: gatedRatio(locCost * 1000, loc ?? 0, enoughSessions && costUsable && loc !== null),
		dollarsPerMTokens: gatedRatio(cost * 1_000_000, tokens, costUsable),
		tokensPerEditTurn: gatedRatio(turnTokens, totals.editTurns, enoughEdits),
		tokensPerSession: gatedRatio(tokens, totals.sessionShare, enoughSessions),
		oneShotRate: gatedRatio(totals.oneShotEditTurns, totals.editTurns, enoughEdits),
		retryRate: gatedRatio(totals.retries, totals.editTurns, enoughEdits),
		retryShare: retryShareOf(totals, MIN_EDIT_TURNS_FOR_COMPARE),
		selfCorrectionRate: gatedRatio(totals.selfCorrections, totals.editTurns, enoughEdits),
		// A cache contract violation (cached > input) is reported as "no figure", never clamped.
		cacheReadShare: cacheBroken ? null : gatedRatio(totals.cachedReadTokens, totals.inputTokens),
		freshInputTokensPerCall: cacheBroken ? null : gatedRatio(Math.max(0, turnInput - turnCached), totals.calls),
		cachedInputTokensPerCall: cacheBroken ? null : gatedRatio(turnCached, totals.calls),
		cacheReadsReported: totals.cachedReadTokens > 0,
		activeMinutesPerSession: gatedRatio(totals.activeDurationMs / 60_000, totals.durationSessionShare),
		applyRate: gatedRatio(totals.applies, totals.codeBlocks),
		medianTurnSeconds: medianTurnSeconds(totals),
		outputTokensPerSecond: outputTokensPerSecond(totals),
		taskMix: normalizeMix(taskMixRaw),
		sampleSufficient: enoughSessions,
		editSampleSufficient: enoughEdits,
		filtering,
	};
}

/** A model that appears in the window, with the volume that decides whether it is worth comparing. */
export interface ComparableModel {
	model: string;
	displayName: string;
	sessions: number;
	sessionShare: number;
	editTurns: number;
	tokens: number;
	cost: number;
	/** True when the model clears the sample floor and can be compared meaningfully. */
	sampleSufficient: boolean;
}

/**
 * Lists the models present in `days`, most-used first, so the comparison UI can
 * populate its pickers and default to the two most-used comparable models.
 */
export function listComparableModels(days: ModelDailyInput[]): ComparableModel[] {
	const totals: DailyModelEfficiency = {};
	for (const day of days) { mergeDailyModelEfficiency(totals, day.modelEfficiency); }
	return Object.entries(totals)
		.map(([model, e]) => ({
			model,
			displayName: getModelDisplayName(model),
			sessions: e.sessions,
			sessionShare: e.sessionShare,
			editTurns: e.editTurns,
			tokens: e.inputTokens + e.outputTokens,
			cost: e.cost,
			sampleSufficient: e.sessionShare >= MIN_SESSION_SHARE_FOR_COMPARE,
		}))
		.sort((a, b) => b.tokens - a.tokens);
}

/** One bucket of one model's efficiency metrics, for the per-model drift chart. */
export interface ModelBucketPoint {
	/** First day of the bucket, YYYY-MM-DD. */
	bucketKey: string;
	label: string;
	metrics: ModelPeriodMetrics | null;
}

/** A weekly drift point — {@link ModelBucketPoint} plus the original `weekKey`. */
export interface ModelWeekPoint extends ModelBucketPoint {
	/** Monday of the week, YYYY-MM-DD. Same value as `bucketKey`. */
	weekKey: string;
}

/**
 * Builds a bucketed series of `model`'s efficiency profile, so a model's own
 * drift over time is visible. Buckets where the model was not used carry a null
 * profile (rendered as a gap, not a zero).
 */
export function buildModelBucketSeries(
	days: ModelDailyInput[],
	model: string,
	buckets: EfficiencyBucket[],
): ModelBucketPoint[] {
	const grouped: ModelDailyInput[][] = buckets.map(() => []);
	const byDay = indexBucketsByDay(buckets);
	for (const day of days) {
		const index = byDay.get(day.date);
		if (index !== undefined) { grouped[index].push(day); }
	}
	return buckets.map((bucket, i) => ({
		bucketKey: bucket.key,
		label: bucket.label,
		metrics: computeModelPeriodMetrics(grouped[i], model, bucket.label),
	}));
}

/**
 * Builds the weekly drift series across the default trend window — a thin
 * wrapper over {@link buildModelBucketSeries}.
 */
export function buildModelWeeklySeries(
	days: ModelDailyInput[],
	model: string,
	now: Date,
	weeks = DEFAULT_TREND_WEEKS,
): ModelWeekPoint[] {
	const start = getMondayOfWeek(now);
	start.setDate(start.getDate() - (weeks - 1) * 7);
	const range: EfficiencyRange = { id: 'custom', label: `Last ${weeks} weeks`, startKey: fmtKey(start), endKey: fmtKey(startOfDay(now)) };
	return buildModelBucketSeries(days, model, buildEfficiencyBuckets(range, 'weekly'))
		.map(point => ({ ...point, weekKey: point.bucketKey }));
}

/** Selectable comparison windows, shared by the extension and the Models tab. */
export type ModelCompareWindowId = 'last30' | 'prev30' | 'last90' | 'thisMonth' | 'lastMonth';

/** A resolved date window: inclusive `startKey`..`endKey` day keys plus a human label. */
export interface ModelCompareWindow {
	id: ModelCompareWindowId;
	label: string;
	/** Short, concrete date span (e.g. "Aug 8 – Sep 6") so windows with similar names are distinguishable. */
	rangeLabel: string;
	startKey: string;
	endKey: string;
}

/** Formats a short "Mon D – Mon D[, YYYY]" span; adds the year to the start when it differs from the end's year. */
function formatDateRangeLabel(startKey: string, endKey: string): string {
	const start = new Date(`${startKey}T00:00:00`);
	const end = new Date(`${endKey}T00:00:00`);
	const sameYear = start.getFullYear() === end.getFullYear();
	const startOpts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) };
	const startFmt = start.toLocaleDateString('en-US', startOpts);
	const endFmt = end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
	return `${startFmt} – ${endFmt}`;
}

/** Resolves a window id into concrete date bounds relative to `now`. */
export function resolveModelCompareWindow(id: ModelCompareWindowId, now: Date): ModelCompareWindow {
	const monthLabel = (d: Date): string => d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
	const dayOffset = (days: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
	const build = (label: string, startKey: string, endKey: string): ModelCompareWindow =>
		({ id, label, rangeLabel: formatDateRangeLabel(startKey, endKey), startKey, endKey });
	switch (id) {
		case 'last30':
			return build('Last 30 days', fmtKey(dayOffset(29)), fmtKey(now));
		case 'prev30':
			return build('Previous 30 days', fmtKey(dayOffset(59)), fmtKey(dayOffset(30)));
		case 'last90':
			return build('Last 90 days', fmtKey(dayOffset(89)), fmtKey(now));
		case 'thisMonth': {
			const start = new Date(now.getFullYear(), now.getMonth(), 1);
			return build(monthLabel(start), fmtKey(start), fmtKey(now));
		}
		case 'lastMonth': {
			const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
			const end = new Date(now.getFullYear(), now.getMonth(), 0);
			return build(monthLabel(start), fmtKey(start), fmtKey(end));
		}
	}
}

/** Filters `days` down to the resolved window (inclusive on both ends). */
export function selectDaysInWindow(days: ModelDailyInput[], window: ModelCompareWindow): ModelDailyInput[] {
	return days.filter(d => d.date >= window.startKey && d.date <= window.endKey);
}

/** Whether any per-model efficiency data exists inside the resolved window — used to hide/disable empty windows in the picker. */
export function windowHasModelData(days: ModelDailyInput[], window: ModelCompareWindow): boolean {
	return selectDaysInWindow(days, window).some(d => d.modelEfficiency && Object.keys(d.modelEfficiency).length > 0);
}

/** Which two sides the Models tab is comparing. */
export type ModelCompareMode = 'models' | 'periods' | 'harnesses';

/** The Models tab's current picker state, in the shape the webview keeps it. */
export interface ModelCompareSelection {
	mode: ModelCompareMode;
	modelA: string;
	modelB: string;
	/** The shared window, used by `models` mode. */
	window: ModelCompareWindowId;
	/** The baseline window, used by `periods` mode. */
	windowA: ModelCompareWindowId;
	/** The compared-with window, used by `periods` mode. */
	windowB: ModelCompareWindowId;
	/** Harness (editor label) of side A, used by `harnesses` mode. */
	editorA?: string;
	/** Harness (editor label) of side B, used by `harnesses` mode. */
	editorB?: string;
}

/**
 * Harnesses (editor labels) that have per-model data in `days`, most-used
 * first (by token volume), then alphabetically. Rows without an editor are
 * unattributed and never offered as a harness.
 */
export function listModelHarnesses(days: ModelDailyInput[]): string[] {
	const tokens = new Map<string, number>();
	for (const day of days) {
		if (!day.editor || !day.modelEfficiency) { continue; }
		let total = tokens.get(day.editor) ?? 0;
		for (const e of Object.values(day.modelEfficiency)) { total += e.inputTokens + e.outputTokens; }
		tokens.set(day.editor, total);
	}
	return [...tokens.keys()].sort((a, b) => (tokens.get(b) ?? 0) - (tokens.get(a) ?? 0) || a.localeCompare(b));
}

/**
 * "One model, two harnesses": the same model's profile in `editorA` against
 * `editorB` over one window. Each side is the model's exact per-editor rows
 * (rows with no editor are excluded from both), and the result goes through
 * {@link compareModels}, so the same sample floors and noise gate apply.
 * `periodLabel` carries the harness name so the table and verdict read
 * "<model> (<harness>)". Returns null when either side has no data.
 */
export function compareModelAcrossHarnesses(
	days: ModelDailyInput[],
	model: string,
	editorA: string,
	editorB: string,
	window: ModelCompareWindow,
	filter: ModelSessionFilter = UNFILTERED_MODEL_SESSIONS,
	costBasis: ModelCostBasis = 'provider',
): ModelComparison | null {
	const inWindow = selectDaysInWindow(days, window);
	const daysA = selectModelDaysForEditor(inWindow, editorA);
	const daysB = selectModelDaysForEditor(inWindow, editorB);
	const cutoff = computeOutlierCutoffTokens([{ days: daysA, model }, { days: daysB, model }], filter);
	const a = computeModelPeriodMetrics(daysA, model, editorA, filter, cutoff, costBasis);
	const b = computeModelPeriodMetrics(daysB, model, editorB, filter, cutoff, costBasis);
	return a && b ? compareModels(a, b) : null;
}

// ---------------------------------------------------------------------------
// Harness comparison (Efficiency › Compare)
// ---------------------------------------------------------------------------

/** Turns a harness needs before its per-turn ratios are shown; below it they are null ("—"). */
export const MIN_HARNESS_TURNS = 20;
/** Edit turns a harness needs before its edit-based ratios are shown. */
export const MIN_HARNESS_EDIT_TURNS = 10;
/** Sessions a harness needs before its skill usage ratios are shown. */
export const MIN_HARNESS_SESSIONS = 5;
/** Tool calls with an explicit success/failure verdict needed before a failure rate is shown. */
export const MIN_HARNESS_TOOL_VERDICTS = 20;

/** Whether rows are single editors or whole kinds of harness (CLI / IDE / desktop app). */
export type HarnessScope = 'editor' | 'kind';

/** The Compare tab's picker state. */
export interface HarnessCompareSelection {
	scope: HarnessScope;
	window: ModelCompareWindowId;
}

/** Skill usage of one harness, from the per-session behaviour samples. Detection counts, not proof of use. */
export interface HarnessSkillStats {
	sessions: number;
	sessionsWithSkill: number;
	/** Share of sessions that used a skill; null below {@link MIN_HARNESS_SESSIONS}. */
	skillSessionShare: number | null;
	skillCalls: number;
	/** Skill calls per 100 turns; null below the session floor or without turns. */
	skillCallsPer100Turns: number | null;
	distinctSkills: number;
	/** False when no skill call was detected at all: the adapter may not detect skills, so 0 is not "never used". */
	detected: boolean;
}

/** One row of the comparison: an editor, or a kind of harness rolled up from its editors. */
export interface HarnessRow {
	/** The editor label (scope `editor`) or the {@link HarnessKind} (scope `kind`). */
	id: string;
	kind: HarnessKind;
	/** Editors folded into this row (one for an editor row). */
	editors: string[];
	sessions: number;
	turns: number;
	editTurns: number;
	cost: number;
	costPerTurn: number | null;
	/** Lines changed over the editors that measure them; null when none does ("Not measured", never 0). */
	linesChanged: number | null;
	/** Cost per 1,000 changed lines: the measuring sessions' cost over their lines; null when nothing measured or no lines changed. */
	costPer1kLines: number | null;
	/** Why `costPer1kLines` is null: no editor measured lines (`not-measured`) or they measured 0 lines (`no-lines`). */
	costPer1kLinesGap: 'not-measured' | 'no-lines' | null;
	/** Editors whose lines (and cost) feed `costPer1kLines`. */
	linesMeasuredBy: string[];
	/** Editors of this row that record no lines and are therefore left out of `costPer1kLines`. */
	linesNotMeasuredBy: string[];
	costPerOneShotEdit: number | null;
	oneShotRate: number | null;
	/** Retries per edit turn, as a ratio (it can exceed 1); not a share. */
	retriesPerEditTurn: number | null;
	freshInputPerTurn: number | null;
	cacheReadShare: number | null;
	toolCallsPerTurn: number | null;
	/** Failed share of tool calls that carried an explicit verdict; null when not recorded or below the floor. */
	toolFailureRate: number | null;
	/** Tool calls with an explicit verdict behind `toolFailureRate`. */
	toolVerdicts: number;
	/** Share of tokens per task category (0..1), for the task-mix warning. */
	taskMix: { [category: string]: number };
	turnSampleSufficient: boolean;
	editSampleSufficient: boolean;
	/** True when the harness booked tokens but no turns, so per-turn ratios have no basis. */
	tokensWithoutTurns: boolean;
	/** True when an adapter booked more cache reads than input; cache figures are then null. */
	cacheContractViolated: boolean;
	/** Skill usage; null when the window holds no sessions for this harness. */
	skills: HarnessSkillStats | null;
}

export interface HarnessComparison {
	window: ModelCompareWindow;
	scope: HarnessScope;
	/** Rows with data, highest cost first. */
	rows: HarnessRow[];
	/** True when two rows with enough turns differ in task mix by more than the divergence threshold. */
	taskMixDiverges: boolean;
	/** True when the window starts before the session-derived behaviour window, so skill/tool columns are partial. */
	behaviorGap: boolean;
}

interface HarnessEditorTotals {
	editor: string;
	entry: DailyModelEfficiencyEntry;
	taskTokens: Map<string, number>;
}

function harnessEditorTotals(days: ModelDailyInput[]): HarnessEditorTotals[] {
	const byEditor = new Map<string, HarnessEditorTotals>();
	for (const day of days) {
		if (!day.editor || !day.modelEfficiency) { continue; }
		let totals = byEditor.get(day.editor);
		if (!totals) {
			totals = { editor: day.editor, entry: createEmptyDailyModelEfficiencyEntry(), taskTokens: new Map() };
			byEditor.set(day.editor, totals);
		}
		for (const [model, e] of Object.entries(day.modelEfficiency)) {
			mergeDailyModelEfficiency({ [model]: totals.entry }, { [model]: e });
		}
		for (const [category, usage] of Object.entries(day.taskCategoryUsage ?? {})) {
			totals.taskTokens.set(category, (totals.taskTokens.get(category) ?? 0) + usage.tokens);
		}
	}
	return [...byEditor.values()].filter(t => t.entry.inputTokens + t.entry.outputTokens > 0);
}

/**
 * An editor measures lines when at least one of its sessions in the window did, the rule the
 * Models tab uses. A measured 0 is a measurement; entries without `locSessionShare` (not measured,
 * or cached before lines became nullable) are not.
 */
function editorMeasuresLines(t: HarnessEditorTotals): boolean {
	return (t.entry.locSessionShare ?? 0) > 0;
}

function harnessSkillStats(sessions: EfficiencySessionInput[]): HarnessSkillStats | null {
	if (sessions.length === 0) { return null; }
	let withSkill = 0, calls = 0, interactions = 0;
	const names = new Set<string>();
	for (const s of sessions) {
		interactions += s.interactions ?? 0;
		const entries = Object.entries(s.skillCalls ?? {}).filter(([, n]) => n > 0);
		if (entries.length === 0) { continue; }
		withSkill++;
		for (const [name, n] of entries) { calls += n; names.add(name); }
	}
	const enough = sessions.length >= MIN_HARNESS_SESSIONS;
	return {
		sessions: sessions.length,
		sessionsWithSkill: withSkill,
		skillSessionShare: enough ? withSkill / sessions.length : null,
		skillCalls: calls,
		skillCallsPer100Turns: enough && interactions > 0 ? (calls / interactions) * 100 : null,
		distinctSkills: names.size,
		detected: calls > 0,
	};
}

function harnessToolVerdicts(sessions: EfficiencySessionInput[]): { verdicts: number; failures: number } {
	let verdicts = 0, failures = 0;
	for (const s of sessions) { verdicts += s.toolsWithVerdict ?? 0; failures += s.toolFailures ?? 0; }
	return { verdicts, failures };
}

/** True when any two rows that cleared the turn floor differ by more than the threshold in some task category's share. */
function harnessTaskMixDiverges(rows: HarnessRow[]): boolean {
	const comparable = rows.filter(r => r.turnSampleSufficient && Object.keys(r.taskMix).length > 0);
	for (let i = 0; i < comparable.length; i++) {
		for (let j = i + 1; j < comparable.length; j++) {
			const categories = new Set([...Object.keys(comparable[i].taskMix), ...Object.keys(comparable[j].taskMix)]);
			for (const c of categories) {
				if (Math.abs((comparable[i].taskMix[c] ?? 0) - (comparable[j].taskMix[c] ?? 0)) > TASK_MIX_DIVERGENCE_THRESHOLD) { return true; }
			}
		}
	}
	return false;
}

type HarnessLines = Pick<HarnessRow, 'linesChanged' | 'costPer1kLines' | 'costPer1kLinesGap' | 'linesMeasuredBy' | 'linesNotMeasuredBy'>;

/** Lines and cost per line over the sessions that measured lines; null (not measured) when none did. */
function harnessLines(members: HarnessEditorTotals[]): HarnessLines {
	const measuring = members.filter(editorMeasuresLines);
	const linesChanged = measuring.reduce((s, m) => s + m.entry.linesAdded + m.entry.linesRemoved, 0);
	// Only the cost of sessions that measured lines: unmeasured sessions' spend has no lines to divide by.
	const measuredCost = measuring.reduce((s, m) => s + (m.entry.locCost ?? 0), 0);
	const gap = measuring.length === 0 ? 'not-measured' : linesChanged === 0 ? 'no-lines' : null;
	return {
		linesChanged: measuring.length > 0 ? linesChanged : null,
		costPer1kLines: linesChanged > 0 && measuredCost > 0 ? (measuredCost / linesChanged) * 1000 : null,
		costPer1kLinesGap: gap,
		linesMeasuredBy: measuring.map(m => m.editor).sort(),
		linesNotMeasuredBy: members.filter(m => !editorMeasuresLines(m)).map(m => m.editor).sort(),
	};
}

function buildHarnessRow(id: string, kind: HarnessKind, members: HarnessEditorTotals[], sessions: EfficiencySessionInput[]): HarnessRow {
	const total = createEmptyDailyModelEfficiencyEntry();
	const taskRaw = new Map<string, number>();
	for (const m of members) {
		mergeDailyModelEfficiency({ all: total }, { all: m.entry });
		for (const [c, t] of m.taskTokens) { taskRaw.set(c, (taskRaw.get(c) ?? 0) + t); }
	}
	const rates = deriveModelEfficiencyRates(total);
	const lines = harnessLines(members);
	const turnOk = total.calls >= MIN_HARNESS_TURNS;
	const editOk = total.editTurns >= MIN_HARNESS_EDIT_TURNS;
	const tools = harnessToolVerdicts(sessions);
	return {
		id, kind,
		editors: members.map(m => m.editor).sort(),
		sessions: Math.round(total.sessionShare),
		turns: total.calls,
		editTurns: total.editTurns,
		cost: total.cost,
		costPerTurn: turnOk ? rates.costPerCall : null,
		...lines,
		costPerOneShotEdit: editOk && total.oneShotEditTurns > 0 ? total.cost / total.oneShotEditTurns : null,
		oneShotRate: editOk ? rates.oneShotRate : null,
		retriesPerEditTurn: editOk ? rates.retryRate : null,
		freshInputPerTurn: turnOk ? rates.freshInputTokensPerCall : null,
		cacheReadShare: turnOk ? rates.cacheHitRate : null,
		toolCallsPerTurn: turnOk ? rates.toolCallsPerCall : null,
		toolFailureRate: tools.verdicts >= MIN_HARNESS_TOOL_VERDICTS ? tools.failures / tools.verdicts : null,
		toolVerdicts: tools.verdicts,
		taskMix: normalizeMix(taskRaw),
		turnSampleSufficient: turnOk,
		editSampleSufficient: editOk,
		tokensWithoutTurns: total.calls === 0 && total.inputTokens + total.outputTokens > 0,
		cacheContractViolated: rates.cacheContractViolated,
		skills: harnessSkillStats(sessions),
	};
}

/**
 * The Compare tab: efficiency indicators per editor, or per kind of harness, over one window.
 *
 * Headline indicators are cost per turn and cost per 1K changed lines, read together.
 * Lines are nullable by contract: an editor that records none is "not measured" (null),
 * never 0, and a kind row's cost per line divides only the measuring editors' cost by
 * their lines (`linesMeasuredBy` / `linesNotMeasuredBy` say which). Every ratio is null
 * below its sample floor. Skill and tool columns come from `sessions` (the behaviour
 * samples), which cover a shorter span than the daily rows: `behaviorGap` flags that.
 * Rows without an editor are unattributed and excluded.
 */
export function compareHarnesses(
	days: ModelDailyInput[],
	sessions: EfficiencySessionInput[],
	selection: HarnessCompareSelection,
	now: Date,
	behaviorWindowDays?: number,
): HarnessComparison {
	const window = resolveModelCompareWindow(selection.window, now);
	const editors = harnessEditorTotals(selectDaysInWindow(days, window));
	const inWindow = sessions.filter(s => s.editor && s.dayKey >= window.startKey && s.dayKey <= window.endKey);
	const sessionsOf = (names: Set<string>): EfficiencySessionInput[] => inWindow.filter(s => names.has(s.editor as string));
	let rows: HarnessRow[];
	if (selection.scope === 'kind') {
		const byKind = new Map<HarnessKind, HarnessEditorTotals[]>();
		for (const t of editors) {
			const kind = getHarnessKind(t.editor);
			byKind.set(kind, [...(byKind.get(kind) ?? []), t]);
		}
		rows = [...byKind].map(([kind, members]) => buildHarnessRow(kind, kind, members, sessionsOf(new Set(members.map(m => m.editor)))));
	} else {
		rows = editors.map(t => buildHarnessRow(t.editor, getHarnessKind(t.editor), [t], sessionsOf(new Set([t.editor]))));
	}
	rows.sort((a, b) => b.cost - a.cost || a.id.localeCompare(b.id));
	const behaviorStart = behaviorWindowDays === undefined ? null : fmtKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - behaviorWindowDays));
	return {
		window,
		scope: selection.scope,
		rows,
		taskMixDiverges: harnessTaskMixDiverges(rows),
		behaviorGap: behaviorStart !== null && window.startKey < behaviorStart,
	};
}

/** The models that appear at all in `days` — key presence only, no aggregation. */
function modelsPresent(days: ModelDailyInput[]): Set<string> {
	const seen = new Set<string>();
	for (const day of days) {
		for (const model of Object.keys(day.modelEfficiency ?? {})) { seen.add(model); }
	}
	return seen;
}

/** Deduplicates day entries by identity, so overlapping windows are not counted twice. */
function uniqueDays(...groups: ModelDailyInput[][]): ModelDailyInput[] {
	return [...new Set(groups.flat())];
}

/**
 * Lists the models the *active* window(s) can actually compare, so the pickers
 * never offer a selection that is guaranteed to render an empty side.
 *
 * In `models` mode that is every model present in the shared window. In
 * `periods` mode it is only the models present in *both* windows — a model used
 * in just one of them has no second side to compare against. Volume ordering
 * and the sample floor are computed over the same window(s), never over the
 * full payload, so "low sample" reflects what is being compared.
 */
export function listEligibleModels(
	days: ModelDailyInput[],
	selection: ModelCompareSelection,
	now: Date,
	vendor?: string,
): ComparableModel[] {
	return filterModelsByVendor(listWindowEligibleModels(days, selection, now), vendor);
}

/** The window's rows narrowed to the two harnesses of a `harnesses` selection. */
function harnessSideDays(days: ModelDailyInput[], selection: ModelCompareSelection, now: Date): { daysA: ModelDailyInput[]; daysB: ModelDailyInput[] } {
	const inWindow = selectDaysInWindow(days, resolveModelCompareWindow(selection.window, now));
	return {
		daysA: selection.editorA ? selectModelDaysForEditor(inWindow, selection.editorA) : [],
		daysB: selection.editorB ? selectModelDaysForEditor(inWindow, selection.editorB) : [],
	};
}

function listWindowEligibleModels(
	days: ModelDailyInput[],
	selection: ModelCompareSelection,
	now: Date,
): ComparableModel[] {
	if (selection.mode === 'harnesses') {
		// Only models used in both harnesses have a second side to compare against.
		const { daysA, daysB } = harnessSideDays(days, selection, now);
		const inA = modelsPresent(daysA);
		const inB = modelsPresent(daysB);
		return listComparableModels(uniqueDays(daysA, daysB)).filter(m => inA.has(m.model) && inB.has(m.model));
	}
	if (selection.mode === 'periods') {
		const daysA = selectDaysInWindow(days, resolveModelCompareWindow(selection.windowA, now));
		const daysB = selectDaysInWindow(days, resolveModelCompareWindow(selection.windowB, now));
		// Membership only needs the model keys, so it is a cheap scan — the full
		// per-model aggregate is computed once, over the union.
		const inA = modelsPresent(daysA);
		const inB = modelsPresent(daysB);
		return listComparableModels(uniqueDays(daysA, daysB)).filter(m => inA.has(m.model) && inB.has(m.model));
	}
	return listComparableModels(selectDaysInWindow(days, resolveModelCompareWindow(selection.window, now)));
}

/**
 * Brings a stale selection back to something the active window(s) can compare.
 *
 * Selections survive mode and window changes, so a model picked from a wider
 * slice of history — or a Model B that is still valid but now equals Model A —
 * would otherwise leave a side permanently empty. A model the user picked that
 * is still eligible is always kept, even when it is below the sample floor;
 * only *defaults* prefer the models that clear it. Returns empty model ids when
 * the window(s) hold nothing eligible, which is the caller's cue to render its
 * empty state. `vendor` narrows the eligible set to one model provider.
 */
export function reconcileModelSelection(
	days: ModelDailyInput[],
	selection: ModelCompareSelection,
	now: Date,
	vendor?: string,
	/** The active session filter; when given, a defaulted harness pair must clear the sample floor under it. */
	filter?: ModelSessionFilter,
): ModelCompareSelection {
	if (selection.mode === 'harnesses') { selection = reconcileHarnessEditors(days, selection, now, filter); }
	const eligible = listEligibleModels(days, selection, now, vendor);
	const eligibleIds = new Set(eligible.map(m => m.model));
	// Defaults come off this pool: every model that clears the sample floor
	// first, then the rest, each group still most-used first. A stable partition
	// rather than an either/or, so a high-token low-sample model cannot outrank a
	// model with a trustworthy sample when only one side can be filled from it.
	const pool = [...eligible.filter(m => m.sampleSufficient), ...eligible.filter(m => !m.sampleSufficient)];
	const firstOther = (exclude?: string): string => pool.find(m => m.model !== exclude)?.model ?? '';

	// Replacing Model A must not eat an eligible Model B: that would move the
	// user's pick onto the other side and then displace it. Take the next model
	// instead, and only fall back to B when there is nothing else in the window.
	const heldB = selection.mode === 'models' && eligibleIds.has(selection.modelB) ? selection.modelB : undefined;
	const modelA = eligibleIds.has(selection.modelA) ? selection.modelA : (firstOther(heldB) || firstOther());
	// `periods` mode compares one model against itself across two windows, so it
	// leaves Model B untouched — it is reconciled again on the way back to `models`.
	// `harnesses` mode likewise compares one model, so Model B is left alone.
	if (selection.mode !== 'models') { return { ...selection, modelA }; }
	const keepB = eligibleIds.has(selection.modelB) && selection.modelB !== modelA;
	return { ...selection, modelA, modelB: keepB ? selection.modelB : firstOther(modelA) };
}

/** Picks a harness pair: `held` keeps its slot, its partner prefers a shared model; with no held side the first model-sharing pair wins. */
function pickHarnessPair(
	harnesses: string[],
	sharesModel: (x: string, y: string) => boolean,
	held?: { editor: string; slot: 'a' | 'b' },
): [string, string] | undefined {
	const partnerFor = (x: string): string | undefined => harnesses.find(h => h !== x && sharesModel(x, h)) ?? harnesses.find(h => h !== x);
	const first = held?.editor ?? harnesses.find(x => harnesses.some(h => h !== x && sharesModel(x, h))) ?? harnesses[0];
	const second = first === undefined ? undefined : partnerFor(first);
	if (first === undefined || second === undefined) { return undefined; }
	return held?.slot === 'b' ? [second, first] : [first, second];
}

/** True when `editor` has at least {@link MIN_SESSION_SHARE_FOR_COMPARE} session equivalents of `model` once `filter` is applied. */
function harnessSideClearsFloor(inWindow: ModelDailyInput[], model: string, editor: string, other: string, filter: ModelSessionFilter): boolean {
	const daysA = selectModelDaysForEditor(inWindow, editor);
	const daysB = selectModelDaysForEditor(inWindow, other);
	const cutoff = computeOutlierCutoffTokens([{ days: daysA, model }, { days: daysB, model }], filter);
	const metrics = computeModelPeriodMetrics(daysA, model, editor, filter, cutoff);
	return !!metrics && metrics.sessionShare >= MIN_SESSION_SHARE_FOR_COMPARE;
}

/**
 * First (model, pair) where both harnesses clear the sample floor for the model after the
 * session filters. The selected model is tried first, then the most-used models; `held` keeps its slot.
 */
function findQualifyingHarnessPair(
	inWindow: ModelDailyInput[],
	harnesses: string[],
	selection: ModelCompareSelection,
	filter: ModelSessionFilter,
	held?: { editor: string; slot: 'a' | 'b' },
): { model: string; pair: [string, string] } | undefined {
	const models = [...new Set([selection.modelA, ...listComparableModels(inWindow).map(m => m.model)].filter(Boolean))];
	for (const model of models) {
		const firsts = held ? [held.editor] : harnesses;
		for (const x of firsts) {
			const partner = harnesses.find(h => h !== x && harnessSideClearsFloor(inWindow, model, x, h, filter) && harnessSideClearsFloor(inWindow, model, h, x, filter));
			if (partner) {
				return { model, pair: held?.slot === 'b' ? [partner, x] : [x, partner] };
			}
		}
	}
	return undefined;
}

/**
 * Keeps the two harness pickers on distinct harnesses that have data in the
 * window. A stale or missing pick is replaced by the first pair (most-used
 * first) where both sides clear the sample floor for the model after `filter`;
 * with no such pair (or no filter) it falls back to the first pair that shares a
 * model, then the two most-used harnesses, and the view reports the thin data.
 */
function reconcileHarnessEditors(days: ModelDailyInput[], selection: ModelCompareSelection, now: Date, filter?: ModelSessionFilter): ModelCompareSelection {
	const inWindow = selectDaysInWindow(days, resolveModelCompareWindow(selection.window, now));
	const harnesses = listModelHarnesses(inWindow);
	const valid = (e?: string): e is string => !!e && harnesses.includes(e);
	if (valid(selection.editorA) && valid(selection.editorB) && selection.editorA !== selection.editorB) { return selection; }
	const modelsOf = (editor: string): Set<string> => modelsPresent(selectModelDaysForEditor(inWindow, editor));
	const sharesModel = (x: string, y: string): boolean => { const mx = modelsOf(x); return [...modelsOf(y)].some(m => mx.has(m)); };
	const held = valid(selection.editorA) ? { editor: selection.editorA, slot: 'a' as const }
		: valid(selection.editorB) ? { editor: selection.editorB, slot: 'b' as const } : undefined;
	const qualifying = filter ? findQualifyingHarnessPair(inWindow, harnesses, selection, filter, held) : undefined;
	if (qualifying) { return { ...selection, modelA: qualifying.model, editorA: qualifying.pair[0], editorB: qualifying.pair[1] }; }
	const pair = pickHarnessPair(harnesses, sharesModel, held);
	return pair ? { ...selection, editorA: pair[0], editorB: pair[1] } : { ...selection, editorA: '', editorB: '' };
}

export type ModelComparisonMetricId =	| 'cost-per-edit-turn' | 'cost-per-session' | 'cost-per-kloc' | 'dollars-per-mtokens'
	| 'tokens-per-edit-turn' | 'tokens-per-session' | 'one-shot-rate' | 'retry-share' | 'retries-per-edit-turn'
	| 'self-correction-rate' | 'cache-read-share' | 'fresh-input-per-call' | 'cached-input-per-call' | 'active-minutes-per-session' | 'median-turn-seconds' | 'output-tokens-per-second' | 'apply-rate';

/** One metric compared head-to-head between two sides. */
export interface ModelComparisonRow {
	id: ModelComparisonMetricId;
	label: string;
	/** What the metric means, and why its direction matters. */
	description: string;
	a: number | null;
	b: number | null;
	unit: DeltaUnit;
	goodDirection: 'up' | 'down';
	/** Percent difference of side B vs. side A; null when either side is missing. */
	deltaPct: number | null;
	/** Which side is better; 'tie' inside the noise band, null when not computable. */
	winner: 'a' | 'b' | 'tie' | null;
	/** True when both sides cleared the sample floor and the gap is outside the noise band. */
	significant: boolean;
}

/**
 * Head-to-head comparison of two efficiency profiles. Both "model A vs model B
 * over the same window" and "one model, this period vs. last period" produce
 * this same shape — the caller decides what the two sides mean.
 */
export interface ModelComparison {
	a: ModelPeriodMetrics;
	b: ModelPeriodMetrics;
	rows: ModelComparisonRow[];
	/** Reasons to distrust the comparison (small samples, diverging task mix, …). */
	caveats: string[];
	/** Net verdict across the significant rows; null when nothing is significant. */
	verdict: { winner: 'a' | 'b' | 'tie'; wins: { a: number; b: number } } | null;
}

/** Metrics measured on both sides below which a comparison says "not enough data" instead of a verdict. */
export const MIN_COMPARABLE_METRICS = 3;

/**
 * What a comparison can honestly say: how many metrics exist on both sides, whether that is
 * enough for a verdict, and which sides have no sessions left after the session filters.
 */
export function describeComparisonData(cmp: ModelComparison): { comparableMetrics: number; enough: boolean; emptySides: ('a' | 'b')[]; belowFloor: boolean } {
	const comparableMetrics = cmp.rows.filter(r => r.a !== null && r.b !== null).length;
	const emptySides: ('a' | 'b')[] = [];
	if (cmp.a.sessions === 0) { emptySides.push('a'); }
	if (cmp.b.sessions === 0) { emptySides.push('b'); }
	return {
		comparableMetrics,
		enough: comparableMetrics >= MIN_COMPARABLE_METRICS && emptySides.length === 0,
		emptySides,
		belowFloor: cmp.a.sessionShare < MIN_SESSION_SHARE_FOR_COMPARE || cmp.b.sessionShare < MIN_SESSION_SHARE_FOR_COMPARE,
	};
}

type ComparisonOutcome = Pick<ModelComparisonRow, 'deltaPct' | 'winner' | 'significant'>;

/** Outcome when both sides have a value: percent delta vs. the larger magnitude, then a winner outside the noise band. */
function compareBothValues(a: number, b: number, goodDirection: 'up' | 'down'): ComparisonOutcome {
	const baseline = Math.max(Math.abs(a), Math.abs(b));
	if (baseline === 0) { return { deltaPct: 0, winner: 'tie', significant: false }; }
	const deltaPct = ((b - a) / baseline) * 100;
	if (Math.abs(deltaPct) < COMPARE_NOISE_PCT) { return { deltaPct, winner: 'tie', significant: false }; }
	const bIsBetter = goodDirection === 'down' ? b < a : b > a;
	return { deltaPct, winner: bIsBetter ? 'b' : 'a', significant: true };
}

function comparisonRow(
	id: ModelComparisonMetricId,
	label: string,
	description: string,
	a: number | null,
	b: number | null,
	unit: DeltaUnit,
	goodDirection: 'up' | 'down',
): ModelComparisonRow {
	const { deltaPct, winner, significant }: ComparisonOutcome = a !== null && b !== null
		? compareBothValues(a, b, goodDirection)
		: { deltaPct: null, winner: null, significant: false };
	return { id, label, description, a, b, unit, goodDirection, deltaPct, winner, significant };
}

/** Total divergence between two task mixes, in share points (0 = identical, 1 = disjoint). */
function taskMixDivergence(a: { [c: string]: number }, b: { [c: string]: number }): number {
	const categories = new Set([...Object.keys(a), ...Object.keys(b)]);
	let divergence = 0;
	for (const c of categories) { divergence += Math.abs((a[c] ?? 0) - (b[c] ?? 0)); }
	return divergence / 2;
}

function locCoverageCaveat(side: ModelPeriodMetrics): string | null {
	if (side.sessionShare <= 0) { return null; }
	if (side.locSessionShare <= 0) {
		return `${side.displayName} (${side.periodLabel}) has no sessions from an editor that records lines changed, so its cost per 1000 lines is not measured (shown as “—”, not 0).`;
	}
	if (side.locSessionShare < side.sessionShare - 1e-9) {
		return `Cost per 1000 lines for ${side.displayName} (${side.periodLabel}) covers ${side.locSessionShare.toFixed(1)} of ${side.sessionShare.toFixed(1)} session equivalents: only editors that record lines changed are included.`;
	}
	return null;
}

function buildCaveats(a: ModelPeriodMetrics, b: ModelPeriodMetrics): string[] {
	const caveats: string[] = [];
	for (const side of [a, b]) {
		if (side.costBasis === 'exact' && !side.exactCostAvailable) {
			caveats.push(`${side.displayName} (${side.periodLabel}) has no exact Copilot billing for all of its sessions, so its cost rows show “—” on the exact-billing basis rather than mixing in estimates.`);
		}
		const locCaveat = locCoverageCaveat(side);
		if (locCaveat) { caveats.push(locCaveat); }
		if (!side.sampleSufficient) {
			caveats.push(`${side.displayName} (${side.periodLabel}) has only ${side.sessionShare.toFixed(1)} session equivalents — below the ${MIN_SESSION_SHARE_FOR_COMPARE} needed for reliable per-session ratios.`);
		}
		if (!side.editSampleSufficient) {
			caveats.push(`${side.displayName} (${side.periodLabel}) has only ${side.editTurns} edit turns — below the ${MIN_EDIT_TURNS_FOR_COMPARE} needed for reliable retry and one-shot rates.`);
		}
	}
	const divergence = taskMixDivergence(a.taskMix, b.taskMix);
	if (divergence >= TASK_MIX_DIVERGENCE_THRESHOLD) {
		caveats.push(`The two sides did different kinds of work (${Math.round(divergence * 100)}% task-mix difference), so part of the gap may reflect the tasks rather than the models.`);
	}
	const blind = [a, b].filter(side => !side.cacheReadsReported && side.calls > 0);
	if (blind.length > 0) {
		caveats.push(`${blind.map(side => `${side.displayName} (${side.periodLabel})`).join(' and ')} reported no prompt-cache reads, so its fresh input tokens are an upper bound: any cached context is counted as fresh.`);
	}
	if (a.filtering.unavailable || b.filtering.unavailable) { caveats.push(FILTER_UNAVAILABLE_CAVEAT); }
	if (a.sessions > a.sessionShare * 1.5 || b.sessions > b.sessionShare * 1.5) {
		caveats.push('Much of this usage comes from sessions that mixed several models; duration and lines-of-code are split by token share and are therefore approximate.');
	}
	return caveats;
}

function buildVerdict(rows: ModelComparisonRow[]): ModelComparison['verdict'] {
	const significant = rows.filter(r => r.significant);
	if (significant.length === 0) { return null; }
	const wins = {
		a: significant.filter(r => r.winner === 'a').length,
		b: significant.filter(r => r.winner === 'b').length,
	};
	const winner = wins.a === wins.b ? 'tie' : wins.a > wins.b ? 'a' : 'b';
	return { winner, wins };
}

/**
 * Compares two efficiency profiles metric by metric. Rows whose denominators
 * fell below the sample floor arrive as nulls (the view renders them as "—"),
 * and `caveats` explains anything that should temper the conclusion.
 */
export function compareModels(a: ModelPeriodMetrics, b: ModelPeriodMetrics): ModelComparison {
	const rows: ModelComparisonRow[] = [
		comparisonRow('cost-per-edit-turn', 'Cost per edit turn',
			'What one round of file edits actually costs. The headline efficiency number.',
			a.costPerEditTurn, b.costPerEditTurn, 'currency', 'down'),
		comparisonRow('cost-per-session', 'Cost per session',
			a.costBasis === 'exact' ? 'Average spend per session, at exact Copilot billing.' : 'Average spend per session, at provider rates.',
			a.costPerSession, b.costPerSession, 'currency', 'down'),
		comparisonRow('cost-per-kloc', 'Cost per 1000 lines changed',
			'Spend per unit of code actually shipped. Only sessions from editors that record lines changed are used; “—” means not measured.',
			a.costPerKloc, b.costPerKloc, 'currency', 'down'),
		comparisonRow('dollars-per-mtokens', 'Cost per million tokens',
			'The raw price of the model, before any behavioural differences.',
			a.dollarsPerMTokens, b.dollarsPerMTokens, 'currency', 'down'),
		comparisonRow('tokens-per-edit-turn', 'Tokens per edit turn',
			'How much context the model burns to make one round of edits.',
			a.tokensPerEditTurn, b.tokensPerEditTurn, 'tokens', 'down'),
		comparisonRow('tokens-per-session', 'Tokens per session',
			'Total token appetite per session.',
			a.tokensPerSession, b.tokensPerSession, 'tokens', 'down'),
		comparisonRow('one-shot-rate', 'One-shot edit rate',
			'Share of edit turns finished with no retries and no self-corrections. Higher is better.',
			a.oneShotRate, b.oneShotRate, 'percent', 'up'),
		comparisonRow('retry-share', 'Edit retry share',
			'Share of edit turns where the same file was edited again straight away. Lower means edits land on the first attempt more often.',
			a.retryShare, b.retryShare, 'percent', 'down'),
		comparisonRow('retries-per-edit-turn', 'Retries per edit turn',
			'Repeat edits to the same file straight after an edit, per edit turn. One turn can hold several, so this can exceed 1.',
			a.retryRate, b.retryRate, 'ratio', 'down'),
		comparisonRow('self-correction-rate', 'Self-correction rate',
			'How often the model goes back to fix its own earlier edit in the same turn.',
			a.selfCorrectionRate, b.selfCorrectionRate, 'ratio', 'down'),
		comparisonRow('cache-read-share', 'Cache read share',
			'Share of input tokens served from the prompt cache. Higher is cheaper.',
			a.cacheReadShare, b.cacheReadShare, 'percent', 'up'),
		comparisonRow('fresh-input-per-call', 'Fresh input tokens per turn',
			'Input tokens per turn that were not served from the prompt cache, so harnesses that count cache reads inside input compare on the same basis. Lower is better.',
			a.freshInputTokensPerCall, b.freshInputTokensPerCall, 'tokens', 'down'),
		comparisonRow('cached-input-per-call', 'Cached input tokens per turn',
			'Context re-read from the prompt cache each turn. Context, not cost: cache reads are cheap.',
			a.cachedInputTokensPerCall, b.cachedInputTokensPerCall, 'tokens', 'up'),
		comparisonRow('active-minutes-per-session', 'Active minutes per session',
			'Net working time per session, excluding idle gaps.',
			a.activeMinutesPerSession, b.activeMinutesPerSession, 'minutes', 'down'),
		comparisonRow('median-turn-seconds', 'Median turn time',
			'Median end-to-end time per turn, including tool runs and approval waits. Not model latency.',
			a.medianTurnSeconds, b.medianTurnSeconds, 'seconds', 'down'),
		comparisonRow('output-tokens-per-second', 'Output tokens per second',
			'Output tokens divided by turn time, over turns that reported output tokens. Includes tool waits, so it understates raw decode speed.',
			a.outputTokensPerSecond, b.outputTokensPerSecond, 'tokensPerSecond', 'up'),
		comparisonRow('apply-rate', 'Apply rate',
			'Share of suggested code blocks actually applied — does the output stick?',
			a.applyRate, b.applyRate, 'percent', 'up'),
	];
	return { a, b, rows, caveats: buildCaveats(a, b), verdict: buildVerdict(rows) };
}
