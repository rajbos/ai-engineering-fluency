/**
 * Pure helper functions for token stats aggregation.
 *
 * These functions have no VS Code or filesystem dependencies and can be
 * imported by extension.ts and exercised in isolation by unit tests.
 */

import type { ModelUsage, EditorUsage, DailyTokenStats, SessionFileCache, LanguageUsage, DailyRollupEntry, SessionUsageAnalysis } from './types';
import type { TaskCategory, TaskCategoryBreakdown } from './taskClassification';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { toLocalDayKey } from './utils/dayKeys';
import { getCustomProviderGroup } from './webview/shared/modelUtils';
import { getTimeWindowStartDate } from './timeWindows';
import { addSessionIdToDay, opaqueSessionId, sessionCountsAsSession } from './sessionCounting';

/**
 * Editor display names that bill through GitHub Copilot's AI-Credit system.
 * Sessions from these editors should use `copilotPricing` when computing costs.
 * All other editors are billed directly by their own provider (use `provider` pricing).
 */
export const COPILOT_EDITOR_NAMES = new Set([
	'VS Code', 'VS Code Insiders', 'VS Code Exploration',
	'VS Code Server', 'VS Code Server (Insiders)', 'VSCodium',
	'Visual Studio', 'JetBrains', 'Copilot CLI', 'Copilot App', 'MS Scout (Copilot CLI)',
	'Eclipse', 'SSMS',
	// Pre-rename label of 'Copilot App', still found in data synced or cached before the rename.
	'Copilot CLI (App)',
]);

/** Editor labels that were renamed, mapped to their current name. */
const LEGACY_EDITOR_LABELS: Readonly<Record<string, string>> = { 'Copilot CLI (App)': 'Copilot App' };

/**
 * The current name for an editor label that may have been stored before a rename, so data
 * persisted under the old label groups with new data instead of showing as a second editor.
 */
export function normalizeEditorLabel(label: string): string {
	return Object.hasOwn(LEGACY_EDITOR_LABELS, label) ? LEGACY_EDITOR_LABELS[label] : label;
}

/**
 * The token count to trust for a session: the exact, API-reported count when
 * there is one, otherwise the character-based estimate.
 *
 * `actualTokens` is `0` (or absent) rather than undefined when a session has no
 * exact data, so a `??` fallback would treat that zero as authoritative and
 * silently drop the estimate. This is the repository's canonical form of that
 * check — see AGENTS.md, "CLI Must Reuse Shared Functions".
 */
export function preferActualTokens(actualTokens: number | undefined, estimatedTokens: number): number {
	return actualTokens !== undefined && actualTokens > 0 ? actualTokens : estimatedTokens;
}

/**
 * Computes a session's total token count from input, output, and thinking tokens.
 *
 * Cached (cache-read) tokens are deliberately excluded: they are already a
 * subset of `inputTokens` (see `ModelUsage.inputTokens`), not an additive
 * amount, so adding them again here would double-count and inflate the total.
 */
export function computeSessionTotalTokens(inputTokens: number, outputTokens: number, thinkingTokens: number): number {
	return inputTokens + outputTokens + thinkingTokens;
}

/**
 * Computes a session's duration in milliseconds from its first and last
 * interaction timestamps (ISO strings). Returns undefined when either
 * timestamp is missing/invalid or the range is negative.
 */
export function computeSessionDurationMs(firstInteraction: string | null | undefined, lastInteraction: string | null | undefined): number | undefined {
	if (!firstInteraction || !lastInteraction) { return undefined; }
	const start = new Date(firstInteraction).getTime();
	const end = new Date(lastInteraction).getTime();
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { return undefined; }
	return end - start;
}

/**
 * Merges `source` model usage into `target` (in-place).
 * Sums token fields and the optional Auto-routing subset independently.
 */
export function addModelUsage(target: ModelUsage, source: ModelUsage): void {
for (const [model, usage] of Object.entries(source)) {
// Defense in depth: a source built from parsed JSON can carry an own "__proto__"
// key (e.g. via a computed property) — see protoGuard.ts.
if (isUnsafeObjectKey(model)) { continue; }
// Own-property check: a model id such as "toString" must not resolve to an inherited member.
if (!Object.hasOwn(target, model) || !target[model]) { target[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
target[model].inputTokens += usage.inputTokens;
target[model].outputTokens += usage.outputTokens;
if (usage.cachedReadTokens !== undefined) {
target[model].cachedReadTokens = (target[model].cachedReadTokens ?? 0) + usage.cachedReadTokens;
}
if (usage.cacheCreationTokens !== undefined) {
target[model].cacheCreationTokens = (target[model].cacheCreationTokens ?? 0) + usage.cacheCreationTokens;
}
if (usage.cacheCreation1hTokens !== undefined) {
target[model].cacheCreation1hTokens = (target[model].cacheCreation1hTokens ?? 0) + usage.cacheCreation1hTokens;
}
mergeAutoRouting(target[model], usage);
if (usage.thinkingTokens !== undefined) {
target[model].thinkingTokens = (target[model].thinkingTokens ?? 0) + usage.thinkingTokens;
}
if (usage.sessions !== undefined) {
target[model].sessions = (target[model].sessions ?? 0) + usage.sessions;
}
}
}

function mergeAutoRouting(target: ModelUsage[string], source: ModelUsage[string]): void {
	if (!source.autoRouting) { return; }
	const subset: ModelUsage = { subset: { inputTokens: 0, outputTokens: 0, ...target.autoRouting, sessions: 0 } };
	addModelUsage(subset, { subset: { ...source.autoRouting, sessions: 0 } });
	const { sessions: _sessions, ...tokens } = subset.subset;
	target.autoRouting = tokens;
}

function scaleAutoRouting(usage: ModelUsage[string], inputScale: number, outputScale: number): Pick<ModelUsage[string], 'autoRouting'> {
	const auto = usage.autoRouting;
	if (!auto) { return {}; }
	return { autoRouting: {
		inputTokens: Math.round(auto.inputTokens * inputScale),
		outputTokens: Math.round(auto.outputTokens * outputScale),
		...(auto.cachedReadTokens !== undefined ? { cachedReadTokens: Math.round(auto.cachedReadTokens * inputScale) } : {}),
		...(auto.cacheCreationTokens !== undefined ? { cacheCreationTokens: Math.round(auto.cacheCreationTokens * inputScale) } : {}),
		...(auto.cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens: Math.round(auto.cacheCreation1hTokens * inputScale) } : {}),
	} };
}

/**
 * Keep request-derived Auto proportions when debug logs replace the token estimate.
 * Debug model totals have no routing split: cache reads/writes inherit the estimated
 * Auto input share, rather than discounting every request for that model.
 */
export function preserveAutoRouting(source: ModelUsage, replacement: ModelUsage): void {
	for (const [model, usage] of Object.entries(replacement)) {
		const original = source[model];
		if (!original?.autoRouting) { continue; }
		const inputShare = original.inputTokens > 0 ? original.autoRouting.inputTokens / original.inputTokens : 0;
		const outputShare = original.outputTokens > 0 ? original.autoRouting.outputTokens / original.outputTokens : 0;
		const { sessions: _sessions, ...tokens } = usage;
		usage.autoRouting = scaleAutoRouting({ ...usage, autoRouting: tokens }, inputShare, outputShare).autoRouting;
	}
}

/** Reconcile both fresh and cached sessions without dropping request-derived Auto usage. */
export function reconcileDebugLogModelUsage(source: ModelUsage, breakdown: ModelUsage, inputTokens: number, outputTokens: number): ModelUsage {
	const replacement = Object.fromEntries(Object.entries(breakdown).map(([model, usage]) => [model, { ...usage }]));
	preserveAutoRouting(source, replacement);
	return reconcileModelUsageToTotal(Object.keys(replacement).length > 0 ? replacement : source, inputTokens, outputTokens);
}

/**
 * Rescales a per-model usage breakdown so its input/output totals match an
 * authoritative target (e.g. a debug log or OTel export), while preserving each
 * model's relative share of the original breakdown.
 *
 * Needed because "Total tokens" and the per-model `modelUsage` map used for the
 * "Input tokens" / "Output tokens" rows and cost estimates are sometimes derived
 * from different sources that don't always agree — e.g. a debug log's per-request
 * `model` attribute can be missing on some requests, so the per-model breakdown
 * undercounts relative to the debug log's own total. Left unreconciled, Input +
 * Output can end up higher or lower than Total in the UI, and cost estimates
 * (computed from `modelUsage`) inherit the same drift.
 *
 * Any target total not covered by the known models — because `modelUsage` has no
 * usable per-model split at all, or due to rounding — is attributed to a
 * synthetic `unknown` bucket (consistent with how `calculateEstimatedCost`
 * already treats unpriced/unrecognized models: it appears in totals but
 * contributes $0 to cost) so Input + Output always equals the target total.
 */
export function reconcileModelUsageToTotal(modelUsage: ModelUsage, targetInputTokens: number, targetOutputTokens: number): ModelUsage {
	if (targetInputTokens + targetOutputTokens <= 0) { return modelUsage; }
	const currentInput = Object.values(modelUsage).reduce((s, u) => s + u.inputTokens, 0);
	const currentOutput = Object.values(modelUsage).reduce((s, u) => s + u.outputTokens, 0);
	const inputScale = currentInput > 0 ? targetInputTokens / currentInput : 0;
	const outputScale = currentOutput > 0 ? targetOutputTokens / currentOutput : 0;
	const result: ModelUsage = {};
	let scaledInputTotal = 0;
	let scaledOutputTotal = 0;
	for (const [model, usage] of Object.entries(modelUsage)) {
		const inputTokens = Math.round(usage.inputTokens * inputScale);
		const outputTokens = Math.round(usage.outputTokens * outputScale);
		scaledInputTotal += inputTokens;
		scaledOutputTotal += outputTokens;
		result[model] = {
			inputTokens, outputTokens,
			...(usage.cachedReadTokens !== undefined ? { cachedReadTokens: Math.round(usage.cachedReadTokens * inputScale) } : {}),
			...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: Math.round(usage.cacheCreationTokens * inputScale) } : {}),
			...(usage.cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens: Math.round(usage.cacheCreation1hTokens * inputScale) } : {}),
			...scaleAutoRouting(usage, inputScale, outputScale),
			...(usage.sessions !== undefined ? { sessions: usage.sessions } : { sessions: 0 }),
		};
	}
	const residualInput = targetInputTokens - scaledInputTotal;
	const residualOutput = targetOutputTokens - scaledOutputTotal;
	if (residualInput !== 0 || residualOutput !== 0) {
		const unknown = result.unknown ?? { inputTokens: 0, outputTokens: 0, sessions: 0 };
		result.unknown = { ...unknown, inputTokens: unknown.inputTokens + residualInput, outputTokens: unknown.outputTokens + residualOutput };
	}
	return result;
}

/**
 * Reconciles a per-model usage breakdown so its input+output total matches an
 * authoritative session total (e.g. `actualTokens` from a debug log, OTel export,
 * or ecosystem adapter).
 *
 * This is needed when the breakdown source and the total source use different
 * estimation methods — for example, event-based CLI sessions estimate the session
 * total from real output via an input:output ratio, while the per-model breakdown
 * estimates input from accumulated message content scaled by a context-growth factor.
 * In sessions with large user content but small model output, the breakdown input
 * can exceed the session total, causing the details view to show "Input tokens" >
 * "Total tokens".
 *
 * Output counts are treated as authoritative when they do not already exceed the
 * total (the output value usually comes from real API counts); otherwise both input
 * and output are scaled proportionally. Any residual from rounding is swept into the
 * existing `unknown` bucket by `reconcileModelUsageToTotal`.
 */
export function reconcileModelUsageToActualTokens(modelUsage: ModelUsage, actualTokens: number): ModelUsage {
	if (actualTokens <= 0) { return modelUsage; }
	const currentInput = Object.values(modelUsage).reduce((s, u) => s + u.inputTokens, 0);
	const currentOutput = Object.values(modelUsage).reduce((s, u) => s + u.outputTokens, 0);
	const currentTotal = currentInput + currentOutput;
	if (currentTotal === 0) {
		return Object.keys(modelUsage).length === 0
			? { unknown: { inputTokens: actualTokens, outputTokens: 0, sessions: 0 } }
			: modelUsage;
	}
	if (currentTotal === actualTokens) { return modelUsage; }

	if (currentOutput > 0 && currentOutput <= actualTokens) {
		// Preserve the (presumably real) output counts and scale input to fit.
		return reconcileModelUsageToTotal(modelUsage, actualTokens - currentOutput, currentOutput);
	}

	// Proportional scaling of both input and output to the actual total.
	const inputTarget = Math.round(actualTokens * (currentInput / currentTotal));
	const outputTarget = actualTokens - inputTarget;
	return reconcileModelUsageToTotal(modelUsage, inputTarget, outputTarget);
}

/** Sum of input + output tokens across all models in a usage map. */
export function sumModelUsageTokens(modelUsage: ModelUsage): number {
	return Object.values(modelUsage).reduce((s, u) => s + u.inputTokens + u.outputTokens, 0);
}

/** Scale every token field of a usage map by `fraction` (used for per-day distribution). */
export function scaleModelUsage(modelUsage: ModelUsage, fraction: number): ModelUsage {
	return scaleModelUsageInOut(modelUsage, fraction, fraction);
}

/** Scale a usage map's input-side fields (input and cache tokens) by `inputScale` and its output tokens by `outputScale`. */
export function scaleModelUsageInOut(modelUsage: ModelUsage, inputScale: number, outputScale: number): ModelUsage {
	const scaled: ModelUsage = {};
	for (const [model, usage] of Object.entries(modelUsage)) {
		scaled[model] = {
			inputTokens: Math.round(usage.inputTokens * inputScale),
			outputTokens: Math.round(usage.outputTokens * outputScale),
			...(usage.cachedReadTokens !== undefined ? { cachedReadTokens: Math.round(usage.cachedReadTokens * inputScale) } : {}),
			...(usage.cacheCreationTokens !== undefined ? { cacheCreationTokens: Math.round(usage.cacheCreationTokens * inputScale) } : {}),
			...(usage.cacheCreation1hTokens !== undefined ? { cacheCreation1hTokens: Math.round(usage.cacheCreation1hTokens * inputScale) } : {}),
			...scaleAutoRouting(usage, inputScale, outputScale),
			sessions: 0,
		};
	}
	return scaled;
}

/**
 * Last-resort single-day rollup for sessions with no per-request timestamps at all
 * (e.g. an ecosystem adapter with no `getDailyFractions()`, such as Claude Desktop).
 * Buckets the whole session's tokens/interactions under one day, keyed by
 * `activityTimestamp` (mutates `dailyRollups` in place).
 *
 * Callers must pass the session's *last* known activity timestamp (falling back to
 * the first, only if no last timestamp is available) — never `firstInteraction` alone.
 * A multi-day session (started days ago, still active today) must show up as
 * "today"'s activity; bucketing by first-interaction silently buries all
 * subsequent days — including "today" — under the session's start date, making
 * Today/Details period stats show 0 despite real recent activity.
 */
export function computeFallbackDailyRollup(
	dailyRollups: Record<string, DailyRollupEntry>,
	activityTimestamp: string | null,
	tokenResult: { tokens: number; actualTokens?: number; thinkingTokens?: number },
	modelUsage: ModelUsage,
	interactions: number,
): void {
	if (!tokenResult.tokens || !activityTimestamp) { return; }
	try {
		const interactionDate = new Date(activityTimestamp);
		if (isNaN(interactionDate.getTime())) { return; }
		const dayKey = toLocalDayKey(interactionDate);
		const dayModelUsage = scaleModelUsage(modelUsage, 1);
		dailyRollups[dayKey] = {
			tokens: tokenResult.tokens,
			actualTokens: tokenResult.actualTokens || 0,
			thinkingTokens: tokenResult.thinkingTokens || 0,
			cachedReadTokens: 0,
			interactions: Math.max(1, interactions),
			modelUsage: dayModelUsage,
		};
	} catch { /* ignore */ }
}

/**
 * Distributes a session-level model usage breakdown across the session's daily
 * rollups, weighted by each day's interaction count, and re-syncs each day's
 * `actualTokens` to that day's distributed input+output total.
 *
 * Re-syncing `actualTokens` is the critical part: period stats derive "Total
 * tokens" from each rollup's `actualTokens`/`tokens` but "Input/Output tokens"
 * from the rollup's `modelUsage`. When a debug log upgrades the per-model
 * breakdown to (much larger) exact API totals, leaving the rollup's token
 * counts at their old session-file estimate makes Input exceed Total in every
 * period view. Setting `actualTokens` from the same distributed usage keeps
 * the two sources consistent by construction.
 *
 * Returns undefined when the rollups have no interactions to weight by
 * (callers should keep their existing rollups in that case).
 */
export function distributeModelUsageToDays(
	dailyRollups: Record<string, DailyRollupEntry>,
	sessionModelUsage: ModelUsage,
): Record<string, DailyRollupEntry> | undefined {
	const totalInteractions = Object.values(dailyRollups).reduce((s, dr) => s + dr.interactions, 0);
	if (totalInteractions <= 0) { return undefined; }
	const result: Record<string, DailyRollupEntry> = {};
	for (const [dayKey, dayRollup] of Object.entries(dailyRollups)) {
		const fraction = dayRollup.interactions / totalInteractions;
		const dayModelUsage = scaleModelUsage(sessionModelUsage, fraction);
		result[dayKey] = { ...dayRollup, modelUsage: dayModelUsage, actualTokens: sumModelUsageTokens(dayModelUsage) };
	}
	return result;
}

/**
 * Distributes a session-level exact Copilot cost (from a debug log's nano-AIU) across
 * the session's daily rollups, weighted by each day's interaction count — the same
 * weighting `distributeModelUsageToDays` uses. Any `copilotExactCostDollars` already
 * on a rollup (derived from the session file) is replaced, not added to, so the
 * debug-log value wins without double counting; the per-day values sum to
 * `exactCostDollars`. `aggregatePeriodStats` reads exact cost from rollups only, so
 * without this a debug-log-only exact cost never reaches the period totals.
 *
 * Returns undefined when there is no positive cost or no interactions to weight by
 * (callers should keep their existing rollups in that case).
 */
export function distributeExactCostToDays(
	dailyRollups: Record<string, DailyRollupEntry>,
	exactCostDollars: number,
): Record<string, DailyRollupEntry> | undefined {
	if (!(exactCostDollars > 0)) { return undefined; }
	const totalInteractions = Object.values(dailyRollups).reduce((s, dr) => s + dr.interactions, 0);
	if (totalInteractions <= 0) { return undefined; }
	const result: Record<string, DailyRollupEntry> = {};
	for (const [dayKey, dayRollup] of Object.entries(dailyRollups)) {
		result[dayKey] = { ...dayRollup, copilotExactCostDollars: exactCostDollars * (dayRollup.interactions / totalInteractions) };
	}
	return result;
}

/**
 * Merges `source` language usage into `target` (in-place).
 */
export function addLanguageUsage(target: LanguageUsage, source: LanguageUsage): void {
	for (const [ext, usage] of Object.entries(source)) {
		// Extensions come from parsed session data and caches — see protoGuard.ts.
		if (isUnsafeObjectKey(ext)) { continue; }
		if (!Object.hasOwn(target, ext) || !target[ext]) { target[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		target[ext].linesAdded += usage.linesAdded;
		target[ext].linesRemoved += usage.linesRemoved;
	}
}

/**
 * The `repositoryUsage` key for a session's repository: "Unknown" when there is none, and also
 * when the name is an unsafe object key. Repository names come from session metadata and
 * workspace folder names, so `__proto__` would otherwise index Object.prototype and pollute
 * every plain object in the process — see protoGuard.ts. Every daily-stats path uses this.
 */
export function repositoryKey(repository: string | undefined | null): string {
	return repository && !isUnsafeObjectKey(repository) ? repository : 'Unknown';
}

function updateLocUsage(usage: { linesAdded?: number; linesRemoved?: number }, linesAdded: number, linesRemoved: number): void {
	usage.linesAdded = (usage.linesAdded ?? 0) + linesAdded;
	usage.linesRemoved = (usage.linesRemoved ?? 0) + linesRemoved;
}

/**
 * The session-level lines-of-code fields a host stores from a usage analysis.
 *
 * "Not measured" and "measured, zero" are different things and must never merge: a session whose
 * adapter cannot detect edits leaves `editScope.linesAdded`/`linesRemoved` undefined and returns
 * `{}` here (the stored fields stay absent); a session whose adapter can detect edits stores real
 * numbers, 0 included. A deletion-only session (e.g. an `edit` with an empty `new_str`) is a
 * measurement too. Shared by the extension's session analyzer and the CLI.
 */
export function sessionLocFromUsageAnalysis(usageAnalysis: Pick<SessionUsageAnalysis, 'editScope'> | undefined): Pick<SessionFileCache, 'linesAdded' | 'linesRemoved' | 'languageUsage'> {
	const editScope = usageAnalysis?.editScope;
	if (!editScope || (editScope.linesAdded === undefined && editScope.linesRemoved === undefined)) { return {}; }
	const linesAdded = Math.max(0, editScope.linesAdded ?? 0);
	const linesRemoved = Math.max(0, editScope.linesRemoved ?? 0);
	return {
		linesAdded,
		linesRemoved,
		...(editScope.languageUsage && (linesAdded > 0 || linesRemoved > 0) ? { languageUsage: editScope.languageUsage } : {}),
	};
}

/**
 * Attributes session-level LOC data to the given daily stats entry (unmeasured sessions are skipped, so the totals cover measured sessions only).
 * Updates totals, editorUsage LOC fields, repositoryUsage LOC fields, and languageUsage.
 */
function attributeLocToDay(dailyEntry: DailyTokenStats, sessionData: Pick<SessionFileCache, 'linesAdded' | 'linesRemoved' | 'languageUsage'>, editorType: string, repository: string): void {
	// A measured 0 is recorded (it marks the editor as measured); only an unmeasured session is skipped.
	if (sessionData.linesAdded === undefined && sessionData.linesRemoved === undefined) { return; }
	const linesAdded = sessionData.linesAdded ?? 0;
	const linesRemoved = sessionData.linesRemoved ?? 0;
	updateLocUsage(dailyEntry, linesAdded, linesRemoved);
	if (!Object.hasOwn(dailyEntry.editorUsage, editorType) || !dailyEntry.editorUsage[editorType]) { dailyEntry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
	updateLocUsage(dailyEntry.editorUsage[editorType], linesAdded, linesRemoved);
	if (!Object.hasOwn(dailyEntry.repositoryUsage, repository) || !dailyEntry.repositoryUsage[repository]) { dailyEntry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
	updateLocUsage(dailyEntry.repositoryUsage[repository], linesAdded, linesRemoved);
	if (sessionData.languageUsage) {
		if (!dailyEntry.languageUsage) { dailyEntry.languageUsage = {}; }
		addLanguageUsage(dailyEntry.languageUsage, sessionData.languageUsage);
	}
}

/**
 * Each call increments `sessions` by 1 regardless of token count, unless `countSession` is
 * false (a later day of a session this period already counted). `interactions` accumulates
 * only when supplied, so callers that don't track it leave the field unset.
 */
export function addEditorUsage(target: EditorUsage, editorType: string, tokens: number, interactions?: number, countSession: boolean = true): void {
if (!Object.hasOwn(target, editorType) || !target[editorType]) { target[editorType] = { tokens: 0, sessions: 0 }; }
target[editorType].tokens += tokens;
if (countSession) { target[editorType].sessions += 1; }
if (interactions !== undefined) { target[editorType].interactions = (target[editorType].interactions ?? 0) + interactions; }
}

/** UTC date-range keys derived from a single reference instant (`now`). */
export interface UtcDateRanges {
/** YYYY-MM-DD key for "today" in UTC. */
todayUtcKey: string;
/** YYYY-MM-DD key for the first day of the current calendar month in UTC. */
monthUtcStartKey: string;
/** YYYY-MM-DD key for the first day of the previous calendar month in UTC. */
lastMonthUtcStartKey: string;
/** YYYY-MM-DD key for the last day of the previous calendar month in UTC. */
lastMonthUtcEndKey: string;
/** YYYY-MM-DD key for the start of the rolling 30-day window in UTC. */
last30DaysUtcStartKey: string;
/** Unix timestamp (ms) for the start of the rolling 30-day window.
 *  Session files with mtime < this value are outside the 30-day window. */
last30DaysStartMs: number;
/** Unix timestamp (ms) for the first day of the previous calendar month (UTC midnight).
 *  Used as the file-load cutoff for "Previous Month" stats so April 1–12 sessions
 *  are not excluded when today falls in the first half of the following month. */
lastMonthStartMs: number;
}

/**
 * Computes the local-calendar date-range boundaries used for period attribution.
 *
 * All calculations use the local timezone so that "today", "this month", and
 * "last 30 days" reflect the user's local clock rather than UTC. This prevents
 * counters from resetting at UTC midnight for users in non-UTC timezones.
 *
 * The 30-day window is derived from `getTimeWindowStartDate('last30', now)` —
 * the same helper the Recent Sessions lookback selector and the chart's rolling
 * windows use — rather than reimplementing "N days back" here. The two used to
 * disagree by one day (this function started the window at `now - 30`, that
 * helper at `now - 30 + 1`, i.e. 31 vs. 30 calendar dates), so a session active
 * exactly on the older boundary day could be counted in a "Last 30 Days" total
 * without appearing in a same-labelled Recent Sessions list. Sharing one
 * implementation makes that class of drift impossible instead of merely tested.
 */
export function computeUtcDateRanges(now: Date): UtcDateRanges {
const todayUtcKey = toLocalDayKey(now);

const monthUtcStartKey = toLocalDayKey(new Date(now.getFullYear(), now.getMonth(), 1));

const lastMonthLastDay = new Date(now.getFullYear(), now.getMonth(), 0); // day 0 = last day of previous month
const lastMonthUtcEndKey = toLocalDayKey(lastMonthLastDay);
const lastMonthUtcStartKey = toLocalDayKey(new Date(lastMonthLastDay.getFullYear(), lastMonthLastDay.getMonth(), 1));

// Non-null assertion: 'last30' is always defined in ROLLING_WINDOW_DAYS, so
// getTimeWindowStartDate only returns null for 'allTime'/an unknown window.
const last30DaysStart = getTimeWindowStartDate('last30', now)!;
const last30DaysUtcStartKey = toLocalDayKey(last30DaysStart);
const last30DaysStartMs = last30DaysStart.getTime();

const lastMonthStart = new Date(lastMonthLastDay.getFullYear(), lastMonthLastDay.getMonth(), 1);
const lastMonthStartMs = lastMonthStart.getTime();

return {
todayUtcKey,
monthUtcStartKey,
lastMonthUtcStartKey,
lastMonthUtcEndKey,
last30DaysUtcStartKey,
last30DaysStartMs,
lastMonthStartMs,
};
}

export interface SessionAggregateInput {
editorType: string;
sessionData: SessionFileCache;
mtime: number; // ms since epoch (from fs.stat().mtime.getTime())
/**
 * Pre-merged last-interaction ISO timestamp.
 * Callers should pass `sessionData.lastInteraction || details.lastInteraction`.
 * When absent or null the file `mtime` is used as the attribution timestamp.
 */
lastInteraction?: string | null;
/**
 * The session's file path (or virtual path). Lets the aggregation recognise a sub-agent
 * transcript, which adds its tokens but is not counted as a session (sessionCounting.ts), and
 * gives the session an opaque id so a multi-day session is counted once per window.
 */
sessionFile?: string;
}

/** Running totals for a single time window (today / month / last-month / last-30-days). */
export interface PeriodAccumulator {
tokens: number;
thinkingTokens: number;
cachedTokens: number;
estimatedTokens: number;
/** Estimated tokens of only the sessions that report actual tokens (denominator-matched service overhead). */
estimatedTokensWithActual: number;
actualTokens: number;
sessions: number;
interactions: number;
modelUsage: ModelUsage;
editorUsage: EditorUsage;
/** Per-editor model usage breakdown — mirrors DailyTokenStats.editorModelUsage. Used to compute accurate cost-by-billing-group totals for the period. */
editorModelUsage: { [editor: string]: ModelUsage };
/** Sum of exact Copilot billing costs (in USD) for sessions that have nanoAiu data. */
exactCopilotCostDollars: number;
/** Model usage for Copilot-surface sessions that do NOT have exact nanoAiu billing data (used as fallback for Copilot cost estimate). Non-Copilot surfaces (Claude Code, Gemini CLI, …) are excluded — they bill their own provider. */
modelUsageNoExact: ModelUsage;
/** Number of sessions in this period with 1+ sub-agent tool calls (`SessionFileCache.subAgentCalls`). */
subAgentSessions: number;
}

/** Result returned by `aggregatePeriodStats`. */
export interface AggregateResult {
todayStats: PeriodAccumulator;
monthStats: PeriodAccumulator;
lastMonthStats: PeriodAccumulator;
last30DaysStats: PeriodAccumulator;
dailyStatsMap: Map<string, DailyTokenStats>;
/** Number of sessions that contributed nothing to the last-30-days window. */
skippedCount: number;
}

export function makePeriodAccumulator(): PeriodAccumulator {
return {
tokens: 0,
thinkingTokens: 0,
cachedTokens: 0,
estimatedTokens: 0,
estimatedTokensWithActual: 0,
actualTokens: 0,
sessions: 0,
interactions: 0,
modelUsage: {},
editorUsage: {},
editorModelUsage: {},
exactCopilotCostDollars: 0,
modelUsageNoExact: {},
subAgentSessions: 0,
};
}

interface PeriodAccumulators {
	todayStats: PeriodAccumulator;
	monthStats: PeriodAccumulator;
	lastMonthStats: PeriodAccumulator;
	last30DaysStats: PeriodAccumulator;
}

function getOrCreateDailyEntry(dailyStatsMap: Map<string, DailyTokenStats>, dayKey: string): DailyTokenStats {
	if (!dailyStatsMap.has(dayKey)) {
		dailyStatsMap.set(dayKey, { date: dayKey, tokens: 0, sessions: 0, interactions: 0, modelUsage: {}, editorUsage: {}, repositoryUsage: {}, taskCategoryUsage: {} });
	}
	return dailyStatsMap.get(dayKey)!;
}

/**
 * Folds a session/day's task-category attribution into the daily entry. Shared by both
 * aggregation paths in this file and by extension.ts's own daily-stats path (`addUsageToDailyEntry`
 * in extension.ts calls this instead of keeping a second copy of the same algorithm), so a fix here
 * can't drift out of sync between the periodic-refresh and full-refresh pipelines.
 *
 * The chart's "By Task" split (buildTaskCategoryTokenDatasets/SessionDatasets/CostDatasets in
 * chartDataBuilder.ts) reads taskCategoryTokens/taskCategorySessions/taskCategoryModelUsage, not
 * taskCategoryUsage below — without them the periodic-refresh path (aggregatePeriodStats, used by
 * calculateDetailedStats()) silently wipes the chart's task-category token/cost/session bars every
 * time it overwrites the recent day range in lastFullDailyStats (see mergeIntoFullDailyStats in
 * extension.ts). Weighted by taskCategoryShares when available, falling back to the primary
 * category and then "Conversation" — so a mixed session's tokens/sessions/cost split across
 * categories instead of collapsing onto one. `taskCategory` is also the only source for
 * taskCategoryUsage (consumed by efficiencyAnalysis.ts's model task-mix comparison), so callers
 * should pass their best-known category here even when it only comes from a broader fallback (e.g.
 * the session's overall category when a specific day has no per-day classification of its own).
 */
export function addTaskCategoryToDailyEntry(entry: DailyTokenStats, tokens: number, modelUsage: ModelUsage, taskCategory?: TaskCategory, taskCategoryShares?: TaskCategoryBreakdown): void {
	// taskCategory/taskCategoryShares ultimately come from cached/parsed session data, same as
	// the "model" keys addModelUsage already guards — see protoGuard.ts. A malformed/tampered
	// "__proto__" category would otherwise index Object.prototype and corrupt every plain object
	// in the process, so treat it as unrecognised data and skip it, same as any other bad key.
	// safeTaskCategory also backstops the fallback below: an unsafe taskCategory must not become
	// the sole (and therefore filtered-out) entry in `shares`, which would leave every chart map
	// empty for this entry instead of falling back to "Conversation".
	const safeTaskCategory = taskCategory && !isUnsafeObjectKey(taskCategory) ? taskCategory : undefined;
	if (safeTaskCategory) { addTaskCategoryUsage(entry, safeTaskCategory, tokens); }
	ensureTaskCategoryChartMaps(entry);
	const shares = resolveTaskCategoryShares(safeTaskCategory, taskCategoryShares);
	for (const [category, shareRaw] of Object.entries(shares)) {
		if (isUnsafeObjectKey(category)) { continue; }
		const share = Number(shareRaw) || 0;
		if (share <= 0) { continue; }
		addTaskCategoryShare(entry, category as TaskCategory, share, tokens, modelUsage);
	}
}

/** Adds one session's tokens to `taskCategoryUsage` (efficiencyAnalysis.ts's task-mix input). */
function addTaskCategoryUsage(entry: DailyTokenStats, category: TaskCategory, tokens: number): void {
	if (!entry.taskCategoryUsage) { entry.taskCategoryUsage = {}; }
	if (!Object.hasOwn(entry.taskCategoryUsage, category) || !entry.taskCategoryUsage[category]) { entry.taskCategoryUsage[category] = { tokens: 0, sessions: 0 }; }
	entry.taskCategoryUsage[category].tokens += tokens;
	entry.taskCategoryUsage[category].sessions += 1;
}

/**
 * Picks the category weights to attribute by: the breakdown when it has any positive share, else
 * the (safe) primary category, else "Conversation".
 */
export function resolveTaskCategoryShares(safeTaskCategory: TaskCategory | undefined, taskCategoryShares: TaskCategoryBreakdown | undefined): Partial<Record<string, number>> {
	// TaskCategoryBreakdown is always a full, all-categories map (see taskClassification.ts), so
	// Object.keys(...).length is always 12 — checking it alone would treat an all-zero breakdown
	// as "meaningful" and skip every category below, leaving no attribution at all. Require at
	// least one positive share instead.
	const hasPositiveShare = taskCategoryShares && Object.values(taskCategoryShares).some(v => Number(v) > 0);
	if (hasPositiveShare) { return taskCategoryShares!; }
	return safeTaskCategory ? { [safeTaskCategory]: 1 } : { Conversation: 1 };
}

/** Adds one category's weighted share of a session to the chart's "By Task" maps. */
function addTaskCategoryShare(entry: DailyTokenStats, cat: TaskCategory, share: number, tokens: number, modelUsage: ModelUsage): void {
	const { taskCategoryTokens, taskCategorySessions, taskCategoryModelUsage } = ensureTaskCategoryChartMaps(entry);
	// Own-property reads: a parsed or cached category such as "toString" must not resolve to an
	// inherited member (adding a number to a function would store a string).
	taskCategoryTokens[cat] = ((Object.hasOwn(taskCategoryTokens, cat) && taskCategoryTokens[cat]) || 0) + (tokens * share);
	taskCategorySessions[cat] = ((Object.hasOwn(taskCategorySessions, cat) && taskCategorySessions[cat]) || 0) + share;
	if (!Object.hasOwn(taskCategoryModelUsage, cat) || !taskCategoryModelUsage[cat]) { taskCategoryModelUsage[cat] = {}; }
	addModelUsage(taskCategoryModelUsage[cat]!, scaleModelUsage(modelUsage, share));
}

/**
 * Creates the chart's "By Task" maps when missing. Always runs for every entry, even when no share
 * survives filtering, so callers see empty maps rather than undefined.
 */
function ensureTaskCategoryChartMaps(entry: DailyTokenStats): Required<Pick<DailyTokenStats, 'taskCategoryTokens' | 'taskCategorySessions' | 'taskCategoryModelUsage'>> {
	if (!entry.taskCategoryTokens) { entry.taskCategoryTokens = {}; }
	if (!entry.taskCategorySessions) { entry.taskCategorySessions = {}; }
	if (!entry.taskCategoryModelUsage) { entry.taskCategoryModelUsage = {}; }
	return { taskCategoryTokens: entry.taskCategoryTokens, taskCategorySessions: entry.taskCategorySessions, taskCategoryModelUsage: entry.taskCategoryModelUsage };
}

/** Whether a day entry counts the session being added, and under which opaque id (see sessionCounting.ts). */
export interface SessionCounting { countSession: boolean; sessionId?: string }

/** The counting rule for one session: whether it is a session at all, and its opaque id. */
/** {@link sessionCountingFor} for a cached session file's totals. */
export function sessionCountingForCache(sessionData: Pick<SessionFileCache, 'tokens' | 'actualTokens' | 'interactions'>, file: string | undefined): SessionCounting {
	return sessionCountingFor(preferActualTokens(sessionData.actualTokens, sessionData.tokens), sessionData.interactions, file);
}

export function sessionCountingFor(tokens: number, interactions: number, file: string | undefined): SessionCounting {
	const countSession = sessionCountsAsSession({ tokens, interactions, file });
	return { countSession, ...(countSession && file ? { sessionId: opaqueSessionId(file) } : {}) };
}

/** Adds the session to the day when it counts as one (and remembers its id); returns 1 or 0 for the `sessions` counters. */
export function recordDaySession(entry: DailyTokenStats, counting: SessionCounting): number {
	if (!counting.countSession) { return 0; }
	if (counting.sessionId) { addSessionIdToDay(entry, counting.sessionId); }
	return 1;
}

/** Records the day's session id under every model it used; see `DailyTokenStats.modelSessionIds`. */
export function recordModelSessionIds(entry: DailyTokenStats, models: string[], counting: SessionCounting): void {
	if (!counting.countSession || !counting.sessionId) { return; }
	const byModel = entry.modelSessionIds ?? (entry.modelSessionIds = {});
	for (const model of models) {
		// Model ids come from session data; see protoGuard.ts.
		if (isUnsafeObjectKey(model)) { continue; }
		const ids = Object.hasOwn(byModel, model) ? byModel[model] : (byModel[model] = []);
		if (!ids.includes(counting.sessionId)) { ids.push(counting.sessionId); }
	}
}

function addToDailyEntry(entry: DailyTokenStats, tokens: number, interactions: number, editorType: string, repository: string, modelUsage: ModelUsage, taskCategory: TaskCategory | undefined, taskCategoryShares: TaskCategoryBreakdown | undefined, counting: SessionCounting): void {
	const n = recordDaySession(entry, counting);
	entry.tokens += tokens; entry.sessions += n; entry.interactions += interactions;
	if (!Object.hasOwn(entry.editorUsage, editorType) || !entry.editorUsage[editorType]) { entry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
	entry.editorUsage[editorType].tokens += tokens; entry.editorUsage[editorType].sessions += n;
	// Keep the per-editor turn count in step with the day total. The Efficiency
	// view's editor filter divides by it, so a path that updated the day but not
	// the editor slice would silently read as "0 turns" for that editor.
	entry.editorUsage[editorType].interactions = (entry.editorUsage[editorType].interactions ?? 0) + interactions;
	if (!Object.hasOwn(entry.repositoryUsage, repository) || !entry.repositoryUsage[repository]) { entry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
	entry.repositoryUsage[repository].tokens += tokens; entry.repositoryUsage[repository].sessions += n;
	addModelUsage(entry.modelUsage, modelUsage);
	for (const model of Object.keys(modelUsage)) {
		// addModelUsage skips unsafe keys, so they have no entry here — see protoGuard.ts.
		if (isUnsafeObjectKey(model)) { continue; }
		if (!entry.modelUsage[model].sessions) { entry.modelUsage[model].sessions = 0; }
		entry.modelUsage[model].sessions += n;
	}
	recordModelSessionIds(entry, Object.keys(modelUsage), counting);
	if (!entry.editorModelUsage) { entry.editorModelUsage = {}; }
	if (!Object.hasOwn(entry.editorModelUsage, editorType) || !entry.editorModelUsage[editorType]) { entry.editorModelUsage[editorType] = {}; }
	addModelUsage(entry.editorModelUsage[editorType], modelUsage);
	for (const model of Object.keys(modelUsage)) {
		if (isUnsafeObjectKey(model)) { continue; }
		if (!entry.editorModelUsage[editorType][model].sessions) { entry.editorModelUsage[editorType][model].sessions = 0; }
		entry.editorModelUsage[editorType][model].sessions += n;
	}
	addTaskCategoryToDailyEntry(entry, tokens, modelUsage, taskCategory, taskCategoryShares);
}

/**
 * One session's contribution to the per-day stats that feed `buildChartData()`
 * (src/chartDataBuilder.ts), for hosts that do not keep a `SessionFileCache` —
 * the CLI, and the desktop app through it.
 *
 * `dailyFractions` maps a local day key ("YYYY-MM-DD") to the share of the session
 * that day carries; the shares should sum to 1.
 */
export interface DailyStatsSessionContribution {
	editorType: string;
	/** Repository URL or name; empty/absent is recorded as "Unknown", as in the extension. */
	repository?: string;
	/** Effective session tokens — see {@link preferActualTokens}. */
	tokens: number;
	interactions: number;
	modelUsage: ModelUsage;
	dailyFractions: Record<string, number>;
	/**
	 * Counted turns per day, when `dailyFractions` are token shares rather than turn shares (a
	 * Copilot CLI session placed by its dated usage records); each day then keeps its own turns.
	 */
	dailyInteractions?: Record<string, number>;
	/**
	 * Each day's own model usage, when the session was placed by its usage records (see
	 * buildExactDailyRollups); a day then gets its own models instead of a token share of all.
	 */
	dailyModelUsage?: Record<string, ModelUsage>;
	taskCategory?: TaskCategory;
	taskCategoryShares?: TaskCategoryBreakdown;
	linesAdded?: number;
	linesRemoved?: number;
	languageUsage?: LanguageUsage;
	/** The session's file path; see {@link SessionAggregateInput.sessionFile}. */
	file?: string;
}

/** A day's model usage: its own when the session keeps per-day model usage, else the session's scaled by the day's share. */
export function dayModelUsageOf(modelUsage: ModelUsage, dailyModelUsage: Record<string, ModelUsage> | undefined, dayKey: string, fraction: number): ModelUsage {
	if (dailyModelUsage) { return Object.hasOwn(dailyModelUsage, dayKey) ? dailyModelUsage[dayKey] : {}; }
	return fraction > 0 ? scaleModelUsage(modelUsage, fraction) : {};
}

/**
 * Folds one session into `dailyStatsMap` (keyed by day), splitting tokens, model usage and
 * interactions across its days the same way the extension's per-day rollups do, and landing
 * session-level lines of code on the session's last active day.
 *
 * This is the daily aggregation every non-extension host must use, so the Chart view gets the
 * same repository / language / task-category / lines-of-code data everywhere (#2316).
 */
/**
 * The days a session was active on — keys of `dailyFractions` with a positive share, oldest
 * first, as `[dayKey, fraction]`. Its last entry is the session's last active day, where
 * session-level signals (lines of code, efficiency counters) are attributed. Choosing that day
 * from the stats map instead could land on a day another session created but this one had no
 * share of.
 */
export function activeSessionDays(dailyFractions: Record<string, number>): Array<[string, number]> {
	return Object.keys(dailyFractions)
		.filter(k => !isUnsafeObjectKey(k))
		.map((k): [string, number] => [k, Number(dailyFractions[k]) || 0])
		.filter(([, fraction]) => fraction > 0)
		.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * The days with a token share, plus — when turns are counted per day — the days with turns and no
 * tokens (a turn whose calls were not recorded, or that used none), and the days of a session's
 * per-day usage (`dailyModelUsage`) that have none, such as a day only billed: each with a share
 * of 0, so they keep their turns (and get the day entry their cost lands on) without tokens.
 * Oldest first.
 */
export function daysWithTokensOrTurns(activeDays: Array<[string, number]>, dailyInteractions: Record<string, number> | undefined, dailyModelUsage: Record<string, ModelUsage> | undefined): Array<[string, number]> {
	if (!dailyInteractions && !dailyModelUsage) { return activeDays; }
	const days = new Map(activeDays);
	const add = (dayKey: string) => { if (!isUnsafeObjectKey(dayKey) && !days.has(dayKey)) { days.set(dayKey, 0); } };
	for (const [dayKey, turns] of Object.entries(dailyInteractions ?? {})) { if (Number(turns) > 0) { add(dayKey); } }
	for (const dayKey of Object.keys(dailyModelUsage ?? {})) { add(dayKey); }
	return [...days].sort(([a], [b]) => a.localeCompare(b));
}

export function addSessionToDailyStats(dailyStatsMap: Map<string, DailyTokenStats>, session: DailyStatsSessionContribution): void {
	const repository = repositoryKey(session.repository);
	const activeDays = activeSessionDays(session.dailyFractions);
	// Same per-day interaction split as the extension's fraction-based rollups
	// (computeRollupsFromFractions in vscode-extension/src/analysis/sessionFileAnalyzer.ts).
	const totalInteractions = Math.max(1, session.interactions);
	const counting = sessionCountingFor(session.tokens, session.interactions, session.file);
	const days = daysWithTokensOrTurns(activeDays, session.dailyInteractions, session.dailyModelUsage);
	for (const [dayKey, fraction] of days) {
		const entry = getOrCreateDailyEntry(dailyStatsMap, dayKey);
		addToDailyEntry(
			entry,
			Math.round(session.tokens * fraction),
			session.dailyInteractions
				? (Object.hasOwn(session.dailyInteractions, dayKey) ? session.dailyInteractions[dayKey] : 0)
				: Math.max(1, Math.round(totalInteractions * fraction)),
			session.editorType,
			repository,
			dayModelUsageOf(session.modelUsage, session.dailyModelUsage, dayKey, fraction),
			session.taskCategory,
			session.taskCategoryShares,
			counting,
		);
	}
	// The session's last active day, a later day with turns and no tokens included, as the extension's
	// rollup walk does (periodStatsService.accumulateDailyRollups).
	const lastDay = days.at(-1)?.[0];
	if (lastDay) { attributeLocToDay(dailyStatsMap.get(lastDay)!, session, session.editorType, repository); }
}

/** The values of a day-keyed stats map, oldest first — the input shape `buildChartData()` takes. */
export function sortedDailyStats(dailyStatsMap: Map<string, DailyTokenStats>): DailyTokenStats[] {
	return Array.from(dailyStatsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Drops models served by a user-configured custom endpoint (BYOK) from a model-usage map.
 * Those requests go straight to the user's own endpoint with their own key, so they are
 * billed by that provider and must stay out of the GitHub Copilot cost estimate — they are
 * reported under their own provider group instead.
 */
function withoutCustomEndpointModels(modelUsage: ModelUsage): ModelUsage {
	const entries = Object.entries(modelUsage);
	if (!entries.some(([model]) => getCustomProviderGroup(model))) { return modelUsage; }
	const filtered: ModelUsage = {};
	for (const [model, usage] of entries) {
		if (!getCustomProviderGroup(model)) { filtered[model] = usage; }
	}
	return filtered;
}

export interface CopilotCostAccumulator {
	exactCopilotCostDollars: number;
	modelUsageNoExact: ModelUsage;
}

/** Accumulates exact Copilot charges, or estimated usage only for Copilot surfaces without exact billing. */
export function accumulateCopilotCost(
	acc: CopilotCostAccumulator,
	editorType: string,
	modelUsage: ModelUsage,
	copilotExactCostDollars?: number,
): void {
	if (copilotExactCostDollars !== undefined) {
		acc.exactCopilotCostDollars += copilotExactCostDollars;
	} else if (COPILOT_EDITOR_NAMES.has(editorType)) {
		// Direct-provider sessions bill their own vendor, and custom endpoints are excluded.
		addModelUsage(acc.modelUsageNoExact, withoutCustomEndpointModels(modelUsage));
	}
}

export function accumulatePeriod(acc: PeriodAccumulator, tokens: number, estimated: number, actual: number, thinking: number, cached: number, interactions: number, countSession: boolean, editorType: string, modelUsage: ModelUsage, copilotExactCostDollars?: number): void {
	acc.tokens += tokens; acc.estimatedTokens += estimated; acc.actualTokens += actual;
	if (actual > 0) { acc.estimatedTokensWithActual += estimated; }
	acc.thinkingTokens += thinking; acc.cachedTokens += cached; acc.interactions += interactions;
	if (countSession) { acc.sessions += 1; }
	addEditorUsage(acc.editorUsage, editorType, tokens, interactions, countSession);
	addModelUsage(acc.modelUsage, modelUsage);
	if (!Object.hasOwn(acc.editorModelUsage, editorType) || !acc.editorModelUsage[editorType]) { acc.editorModelUsage[editorType] = {}; }
	addModelUsage(acc.editorModelUsage[editorType], modelUsage);
	accumulateCopilotCost(acc, editorType, modelUsage, copilotExactCostDollars);
}

function processOneRollupDay(dayKey: string, dayRollup: any, flags: { addedToLast30Days: boolean; addedToMonth: boolean; addedToLastMonth: boolean; addedToToday: boolean; counting: SessionCounting }, acc: PeriodAccumulators, dates: UtcDateRanges, editorType: string, dailyStatsMap: Map<string, DailyTokenStats>, repository: string, sessionTaskCategoryFallback?: TaskCategory): void {
	const inLast30Days = dayKey >= dates.last30DaysUtcStartKey;
	const inLastMonth = dayKey >= dates.lastMonthUtcStartKey && dayKey <= dates.lastMonthUtcEndKey;
	if (!inLast30Days && !inLastMonth) { return; }
	const dayTokens = dayRollup.actualTokens > 0 ? dayRollup.actualTokens : dayRollup.tokens;
	const dayInteractions = dayRollup.interactions;
	const cached = dayRollup.cachedReadTokens ?? 0;
	if (inLast30Days) {
		const entry = getOrCreateDailyEntry(dailyStatsMap, dayKey);
		// Per-day shares/primary category (mirrors extension.ts's rollup-path call to
		// addUsageToDailyEntry) — a multi-category session is split across categories per
		// day instead of collapsing the whole session onto one. Falls back to the session's
		// overall category (rather than silently dropping to "Conversation") for a day
		// rollup that predates per-day task classification.
		const taskCategory = dayRollup.primaryTaskCategory ?? sessionTaskCategoryFallback;
		addToDailyEntry(entry, dayTokens, dayInteractions, editorType, repository, dayRollup.modelUsage, taskCategory, dayRollup.taskCategoryShares, flags.counting);
		accumulatePeriod(acc.last30DaysStats, dayTokens, dayRollup.tokens, dayRollup.actualTokens, dayRollup.thinkingTokens, cached, dayInteractions, flags.counting.countSession && !flags.addedToLast30Days, editorType, dayRollup.modelUsage, dayRollup.copilotExactCostDollars);
		flags.addedToLast30Days = true;
	}
	if (dayKey >= dates.monthUtcStartKey) {
		accumulatePeriod(acc.monthStats, dayTokens, dayRollup.tokens, dayRollup.actualTokens, dayRollup.thinkingTokens, cached, dayInteractions, flags.counting.countSession && !flags.addedToMonth, editorType, dayRollup.modelUsage, dayRollup.copilotExactCostDollars);
		flags.addedToMonth = true;
		if (dayKey === dates.todayUtcKey) {
			accumulatePeriod(acc.todayStats, dayTokens, dayRollup.tokens, dayRollup.actualTokens, dayRollup.thinkingTokens, cached, dayInteractions, flags.counting.countSession && !flags.addedToToday, editorType, dayRollup.modelUsage, dayRollup.copilotExactCostDollars);
			flags.addedToToday = true;
		}
	} else if (inLastMonth) {
		accumulatePeriod(acc.lastMonthStats, dayTokens, dayRollup.tokens, dayRollup.actualTokens, dayRollup.thinkingTokens, cached, dayInteractions, flags.counting.countSession && !flags.addedToLastMonth, editorType, dayRollup.modelUsage, dayRollup.copilotExactCostDollars);
		flags.addedToLastMonth = true;
	}
}

/** Flags tracking which periods a session has already been counted into (rollup path), or should be counted into (fallback path). */
type SubAgentPeriodFlags = { today: boolean; month: boolean; lastMonth: boolean; last30Days: boolean };

/** Counts a session with sub-agent tool calls once into each period accumulator it participated in. */
function bumpSubAgentSessions(sessionData: SessionFileCache, acc: PeriodAccumulators, flags: SubAgentPeriodFlags): void {
	if ((sessionData.subAgentCalls ?? 0) <= 0) { return; }
	if (flags.today) { acc.todayStats.subAgentSessions += 1; }
	if (flags.month) { acc.monthStats.subAgentSessions += 1; }
	if (flags.lastMonth) { acc.lastMonthStats.subAgentSessions += 1; }
	if (flags.last30Days) { acc.last30DaysStats.subAgentSessions += 1; }
}

/**
 * A rollup day that holds only dated events (a compaction checkpoint) and no usage: no tokens and
 * no turns. It keeps the event's date for period slicing, but is no day the session was used on,
 * so day and period views do not count the session there.
 */
export function isEventOnlyRollup(day: Pick<DailyRollupEntry, 'tokens' | 'actualTokens' | 'interactions' | 'compactions'>): boolean {
	return (day.compactions ?? 0) > 0 && !(day.tokens > 0) && !(day.actualTokens > 0) && !(day.interactions > 0);
}

function processRollupPath(input: SessionAggregateInput, acc: PeriodAccumulators, dates: UtcDateRanges, dailyStatsMap: Map<string, DailyTokenStats>): boolean {
	const { editorType, sessionData } = input;
	const repository = repositoryKey(sessionData.repository);
	const flags = { addedToLast30Days: false, addedToMonth: false, addedToLastMonth: false, addedToToday: false, counting: sessionCountingForCache(sessionData, input.sessionFile) };
	for (const [dayKey, dayRollup] of Object.entries(sessionData.dailyRollups!)) {
		if (isEventOnlyRollup(dayRollup)) { continue; }
		processOneRollupDay(dayKey, dayRollup, flags, acc, dates, editorType, dailyStatsMap, repository, sessionData.taskCategory);
	}
	if (flags.addedToLast30Days && sessionData.linesAdded !== undefined) {
		const dayKeys = Object.entries(sessionData.dailyRollups!).filter(([, day]) => !isEventOnlyRollup(day)).map(([k]) => k).sort();
		const locDay = dayKeys.filter(k => k >= dates.last30DaysUtcStartKey).pop();
		if (locDay) { const locEntry = dailyStatsMap.get(locDay); if (locEntry) { attributeLocToDay(locEntry, sessionData, editorType, repository); } }
	}
	bumpSubAgentSessions(sessionData, acc, { today: flags.addedToToday, month: flags.addedToMonth, lastMonth: flags.addedToLastMonth, last30Days: flags.addedToLast30Days });
	return !flags.addedToLast30Days && !flags.addedToLastMonth;
}

/** Computes sub-agent period flags for the fallback path, which attributes the whole session to its last-activity day. */
function subAgentFlagsForFallback(lastActivityUtcKey: string, dates: UtcDateRanges, inLast30Days: boolean, inLastMonth: boolean): SubAgentPeriodFlags {
	const inMonth = lastActivityUtcKey >= dates.monthUtcStartKey;
	return { today: lastActivityUtcKey === dates.todayUtcKey, month: inMonth, lastMonth: !inMonth && inLastMonth, last30Days: inLast30Days };
}

function processFallbackPath(input: SessionAggregateInput, acc: PeriodAccumulators, dates: UtcDateRanges, dailyStatsMap: Map<string, DailyTokenStats>): boolean {
	const { editorType, sessionData, mtime, lastInteraction } = input;
	const repository = repositoryKey(sessionData.repository);
	const estimatedTokens = sessionData.tokens;
	const actualTokens = sessionData.actualTokens || 0;
	const tokens = actualTokens > 0 ? actualTokens : estimatedTokens;
	const thinking = sessionData.thinkingTokens || 0;
	const cached = sessionData.cacheReadTokens || 0;
	const lastActivity = lastInteraction ? new Date(lastInteraction) : new Date(mtime);
	const counting = sessionCountingFor(tokens, sessionData.interactions, input.sessionFile);
	const lastActivityUtcKey = toLocalDayKey(lastActivity);
	const inLast30Days = lastActivityUtcKey >= dates.last30DaysUtcStartKey;
	const inLastMonth = lastActivityUtcKey >= dates.lastMonthUtcStartKey && lastActivityUtcKey <= dates.lastMonthUtcEndKey;
	if (!inLast30Days && !inLastMonth) { return true; }
	if (inLast30Days) {
		const dailyEntry = getOrCreateDailyEntry(dailyStatsMap, lastActivityUtcKey);
		addToDailyEntry(dailyEntry, tokens, sessionData.interactions, editorType, repository, sessionData.modelUsage, sessionData.taskCategory, sessionData.taskCategoryShares, counting);
		if (sessionData.linesAdded !== undefined) { attributeLocToDay(dailyEntry, sessionData, editorType, repository); }
		accumulatePeriod(acc.last30DaysStats, tokens, estimatedTokens, actualTokens, thinking, cached, sessionData.interactions, counting.countSession, editorType, sessionData.modelUsage, sessionData.copilotExactCostDollars);
	}
	if (lastActivityUtcKey >= dates.monthUtcStartKey) {
		accumulatePeriod(acc.monthStats, tokens, estimatedTokens, actualTokens, thinking, cached, sessionData.interactions, counting.countSession, editorType, sessionData.modelUsage, sessionData.copilotExactCostDollars);
		if (lastActivityUtcKey === dates.todayUtcKey) {
			accumulatePeriod(acc.todayStats, tokens, estimatedTokens, actualTokens, thinking, cached, sessionData.interactions, counting.countSession, editorType, sessionData.modelUsage, sessionData.copilotExactCostDollars);
		}
	} else if (inLastMonth) {
		accumulatePeriod(acc.lastMonthStats, tokens, estimatedTokens, actualTokens, thinking, cached, sessionData.interactions, counting.countSession, editorType, sessionData.modelUsage, sessionData.copilotExactCostDollars);
	}
	// Fallback path attributes the whole session to its last-activity day; mirror that for the sub-agent counter.
	bumpSubAgentSessions(sessionData, acc, subAgentFlagsForFallback(lastActivityUtcKey, dates, inLast30Days, inLastMonth));
	return false;
}

/**
 * Accumulates per-session token data into period buckets and a per-day map.
 *
 * Both the daily-rollup path (sessions with `dailyRollups`) and the
 * session-level fallback path (no rollups) are handled here.  All date
 * comparisons use UTC day keys (YYYY-MM-DD) so the results are identical
 * regardless of the host timezone.
 *
 * @param sessionResults  Non-null session inputs pre-filtered so that each
 *                        session's mtime is within the last-30-days window.
 *                        Null/skipped entries should be excluded before calling.
 * @param utcDateRanges   UTC day-key boundaries for the period windows.
 */
export function aggregatePeriodStats(
sessionResults: SessionAggregateInput[],
utcDateRanges: UtcDateRanges,
): AggregateResult {
const todayStats = makePeriodAccumulator();
const monthStats = makePeriodAccumulator();
const lastMonthStats = makePeriodAccumulator();
const last30DaysStats = makePeriodAccumulator();
const dailyStatsMap = new Map<string, DailyTokenStats>();
let skippedCount = 0;
const acc = { todayStats, monthStats, lastMonthStats, last30DaysStats };
for (const input of sessionResults) {
const hasRollups = input.sessionData.dailyRollups && Object.keys(input.sessionData.dailyRollups).length > 0;
const skipped = hasRollups
? processRollupPath(input, acc, utcDateRanges, dailyStatsMap)
: processFallbackPath(input, acc, utcDateRanges, dailyStatsMap);
if (skipped) { skippedCount++; }
}
return { todayStats, monthStats, lastMonthStats, last30DaysStats, dailyStatsMap, skippedCount };
}
