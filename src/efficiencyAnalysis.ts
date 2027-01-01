import type { ApplyButtonUsage, DailyTokenStats, ModelEfficiencyCounters, ModelUsage, UsageAnalysisPeriod } from './types';
import type { CacheBreakagePeriodStats } from './cacheBreakage';
import type { VendorOverviewData } from './vendorOverview';
import type { ModelDailyInput } from './modelComparison';
import { buildEfficiencyBuckets, DEFAULT_TREND_WEEKS, fmtKey, getMondayOfWeek, indexBucketsByDay, startOfDay, type EfficiencyBucket, type EfficiencyBucketResolution, type EfficiencyRange } from './efficiencyBuckets';
import { addRetryShare, retryShareOf } from './modelEfficiency';
import { countDistinctSessions } from './sessionCounting';

// The view's public API is imported from here; the day-key helpers of efficiencyBuckets.ts stay internal.
export {
	availableResolutions, buildEfficiencyBuckets, DEFAULT_EFFICIENCY_RANGE_ID, drillRangeForBucket,
	EFFICIENCY_MAX_RANGE_DAYS, EFFICIENCY_RANGE_OPTIONS, efficiencyRangeSpanDays, efficiencyTodayKey,
	resolveBucketResolution, resolveEfficiencyRange,
} from './efficiencyBuckets';
export type { EfficiencyBucket, EfficiencyBucketResolution, EfficiencyRange, EfficiencyRangeId, EfficiencyResolution } from './efficiencyBuckets';
export * from './modelComparison';

/**
 * Efficiency analysis — pure computations behind the "Efficiency" view.
 *
 * Answers the question "am I working more efficiently over time, and why?"
 * by deriving ratio series (cost per line of code, tokens per session, …),
 * a month-over-month cost decomposition (volume vs. efficiency vs. model mix),
 * period delta cards, and outcome-shaped value signals.
 *
 * This module is intentionally pure (no VS Code API dependencies) so it can be
 * unit-tested with mocked data, following the chartDataBuilder.ts pattern.
 */

// ---------------------------------------------------------------------------
// Shared deps
// ---------------------------------------------------------------------------

export interface EfficiencyDeps {
	/** Estimate USD cost for the given model usage. */
	calculateEstimatedCost: (modelUsage: ModelUsage, pricingSource: 'provider' | 'copilot') => number;
	/** Current date/time. Defaults to `new Date()` when omitted; injectable for testing. */
	now?: Date;
}

// ---------------------------------------------------------------------------
// Weekly efficiency trends
// ---------------------------------------------------------------------------

/**
 * Per-session inputs for the session-derived weekly series (duration, retries,
 * apply rate). Each session is attributed entirely to the week of its last
 * activity day — sessions rarely span week boundaries, and the trend view
 * cares about direction, not day-perfect attribution.
 */
export interface EfficiencySessionInput {
	/** Local day key (YYYY-MM-DD) of the session's last activity. */
	dayKey: string;
	/** Net active duration in ms (excluding idle gaps); absent when not derivable. */
	activeDurationMs?: number;
	/** Edit turns across all models in this session (from modelEfficiency counters). */
	editTurns?: number;
	/** Edit turns in this session with at least one retry; absent when the cached session predates the counter. */
	retryEditTurns?: number;
	/** Edit turns evaluated for {@link retryEditTurns} (the share's denominator); absent for older cached sessions. */
	retryTrackedEditTurns?: number;
	/** Apply-button uses in this session. */
	applies?: number;
	/** Code blocks shown in this session. */
	codeBlocks?: number;
	/** User-request turns in this session (interactions). */
	interactions?: number;
	/** Estimated total tokens for this session. */
	totalTokens?: number;
	/** Agent-skill invocation counts by skill name (e.g. { graphify: 2 }); absent when none detected. */
	skillCalls?: { [skillName: string]: number };
	/** Tool calls in this session (all tools). Absent when the adapter records none. */
	toolCalls?: number;
	/** Tool calls whose log carried an explicit success/failure verdict; the denominator of the failure rate. */
	toolsWithVerdict?: number;
	/** Of those, the calls flagged as failed. */
	toolFailures?: number;
	/**
	 * Editor/agent display name this session ran in (e.g. "VS Code", "Claude Code").
	 * Absent for sessions whose editor could not be determined — those are counted
	 * in the unfiltered totals but excluded from every editor-scoped view.
	 */
	editor?: string;
}

/**
 * One bucket of derived efficiency ratios. Ratio fields are null when the
 * denominator is 0 (or below a sample floor), never 0 — a gap is not a zero.
 */
export interface EfficiencyBucketPoint {
	/** First day of the bucket, YYYY-MM-DD. */
	bucketKey: string;
	/** Inclusive first day aggregated into this bucket. */
	startKey: string;
	/** Inclusive last day aggregated into this bucket. */
	endKey: string;
	/** Bucket width this point was aggregated at. */
	resolution: EfficiencyBucketResolution;
	/** Human label, e.g. "Jun 2–8". */
	label: string;
	sessions: number;
	tokens: number;
	/** Estimated cost in USD (Copilot AI-Credit pricing, matching the Chart view's cost series). */
	cost: number;
	/** Lines added + removed over the editors that measure lines; null = not measured (never 0). */
	loc: number | null;
	/** Cost of the editors that measured lines (the denominator of the two line ratios). */
	locCost: number;
	interactions: number;
	tokensPerSession: number | null;
	/** Interactions (turns) per session. */
	turnsPerSession: number | null;
	/** Estimated cost per 1000 lines of code changed. */
	costPerKloc: number | null;
	locPerDollar: number | null;
	/** Average net active minutes per session (only sessions carrying duration data). */
	activeMinutesPerSession: number | null;
	/** Share (0..1) of edit turns with at least one retry across the bucket's sessions; null when too few edit turns carry the counter. */
	retryRate: number | null;
	/** Applied code blocks / shown code blocks across the bucket's sessions. */
	applyRate: number | null;
	/** Number of sessions that carried duration data (denominator of activeMinutesPerSession). */
	durationSessions: number;
	/** Total edit turns in the bucket's sessions. */
	editTurns: number;
}

/**
 * A weekly point — {@link EfficiencyBucketPoint} plus the original `weekKey`
 * field the view and its fixtures have always read.
 */
export interface EfficiencyWeekPoint extends EfficiencyBucketPoint {
	/** Monday of the week, YYYY-MM-DD. Same value as `bucketKey`. */
	weekKey: string;
}

/** Minimum edit turns in a bucket before its retry rate is considered meaningful. */
const MIN_EDIT_TURNS_PER_WEEK = 5;

// ---------------------------------------------------------------------------
// Compact daily volume aggregates (the payload behind filtered series)
// ---------------------------------------------------------------------------

/** The volume numbers one day (or one day-and-editor) contributes to a bucket. */
export interface EfficiencyVolumeSlice {
	tokens: number;
	sessions: number;
	interactions: number;
	/**
	 * Lines added + removed over the editors that measure lines. Null means NOT MEASURED (no editor
	 * in this slice can detect edits) — never 0, and never summed as 0.
	 */
	loc: number | null;
	/** Cost of exactly the editors that measured lines: the matching denominator for the line ratios. */
	locCost: number;
	/** Estimated cost in USD on the Copilot AI-Credit basis. */
	cost: number;
}

/**
 * One day of volume aggregates, with an optional per-editor split.
 *
 * The day totals are the numbers the unfiltered series has always used and are
 * kept verbatim, so turning the editor filter off reproduces the original
 * values exactly rather than re-deriving them from the split.
 */
export interface EfficiencyDailyVolume extends EfficiencyVolumeSlice {
	/** Local day key, YYYY-MM-DD. */
	date: string;
	/** Per-editor split of the same day. Editors absent here are unattributed. */
	byEditor?: { [editor: string]: EfficiencyVolumeSlice };
}

function emptyVolumeSlice(): EfficiencyVolumeSlice {
	return { tokens: 0, sessions: 0, interactions: 0, loc: null, locCost: 0, cost: 0 };
}

/** Sums two optional measurements: null only when neither side measured anything. */
function addNullable(a: number | null, b: number | null | undefined): number | null {
	if (a === null && (b === null || b === undefined)) { return null; }
	return (a ?? 0) + (b ?? 0);
}

/** Lines added + removed, or null when neither was measured. */
function measuredLoc(entry: { linesAdded?: number; linesRemoved?: number }): number | null {
	return entry.linesAdded === undefined && entry.linesRemoved === undefined ? null : (entry.linesAdded ?? 0) + (entry.linesRemoved ?? 0);
}

function addVolumeSlice(target: EfficiencyVolumeSlice, source: EfficiencyVolumeSlice): void {
	target.tokens += source.tokens;
	target.sessions += source.sessions;
	target.interactions += source.interactions;
	target.loc = addNullable(target.loc, source.loc);
	target.locCost += source.locCost ?? 0;
	target.cost += source.cost;
}

/**
 * Projects daily stats onto the compact volume shape shipped to the webview:
 * five numbers per day, plus the same five per editor when the day carries an
 * editor breakdown. No prompts, paths, titles or repository names.
 */
export function toEfficiencyDailyVolume(dailyStats: DailyTokenStats[], deps: EfficiencyDeps): EfficiencyDailyVolume[] {
	return dailyStats.map(day => {
		const cost = deps.calculateEstimatedCost(day.modelUsage, 'copilot');
		const entry: EfficiencyDailyVolume = {
			date: day.date,
			tokens: day.tokens,
			sessions: day.sessions,
			interactions: day.interactions,
			loc: measuredLoc(day),
			// Without a per-editor split the whole day is the only set there is; with one it is overwritten below.
			locCost: measuredLoc(day) === null ? 0 : cost,
			cost,
		};
		const editors = Object.keys(day.editorUsage ?? {});
		if (editors.length > 0) {
			const byEditor: { [editor: string]: EfficiencyVolumeSlice } = {};
			for (const editor of editors) {
				const usage = day.editorUsage[editor];
				byEditor[editor] = {
					tokens: usage.tokens,
					sessions: usage.sessions,
					interactions: usage.interactions ?? 0,
					loc: measuredLoc(usage),
					locCost: 0,
					cost: deps.calculateEstimatedCost(day.editorModelUsage?.[editor] ?? {}, 'copilot'),
				};
				if (byEditor[editor].loc !== null) { byEditor[editor].locCost = byEditor[editor].cost; }
			}
			entry.byEditor = byEditor;
			// The cost behind the line ratios is the cost of the editors that measured lines, no more.
			entry.locCost = Object.values(byEditor).reduce((sum, slice) => sum + slice.locCost, 0);
		}
		return entry;
	});
}

/** Which editors' lines the line-based ratios cover, so every view can say so on the spot. */
export interface EfficiencyLocScope {
	/** Editors that report lines changed (their cost and lines feed the ratios). */
	measured: string[];
	/** Editors with activity whose adapter cannot detect edits: not measured, excluded from the ratios. */
	unmeasured: string[];
}

/** Splits the editors present in `volume` into those that measure lines changed and those that do not. */
export function summarizeLocScope(volume: EfficiencyDailyVolume[]): EfficiencyLocScope {
	const measured = new Set<string>();
	const seen = new Map<string, number>();
	for (const day of volume) {
		for (const [editor, slice] of Object.entries(day.byEditor ?? {})) {
			if (editor === UNKNOWN_EDITOR) { continue; }
			seen.set(editor, (seen.get(editor) ?? 0) + slice.tokens);
			if (slice.loc !== null) { measured.add(editor); }
		}
	}
	const byUse = (a: string, b: string): number => (seen.get(b) ?? 0) - (seen.get(a) ?? 0) || a.localeCompare(b);
	return {
		measured: [...measured].sort(byUse),
		unmeasured: [...seen.keys()].filter(editor => !measured.has(editor)).sort(byUse),
	};
}

/**
 * The label the editor detectors fall back to when a session's editor cannot
 * be identified from its path. It is a sentinel, not an editor.
 */
export const UNKNOWN_EDITOR = 'Unknown';

/**
 * Selectable editor display names present in the payload, most-used first.
 *
 * The `Unknown` sentinel is deliberately omitted: those sessions are counted in
 * the unfiltered totals and excluded from every editor scope, which is what the
 * toolbar tells the user. Offering it as a scope would make that promise false.
 */
export function listEfficiencyEditors(volume: EfficiencyDailyVolume[]): string[] {
	const tokensByEditor = new Map<string, number>();
	for (const day of volume) {
		for (const [editor, slice] of Object.entries(day.byEditor ?? {})) {
			if (editor === UNKNOWN_EDITOR) { continue; }
			tokensByEditor.set(editor, (tokensByEditor.get(editor) ?? 0) + slice.tokens);
		}
	}
	return Array.from(tokensByEditor.entries()).sort((a, b) => b[1] - a[1]).map(([editor]) => editor);
}

/** The sessions belonging to `editor`, or all of them when no editor is selected. */
export function filterSessionsByEditor(sessions: EfficiencySessionInput[], editor?: string): EfficiencySessionInput[] {
	return editor ? sessions.filter(s => s.editor === editor) : sessions;
}

// ---------------------------------------------------------------------------
// Bucketed efficiency series
// ---------------------------------------------------------------------------

type BucketAccum = {
	bucket: EfficiencyBucket;
	volume: EfficiencyVolumeSlice;
	activeDurationMs: number;
	durationSessions: number;
	editTurns: number;
	retryEditTurns: number;
	retryTrackedEditTurns: number;
	applies: number;
	codeBlocks: number;
};

function emptyBucketAccum(bucket: EfficiencyBucket): BucketAccum {
	return { bucket, volume: emptyVolumeSlice(), activeDurationMs: 0, durationSessions: 0, editTurns: 0, retryEditTurns: 0, retryTrackedEditTurns: 0, applies: 0, codeBlocks: 0 };
}

function ratio(numerator: number, denominator: number): number | null {
	return denominator > 0 ? numerator / denominator : null;
}

function foldSessionIntoBucket(bucket: BucketAccum, s: EfficiencySessionInput): void {
	if (s.activeDurationMs !== undefined && s.activeDurationMs > 0) {
		bucket.activeDurationMs += s.activeDurationMs;
		bucket.durationSessions += 1;
	}
	bucket.editTurns += s.editTurns ?? 0;
	bucket.retryEditTurns += s.retryEditTurns ?? 0;
	bucket.retryTrackedEditTurns += s.retryTrackedEditTurns ?? 0;
	bucket.applies += s.applies ?? 0;
	bucket.codeBlocks += s.codeBlocks ?? 0;
}

/** Options for {@link buildEfficiencyBucketSeries}. */
export interface EfficiencySeriesOptions {
	/** Restrict to one editor's sessions; omit for every editor. */
	editor?: string;
}

/**
 * Aggregates the compact daily volume and the per-session behavioural inputs
 * into one point per bucket.
 *
 * Volume ratios (tokens/session, turns/session, cost/KLOC) come from the daily
 * aggregates; behavioural ratios (active minutes, retry rate, apply rate) come
 * from the per-session inputs, each attributed entirely to the bucket
 * containing its last activity day.
 */
export function buildEfficiencyBucketSeries(
	volume: EfficiencyDailyVolume[],
	sessions: EfficiencySessionInput[],
	buckets: EfficiencyBucket[],
	options: EfficiencySeriesOptions = {},
): EfficiencyBucketPoint[] {
	const accums = buckets.map(emptyBucketAccum);
	const byDay = indexBucketsByDay(buckets);

	for (const day of volume) {
		const index = byDay.get(day.date);
		if (index === undefined) { continue; }
		const slice = options.editor ? day.byEditor?.[options.editor] : day;
		if (slice) { addVolumeSlice(accums[index].volume, slice); }
	}

	for (const s of filterSessionsByEditor(sessions, options.editor)) {
		const index = byDay.get(s.dayKey);
		if (index !== undefined) { foldSessionIntoBucket(accums[index], s); }
	}

	return accums.map(a => {
		const v = a.volume;
		return {
			bucketKey: a.bucket.key,
			startKey: a.bucket.startKey,
			endKey: a.bucket.endKey,
			resolution: a.bucket.resolution,
			label: a.bucket.label,
			sessions: v.sessions,
			tokens: v.tokens,
			cost: v.cost,
			loc: v.loc,
			locCost: v.locCost,
			interactions: v.interactions,
			tokensPerSession: ratio(v.tokens, v.sessions),
			turnsPerSession: ratio(v.interactions, v.sessions),
			// Numerator and denominator come from the same (measuring) editors, and null stays null.
			costPerKloc: v.loc !== null && v.loc > 0 && v.locCost > 0 ? v.locCost / (v.loc / 1000) : null,
			locPerDollar: v.loc !== null && v.locCost > 0 ? v.loc / v.locCost : null,
			activeMinutesPerSession: a.durationSessions > 0 ? (a.activeDurationMs / a.durationSessions) / 60_000 : null,
			retryRate: retryShareOf({ retryEditTurns: a.retryEditTurns, retryTrackedEditTurns: a.retryTrackedEditTurns }, MIN_EDIT_TURNS_PER_WEEK),
			applyRate: ratio(a.applies, a.codeBlocks),
			durationSessions: a.durationSessions,
			editTurns: a.editTurns,
		};
	});
}

/**
 * Builds the weekly efficiency-ratio series for the trailing `weeksBack` weeks
 * (including the current, partial week) — the view's default, unfiltered scope.
 *
 * A thin wrapper over {@link buildEfficiencyBucketSeries} so the host-computed
 * default and the webview's filtered recomputation can never drift apart.
 */
export function buildEfficiencyTrends(
	dailyStats: DailyTokenStats[],
	sessions: EfficiencySessionInput[],
	deps: EfficiencyDeps,
	weeksBack: number = DEFAULT_TREND_WEEKS,
): EfficiencyWeekPoint[] {
	const now = deps.now ?? new Date();
	const start = getMondayOfWeek(now);
	start.setDate(start.getDate() - (weeksBack - 1) * 7);
	const range: EfficiencyRange = { id: 'custom', label: `Last ${weeksBack} weeks`, startKey: fmtKey(start), endKey: fmtKey(startOfDay(now)) };
	const buckets = buildEfficiencyBuckets(range, 'weekly');
	return buildEfficiencyBucketSeries(toEfficiencyDailyVolume(dailyStats, deps), sessions, buckets)
		.map(point => ({ ...point, weekKey: point.bucketKey }));
}

// ---------------------------------------------------------------------------
// Cost attribution (volume vs. efficiency vs. model mix)
// ---------------------------------------------------------------------------

/** Aggregate figures for one side (period) of the cost decomposition. */
export interface CostAttributionSide {
	cost: number;
	sessions: number;
	tokens: number;
	tokensPerSession: number;
	/** Blended price: USD per million tokens across the period's model mix. */
	dollarsPerMTokens: number;
}

/**
 * One model's share of tokens in the two compared periods.
 *
 * Deliberately canonical: the raw `model` id and numeric shares only. Friendly
 * names are resolved in the webview by `getModelDisplayName()`, which reads the
 * pricing JSON from `window.__MODEL_PRICING__` — a global that does not exist in
 * the extension host, so resolving here would serialize raw ids anyway.
 */
export interface ModelMixShift {
	/** Canonical model identifier, exactly as it appears in the session data. */
	model: string;
	/** Share of period tokens, 0..1. */
	prevShare: number;
	curShare: number;
	deltaShare: number;
	prevTokens: number;
	curTokens: number;
}

/**
 * Decomposition of the cost change between two periods, using
 * cost = sessions × tokens/session × $/token and sequential (prior-base)
 * substitution so the three effects sum exactly to deltaCost:
 *
 * - volumeEffect:     you used AI more or less (session count changed)
 * - efficiencyEffect: each session consumed more or fewer tokens
 * - mixEffect:        the blended $/token changed (cheaper/pricier model mix)
 */
export interface CostAttribution {
	prev: CostAttributionSide;
	cur: CostAttributionSide;
	deltaCost: number;
	volumeEffect: number;
	efficiencyEffect: number;
	mixEffect: number;
	/** Largest model-mix movements (by |deltaShare|), largest first. */
	modelShifts: ModelMixShift[];
}

function sideFromDays(days: DailyTokenStats[], deps: EfficiencyDeps): { side: CostAttributionSide; tokensByModel: Map<string, number> } | null {
	// Distinct sessions in the period: one that spans several days counts once, as in Details.
	const sessions = countDistinctSessions(days);
	let tokens = 0;
	let cost = 0;
	const tokensByModel = new Map<string, number>();
	for (const day of days) {
		tokens += day.tokens;
		cost += deps.calculateEstimatedCost(day.modelUsage, 'copilot');
		for (const [model, usage] of Object.entries(day.modelUsage)) {
			tokensByModel.set(model, (tokensByModel.get(model) ?? 0) + usage.inputTokens + usage.outputTokens);
		}
	}
	if (sessions === 0 || tokens === 0) { return null; }
	return {
		side: {
			cost,
			sessions,
			tokens,
			tokensPerSession: tokens / sessions,
			dollarsPerMTokens: (cost / tokens) * 1_000_000,
		},
		tokensByModel,
	};
}

function buildModelShifts(prev: Map<string, number>, cur: Map<string, number>, prevTotal: number, curTotal: number): ModelMixShift[] {
	const models = new Set<string>([...prev.keys(), ...cur.keys()]);
	const shifts: ModelMixShift[] = [];
	for (const model of models) {
		const prevTokens = prev.get(model) ?? 0;
		const curTokens = cur.get(model) ?? 0;
		const prevShare = prevTotal > 0 ? prevTokens / prevTotal : 0;
		const curShare = curTotal > 0 ? curTokens / curTotal : 0;
		const deltaShare = curShare - prevShare;
		// Ignore sub-half-point movements — they are noise in the mix story.
		if (Math.abs(deltaShare) < 0.005) { continue; }
		shifts.push({ model, prevShare, curShare, deltaShare, prevTokens, curTokens });
	}
	return shifts.sort((a, b) => Math.abs(b.deltaShare) - Math.abs(a.deltaShare)).slice(0, 6);
}

/**
 * Decomposes the cost change from `prevDays` to `curDays` (each an array of
 * daily stats for one period) into volume, efficiency, and model-mix effects.
 * Returns null when either period has no sessions or no tokens — a
 * decomposition against an empty baseline has no meaning.
 */
export function computeCostAttribution(
	prevDays: DailyTokenStats[],
	curDays: DailyTokenStats[],
	deps: EfficiencyDeps,
): CostAttribution | null {
	const prev = sideFromDays(prevDays, deps);
	const cur = sideFromDays(curDays, deps);
	if (!prev || !cur) { return null; }

	const s0 = prev.side.sessions, s1 = cur.side.sessions;
	const t0 = prev.side.tokensPerSession, t1 = cur.side.tokensPerSession;
	// $/token (not per million) so the products below are dollars.
	const p0 = prev.side.cost / prev.side.tokens;
	const p1 = cur.side.cost / cur.side.tokens;

	const volumeEffect = (s1 - s0) * t0 * p0;
	const efficiencyEffect = s1 * (t1 - t0) * p0;
	const mixEffect = s1 * t1 * (p1 - p0);

	return {
		prev: prev.side,
		cur: cur.side,
		deltaCost: cur.side.cost - prev.side.cost,
		volumeEffect,
		efficiencyEffect,
		mixEffect,
		modelShifts: buildModelShifts(prev.tokensByModel, cur.tokensByModel, prev.side.tokens, cur.side.tokens),
	};
}

/** Inclusive calendar-day boundaries for the two adjacent 30-day attribution windows. */
export function getTrailingWindowBoundaries(now: Date): { prevStart: Date; prevEnd: Date; curStart: Date; curEnd: Date } {
	const dayAtOffset = (offset: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
	return {
		prevStart: dayAtOffset(59),
		prevEnd: dayAtOffset(30),
		curStart: dayAtOffset(29),
		curEnd: dayAtOffset(0),
	};
}

/** Splits daily stats into [previous 30 days, trailing 30 days] windows relative to `now`. */
export function splitTrailingWindows(dailyStats: DailyTokenStats[], now: Date): { prevDays: DailyTokenStats[]; curDays: DailyTokenStats[] } {
	const boundaries = getTrailingWindowBoundaries(now);
	const curStartKey = fmtKey(boundaries.curStart);
	const prevStartKey = fmtKey(boundaries.prevStart);
	const nowKey = fmtKey(boundaries.curEnd);
	const prevDays: DailyTokenStats[] = [];
	const curDays: DailyTokenStats[] = [];
	for (const day of dailyStats) {
		if (day.date >= curStartKey && day.date <= nowKey) { curDays.push(day); }
		else if (day.date >= prevStartKey && day.date < curStartKey) { prevDays.push(day); }
	}
	return { prevDays, curDays };
}

// ---------------------------------------------------------------------------
// Period delta cards
// ---------------------------------------------------------------------------

export type DeltaUnit = 'ratio' | 'percent' | 'minutes' | 'seconds' | 'tokensPerSecond' | 'tokens' | 'currency';

/** One month-over-month delta card. `prev`/`cur` are null when the metric is unavailable in that period. */
export interface EfficiencyDelta {
	id: string;
	label: string;
	/** What the metric means and why its direction matters. */
	description: string;
	prev: number | null;
	cur: number | null;
	unit: DeltaUnit;
	/** Which direction of change counts as an improvement. */
	goodDirection: 'up' | 'down';
	/** Percent change (cur vs prev); null when either side is unavailable or prev is 0. */
	deltaPct: number | null;
	/** True when the change moved in `goodDirection`; null when not computable. */
	improved: boolean | null;
}

/** Minimum sessions in a period before its ratios are trusted for a delta card. */
const MIN_SESSIONS_FOR_DELTAS = 5;
/** Minimum edit turns before a period's retry rate is meaningful. */
const MIN_EDIT_TURNS_FOR_DELTAS = 10;
/** Minimum tier-classified requests before the low-cost share is meaningful. */
const MIN_COST_BUCKET_REQUESTS = 10;

function periodRetryRate(p: UsageAnalysisPeriod): number | null {
	const total: Pick<ModelEfficiencyCounters, 'retryEditTurns' | 'retryTrackedEditTurns'> = {};
	for (const c of Object.values(p.modelEfficiency ?? {})) { addRetryShare(total, c); }
	return retryShareOf(total, MIN_EDIT_TURNS_FOR_DELTAS);
}

function periodLowCostShare(p: UsageAnalysisPeriod): number | null {
	const ms = p.modelSwitching;
	const total = ms.lowCostRequests + ms.mediumCostRequests + ms.highCostRequests;
	return total >= MIN_COST_BUCKET_REQUESTS ? ms.lowCostRequests / total : null;
}

function periodActiveMinutesPerSession(p: UsageAnalysisPeriod): number | null {
	const d = p.sessionDuration;
	// Over the sessions that recorded an active time, not every session of the period.
	const withActive = d?.sessionsWithActiveTime ?? p.sessions;
	if (!d || withActive === 0 || d.activeDurationMs <= 0) { return null; }
	return (d.activeDurationMs / withActive) / 60_000;
}

function periodApplyRate(p: UsageAnalysisPeriod): number | null {
	const a = p.applyUsage;
	return a && a.totalCodeBlocks > 0 ? a.totalApplies / a.totalCodeBlocks : null;
}

function periodTurnsPerSession(p: UsageAnalysisPeriod): number | null {
	const c = p.conversationPatterns;
	return c && p.sessions > 0 ? c.avgTurnsPerSession : null;
}

function makeDelta(
	id: string,
	label: string,
	description: string,
	prev: number | null,
	cur: number | null,
	unit: DeltaUnit,
	goodDirection: 'up' | 'down',
): EfficiencyDelta {
	let deltaPct: number | null = null;
	let improved: boolean | null = null;
	if (prev !== null && cur !== null && prev !== 0) {
		deltaPct = ((cur - prev) / Math.abs(prev)) * 100;
		if (Math.abs(deltaPct) >= 0.05) {
			improved = goodDirection === 'down' ? cur < prev : cur > prev;
		}
	}
	return { id, label, description, prev, cur, unit, goodDirection, deltaPct, improved };
}

/** Aggregate token/cost totals for one period, used by the volume delta cards. */
export interface PeriodVolumeTotals {
	tokens: number;
	sessions: number;
	estimatedCost: number;
}

/**
 * Builds the month-over-month delta cards from two usage-analysis periods
 * (typically current month-to-date vs. the previous full month). All cards are
 * per-session ratios or shares, so a partial current month compares fairly
 * against a full previous month. Periods with fewer than
 * {@link MIN_SESSIONS_FOR_DELTAS} sessions contribute null (card shows as
 * "not enough data").
 */
export function computeEfficiencyDeltas(
	cur: UsageAnalysisPeriod,
	prev: UsageAnalysisPeriod,
	curTotals?: PeriodVolumeTotals,
	prevTotals?: PeriodVolumeTotals,
): EfficiencyDelta[] {
	const curOk = cur.sessions >= MIN_SESSIONS_FOR_DELTAS;
	const prevOk = prev.sessions >= MIN_SESSIONS_FOR_DELTAS;
	const gate = <T>(ok: boolean, v: T | null): T | null => (ok ? v : null);

	const deltas: EfficiencyDelta[] = [
		makeDelta(
			'turns-per-session', 'Turns per session',
			'Average user requests per session. Fewer turns for the same work means less back-and-forth to get a usable result.',
			gate(prevOk, periodTurnsPerSession(prev)), gate(curOk, periodTurnsPerSession(cur)), 'ratio', 'down',
		),
		makeDelta(
			'active-minutes-per-session', 'Active minutes per session',
			'Net working time per session, excluding idle gaps. Shorter sessions at the same output means tasks complete faster.',
			gate(prevOk, periodActiveMinutesPerSession(prev)), gate(curOk, periodActiveMinutesPerSession(cur)), 'minutes', 'down',
		),
		makeDelta(
			'retry-rate', 'Edit retry share',
			'Share of edit turns where the same file was edited again straight away. Lower means edits land on the first attempt more often.',
			gate(prevOk, periodRetryRate(prev)), gate(curOk, periodRetryRate(cur)), 'percent', 'down',
		),
		makeDelta(
			'low-cost-share', 'Low-cost model share',
			'Share of requests served by low-cost models. A rising share with steady output means the same work at lower rates.',
			gate(prevOk, periodLowCostShare(prev)), gate(curOk, periodLowCostShare(cur)), 'percent', 'up',
		),
		makeDelta(
			'apply-rate', 'Apply rate',
			'Share of suggested code blocks you actually applied. Higher means more of what the AI produces is directly usable.',
			gate(prevOk, periodApplyRate(prev)), gate(curOk, periodApplyRate(cur)), 'percent', 'up',
		),
	];

	if (curTotals && prevTotals) {
		deltas.push(
			makeDelta(
				'tokens-per-session', 'Tokens per session',
				'Average tokens consumed per session. Falling token use at the same output means leaner prompts and less rework.',
				prevTotals.sessions >= MIN_SESSIONS_FOR_DELTAS ? prevTotals.tokens / prevTotals.sessions : null,
				curTotals.sessions >= MIN_SESSIONS_FOR_DELTAS ? curTotals.tokens / curTotals.sessions : null,
				'tokens', 'down',
			),
			makeDelta(
				'cost-per-session', 'Cost per session',
				'Estimated cost per session. The bottom line of model choice and session efficiency combined.',
				prevTotals.sessions >= MIN_SESSIONS_FOR_DELTAS ? prevTotals.estimatedCost / prevTotals.sessions : null,
				curTotals.sessions >= MIN_SESSIONS_FOR_DELTAS ? curTotals.estimatedCost / curTotals.sessions : null,
				'currency', 'down',
			),
		);
	}

	return deltas;
}

// ---------------------------------------------------------------------------
// Value signals
// ---------------------------------------------------------------------------

/** Inputs for {@link computeValueSignals}. PR counts are null when PR stats were never loaded. */
export interface ValueSignalsInput {
	/**
	 * PRs authored by the signed-in user in the PR window. This is the shipped-work
	 * signal for the common workflow where AI is driven locally and the human opens
	 * the PR — unlike {@link aiPrs}, which only counts bot-opened PRs.
	 */
	userPrs: number | null;
	/** Subset of `userPrs` that has been merged. */
	mergedPrs: number | null;
	/** PRs opened by AI bot accounts (cloud agents such as the Copilot coding agent). */
	aiPrs: number | null;
	/** ISO start of the PR window. */
	prsSince: string | null;
	/** Estimated cost of the analysis period in USD. */
	periodCost: number;
	applyUsage?: ApplyButtonUsage;
	/** Lines added + removed over the analysis period, over the editors that measure lines; null = not measured. */
	linesChanged: number | null;
	/** Cost of exactly those editors; the denominator of lines per dollar. Defaults to `periodCost` when omitted. */
	locCost?: number;
	now?: Date;
}

/**
 * Outcome-shaped value metrics: what did the AI usage produce, not just what
 * it consumed. LOC is a weak proxy; merged pull requests and applied code
 * blocks are closer to shipped value.
 */
export interface ValueSignals {
	/** PRs you authored in the window; null when PR stats were never loaded. */
	userPrs: number | null;
	/** PRs you authored that were merged. */
	mergedPrs: number | null;
	/** PRs opened by AI bot accounts (cloud agent delegation); 0 is normal when AI is driven locally. */
	aiPrs: number | null;
	/** ISO start of the PR window (when PR stats are available). */
	prsSince: string | null;
	/** Merged PRs per week over the PR window, falling back to authored PRs when merge data is absent. */
	prsPerWeek: number | null;
	/** Estimated period cost divided by merged PRs; null when either side is unavailable/zero. */
	costPerMergedPr: number | null;
	/** Applied / shown code blocks over the analysis period. */
	applyRate: number | null;
	appliedBlocks: number;
	totalBlocks: number;
	/** Lines changed per dollar over the analysis period, over the editors that measure lines only; null when none do. */
	locPerDollar: number | null;
	/** Lines added + removed over the editors that measure lines; null = not measured (never 0). */
	linesChanged: number | null;
	/** Cost of the editors that measured lines (matches `linesChanged`). */
	locCost: number;
	periodCost: number;
}

/**
 * Assembles the value signals for a period. PR counts come from the GitHub PR
 * stats when the user has loaded them (Usage Analysis → Repository PRs); pass
 * null when unavailable so the view can hint at how to enable them.
 */
/** PRs per week over the window starting at `since`, or null when either input is missing. */
function prsPerWeekRate(prs: number | null, since: string | null, now: Date): number | null {
	if (prs === null || !since) { return null; }
	const weeks = Math.max(1 / 7, (now.getTime() - new Date(since).getTime()) / (7 * 24 * 3600 * 1000));
	return prs / weeks;
}

/** Lines per dollar over the measuring editors; null when lines were not measured or there is no cost. */
function linesPerDollar(linesChanged: number | null, locCost: number): number | null {
	return linesChanged !== null && linesChanged > 0 && locCost > 0 ? linesChanged / locCost : null;
}

export function computeValueSignals(input: ValueSignalsInput): ValueSignals {
	const { userPrs, mergedPrs, aiPrs, prsSince, periodCost, applyUsage, linesChanged } = input;
	const locCost = input.locCost ?? periodCost;
	const current = input.now ?? new Date();
	// Merged PRs are the truer "shipped" count; fall back to authored when a
	// provider or fixture carries no merge state.
	const prsPerWeek = prsPerWeekRate(mergedPrs ?? userPrs, prsSince, current);
	return {
		userPrs,
		mergedPrs,
		aiPrs,
		prsSince,
		prsPerWeek,
		costPerMergedPr: mergedPrs !== null && mergedPrs > 0 && periodCost > 0 ? periodCost / mergedPrs : null,
		applyRate: applyUsage && applyUsage.totalCodeBlocks > 0 ? applyUsage.totalApplies / applyUsage.totalCodeBlocks : null,
		appliedBlocks: applyUsage?.totalApplies ?? 0,
		totalBlocks: applyUsage?.totalCodeBlocks ?? 0,
		locPerDollar: linesPerDollar(linesChanged, locCost),
		linesChanged,
		locCost,
		periodCost,
	};
}

/**
 * True when two Value snapshots say the same thing, so re-rendering would be a no-op.
 *
 * Both sides of the Efficiency panel's Value update check this: the extension host to avoid
 * posting churn on every Repository PRs refresh, the webview to leave the rendered DOM (and the
 * user's scroll position) alone when a replayed or duplicate update carries nothing new.
 */
export function valueSignalsEqual(a: ValueSignals | undefined, b: ValueSignals | undefined): boolean {
	if (!a || !b) { return a === b; }
	const keys: (keyof ValueSignals)[] = [
		'userPrs', 'mergedPrs', 'aiPrs', 'prsSince', 'prsPerWeek', 'costPerMergedPr',
		'applyRate', 'appliedBlocks', 'totalBlocks', 'locPerDollar', 'linesChanged', 'locCost', 'periodCost',
	];
	return keys.every((key) => a[key] === b[key]);
}

// ---------------------------------------------------------------------------
// Skill / tool usage trends
// ---------------------------------------------------------------------------

/** One bucket of agent-skill usage. */
export interface SkillUsageBucketPoint {
	/** First day of the bucket, YYYY-MM-DD. */
	bucketKey: string;
	/** Human label, e.g. "Jun 2–8". */
	label: string;
	/** Total skill invocations across the bucket's sessions. */
	totalCalls: number;
	/** Sessions that invoked at least one skill. */
	skillSessions: number;
	/** All sessions observed in the bucket (denominator of `skillShare`). */
	trackedSessions: number;
	/** Share of sessions using any skill, 0..1; null when no sessions tracked. */
	skillShare: number | null;
	/** Invocation counts by skill name for this bucket. */
	byName: { [skillName: string]: number };
}

/** A weekly skill-usage point — {@link SkillUsageBucketPoint} plus the original `weekKey`. */
export interface SkillUsageWeekPoint extends SkillUsageBucketPoint {
	/** Monday of the week, YYYY-MM-DD. Same value as `bucketKey`. */
	weekKey: string;
}

/** Bucketed skill-usage series plus the overall top skills across the window. */
export interface SkillUsageTrends {
	weeks: SkillUsageWeekPoint[];
	/** Skill names ordered by total invocations across the window, largest first. */
	topSkills: string[];
	/** Total invocations across the whole window. */
	totalCalls: number;
}

/**
 * Builds the agent-skill usage series (graphify, custom slash-command skills, …)
 * over the given buckets. Sessions are attributed to the bucket containing their
 * last activity day, matching {@link buildEfficiencyBucketSeries}.
 */
export function buildSkillUsageSeries(
	sessions: EfficiencySessionInput[],
	buckets: EfficiencyBucket[],
	options: EfficiencySeriesOptions = {},
): SkillUsageTrends {
	type SkillAccum = { bucket: EfficiencyBucket; totalCalls: number; skillSessions: number; trackedSessions: number; byName: { [name: string]: number } };
	const accums: SkillAccum[] = buckets.map(bucket => ({ bucket, totalCalls: 0, skillSessions: 0, trackedSessions: 0, byName: {} }));
	const byDay = indexBucketsByDay(buckets);

	const totalsByName = new Map<string, number>();
	for (const s of filterSessionsByEditor(sessions, options.editor)) {
		const index = byDay.get(s.dayKey);
		if (index === undefined) { continue; }
		const acc = accums[index];
		acc.trackedSessions += 1;
		const entries = Object.entries(s.skillCalls ?? {}).filter(([, count]) => count > 0);
		if (entries.length === 0) { continue; }
		acc.skillSessions += 1;
		for (const [name, count] of entries) {
			acc.totalCalls += count;
			acc.byName[name] = (acc.byName[name] ?? 0) + count;
			totalsByName.set(name, (totalsByName.get(name) ?? 0) + count);
		}
	}

	return {
		weeks: accums.map(a => ({
			bucketKey: a.bucket.key,
			weekKey: a.bucket.key,
			label: a.bucket.label,
			totalCalls: a.totalCalls,
			skillSessions: a.skillSessions,
			trackedSessions: a.trackedSessions,
			skillShare: a.trackedSessions > 0 ? a.skillSessions / a.trackedSessions : null,
			byName: a.byName,
		})),
		topSkills: Array.from(totalsByName.entries()).sort((a, b) => b[1] - a[1]).map(([name]) => name),
		totalCalls: Array.from(totalsByName.values()).reduce((a, b) => a + b, 0),
	};
}

/** One row of the Skills tab's per-skill table. */
export interface SkillUsageRow {
	name: string;
	count: number;
	description: string;
}

/** Invocations per skill across a series' buckets, with descriptions where known. */
export function buildSkillUsageRows(
	trends: Pick<SkillUsageTrends, 'weeks'>,
	descriptions: Record<string, string> | undefined,
): SkillUsageRow[] {
	const totals = new Map<string, number>();
	for (const week of trends.weeks) {
		for (const [name, count] of Object.entries(week.byName)) {
			totals.set(name, (totals.get(name) ?? 0) + count);
		}
	}
	return [...totals].map(([name, count]) => ({ name, count, description: descriptions?.[name] ?? '' }));
}

/**
 * Builds the weekly agent-skill usage series for the trailing `weeksBack` weeks
 * — the view's default, unfiltered scope.
 */
export function buildSkillUsageTrends(
	sessions: EfficiencySessionInput[],
	deps: EfficiencyDeps,
	weeksBack: number = DEFAULT_TREND_WEEKS,
): SkillUsageTrends {
	const now = deps.now ?? new Date();
	const start = getMondayOfWeek(now);
	start.setDate(start.getDate() - (weeksBack - 1) * 7);
	const range: EfficiencyRange = { id: 'custom', label: `Last ${weeksBack} weeks`, startKey: fmtKey(start), endKey: fmtKey(startOfDay(now)) };
	return buildSkillUsageSeries(sessions, buildEfficiencyBuckets(range, 'weekly'));
}

// ---------------------------------------------------------------------------
// Skill impact (with vs. without cohort comparison)
// ---------------------------------------------------------------------------

/** Aggregate efficiency metrics for one cohort of sessions. Null when the metric had no data. */
export interface SkillCohortMetrics {
	sessions: number;
	avgTurns: number | null;
	avgTokens: number | null;
	avgActiveMinutes: number | null;
	/** Share of edit turns with at least one retry; null below {@link MIN_EDIT_TURNS_FOR_DELTAS} edit turns. */
	retryRate: number | null;
}

/** One metric compared across the with/without cohorts. */
export interface SkillImpactMetric {
	id: 'turns' | 'tokens' | 'active-minutes' | 'retry-rate';
	label: string;
	withSkill: number | null;
	withoutSkill: number | null;
	/** Percent difference of the with-cohort vs. the without-cohort; null when either side is missing. */
	deltaPct: number | null;
	/** Which direction of difference reads as favourable for the skill. */
	goodDirection: 'up' | 'down';
	/** True when the with-cohort is favourable; null when not computable or within noise (<5%). */
	favorable: boolean | null;
}

/** Impact summary for one skill: sessions using it vs. sessions not using it. */
export interface SkillImpact {
	skill: string;
	totalCalls: number;
	withSkill: SkillCohortMetrics;
	withoutSkill: SkillCohortMetrics;
	metrics: SkillImpactMetric[];
}

/** Minimum sessions in the with-cohort before an impact comparison is shown. */
const MIN_SKILL_COHORT_SESSIONS = 5;
/** Differences below this share are treated as noise, not signal. */
const IMPACT_NOISE_THRESHOLD = 0.05;

function cohortMetrics(sessions: EfficiencySessionInput[]): SkillCohortMetrics {
	let turnSessions = 0, turns = 0;
	let tokenSessions = 0, tokens = 0;
	let durationSessions = 0, durationMs = 0;
	const retryTotals: Pick<ModelEfficiencyCounters, 'retryEditTurns' | 'retryTrackedEditTurns'> = {};
	for (const s of sessions) {
		if (s.interactions !== undefined && s.interactions > 0) { turnSessions += 1; turns += s.interactions; }
		if (s.totalTokens !== undefined && s.totalTokens > 0) { tokenSessions += 1; tokens += s.totalTokens; }
		if (s.activeDurationMs !== undefined && s.activeDurationMs > 0) { durationSessions += 1; durationMs += s.activeDurationMs; }
		addRetryShare(retryTotals, s);
	}
	return {
		sessions: sessions.length,
		avgTurns: turnSessions > 0 ? turns / turnSessions : null,
		avgTokens: tokenSessions > 0 ? tokens / tokenSessions : null,
		avgActiveMinutes: durationSessions > 0 ? (durationMs / durationSessions) / 60_000 : null,
		retryRate: retryShareOf(retryTotals, MIN_EDIT_TURNS_FOR_DELTAS),
	};
}

function impactMetric(
	id: SkillImpactMetric['id'],
	label: string,
	withSkill: number | null,
	withoutSkill: number | null,
	goodDirection: 'up' | 'down',
): SkillImpactMetric {
	let deltaPct: number | null = null;
	let favorable: boolean | null = null;
	if (withSkill !== null && withoutSkill !== null && withoutSkill !== 0) {
		deltaPct = ((withSkill - withoutSkill) / Math.abs(withoutSkill)) * 100;
		if (Math.abs(deltaPct) >= IMPACT_NOISE_THRESHOLD * 100) {
			favorable = goodDirection === 'down' ? withSkill < withoutSkill : withSkill > withoutSkill;
		}
	}
	return { id, label, withSkill, withoutSkill, deltaPct, goodDirection, favorable };
}

/**
 * For every skill with at least {@link MIN_SKILL_COHORT_SESSIONS} sessions,
 * compares the sessions that used it against the sessions that did not, on
 * turns, tokens, active minutes, and retry rate.
 *
 * This is a correlation, not causation: sessions where a skill is invoked may
 * simply be different kinds of work. The view must present it as such.
 */
export function computeSkillImpact(sessions: EfficiencySessionInput[]): SkillImpact[] {
	const bySkill = new Map<string, { withSkill: EfficiencySessionInput[]; totalCalls: number }>();
	for (const s of sessions) {
		for (const [name, count] of Object.entries(s.skillCalls ?? {})) {
			if (count <= 0) { continue; }
			const entry = bySkill.get(name) ?? { withSkill: [], totalCalls: 0 };
			entry.withSkill.push(s);
			entry.totalCalls += count;
			bySkill.set(name, entry);
		}
	}

	const impacts: SkillImpact[] = [];
	for (const [skill, entry] of bySkill) {
		if (entry.withSkill.length < MIN_SKILL_COHORT_SESSIONS) { continue; }
		const withSet = new Set(entry.withSkill);
		const withoutSessions = sessions.filter(s => !withSet.has(s));
		if (withoutSessions.length < MIN_SKILL_COHORT_SESSIONS) { continue; }
		const withM = cohortMetrics(entry.withSkill);
		const withoutM = cohortMetrics(withoutSessions);
		impacts.push({
			skill,
			totalCalls: entry.totalCalls,
			withSkill: withM,
			withoutSkill: withoutM,
			metrics: [
				impactMetric('turns', 'Turns per session', withM.avgTurns, withoutM.avgTurns, 'down'),
				impactMetric('tokens', 'Tokens per session', withM.avgTokens, withoutM.avgTokens, 'down'),
				impactMetric('active-minutes', 'Active minutes per session', withM.avgActiveMinutes, withoutM.avgActiveMinutes, 'down'),
				impactMetric('retry-rate', 'Edit retry share', withM.retryRate, withoutM.retryRate, 'down'),
			],
		});
	}
	return impacts.sort((a, b) => b.withSkill.sessions - a.withSkill.sessions);
}

// ---------------------------------------------------------------------------
// View payload
// ---------------------------------------------------------------------------

/** Full payload for the Efficiency webview. */
export interface EfficiencyViewData {
	weekly: EfficiencyWeekPoint[];
	/** True when any week has LOC data (enables the cost-per-KLOC series). */
	hasLoc: boolean;
	/** Which editors the line-based ratios cover; empty `measured` means lines are not measured at all. */
	locScope: EfficiencyLocScope;
	/** True when any week has session-duration data. */
	hasDuration: boolean;
	/** True when any week has a meaningful retry rate. */
	hasRetry: boolean;
	/** True when any week has apply-rate data. */
	hasApply: boolean;
	attribution: CostAttribution | null;
	/** Human labels and inclusive calendar-date ranges for the compared attribution windows. */
	attributionWindows: { prev: string; cur: string; prevRange: string; curRange: string };
	deltas: EfficiencyDelta[];
	/** Human labels for the delta card periods. */
	deltaWindows: { prev: string; cur: string };
	value: ValueSignals;
	/** Weekly agent-skill usage (graphify, custom skills, …); empty weeks when no skills detected. */
	skillTrends: SkillUsageTrends;
	/** With/without cohort comparison per skill; empty when no skill reaches the sample floor. */
	skillImpact: SkillImpact[];
	/** True when any skill invocation was detected in the trend window. */
	hasSkills: boolean;
	/** Skill name -> description, for the Skills tab's per-skill table. */
	skillDescriptions: Record<string, string>;
	/** True when this host can scan debug logs for time to first token; the TTFT tab is hidden otherwise. */
	ttftAvailable: boolean;
	/**
	 * Trimmed per-day, per-model efficiency data backing the Models tab. The tab
	 * recomputes comparisons client-side from this so switching models or windows
	 * is instant and needs no round trip to the extension host.
	 */
	modelDaily: ModelDailyInput[];
	/** True when at least two models cleared the comparison sample floor. */
	hasModelComparison: boolean;
	/**
	 * Compact per-day volume aggregates (five numbers per day, plus the same
	 * five per editor) for up to {@link EFFICIENCY_MAX_RANGE_DAYS} days. This is
	 * what the time presets, drill-down and editor filter recompute from, so no
	 * UI gesture re-reads a session log. Absent on legacy payloads, in which
	 * case the view falls back to the pre-computed `weekly` series.
	 */
	dailyVolume?: EfficiencyDailyVolume[];
	/**
	 * Per-session behavioural inputs (duration, edit turns, retries, applies,
	 * skill calls) over the session-collection window — numeric counters plus
	 * skill names only, never prompts, paths or titles.
	 */
	sessionSamples?: EfficiencySessionInput[];
	/** Editor display names present in the payload, most-used first. */
	editors?: string[];
	/**
	 * How many trailing days `sessionSamples` covers. Session-derived behaviour
	 * is collected over a shorter window than the daily volume aggregates, so
	 * ranges longer than this show duration/retry/apply gaps and say so.
	 */
	behaviorWindowDays?: number;
	/**
	 * Prompt-cache breakage over the last 30 days. Null for users whose editors
	 * do not report per-turn cache token counts (today: anything but Claude Code
	 * / Claude Desktop), in which case the Cache tab is hidden entirely rather
	 * than shown empty.
	 */
	cacheBreakage: CacheBreakagePeriodStats | null;
	/**
	 * Cost, sessions and lines per vendor, surface and repo group (see vendorOverview.ts).
	 * Absent on hosts that do not gather it, in which case the Vendors tab is hidden.
	 * Carries repository names, so it is rendered locally and never uploaded.
	 */
	vendorOverview?: VendorOverviewData;
	lastUpdated: string;
	backendConfigured: boolean;
	compactNumbers?: boolean;
	/**
	 * Locale used by the view's number/currency formatters, detected by the
	 * extension host. Undefined falls back to the webview runtime's own locale.
	 */
	locale?: string;
	isDebugMode?: boolean;
}
