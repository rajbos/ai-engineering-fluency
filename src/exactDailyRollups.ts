/**
 * Per-day rollups placed by when the tokens were actually used.
 *
 * A session's rollups are otherwise built by spreading its lifetime totals over its days by each
 * day's number of turns, so one 9M-token turn yesterday and one 1M-token turn today show as 5M
 * each. A Copilot CLI session that has `session.usage_record` events dates every LLM call (see
 * cliUsageRecords.ts); this places the session's totals on the days those calls were made, and
 * keeps each day's turn count as its `interactions`.
 *
 * Shared by the extension's analyzer and the CLI, so every view (token charts, period totals,
 * Copilot app project slices) attributes a session to the same days.
 */
import type { DailyRollupEntry, ModelUsage } from './types';
import type { TaskCategory, TaskCategoryBreakdown } from './taskClassification';
import { usageRecordsSplitTheTotal, type DailyExactUsage } from './cliUsageRecords';
import { addModelUsage, scaleModelUsageInOut, sumModelUsageTokens } from './statsHelpers';
import { isUnsafeObjectKey } from './utils/protoGuard';

/** The session-level totals to place on days; each is split by the records' own per-day shares. */
export interface ExactDailyRollupTotals {
	/** Estimated (text) tokens. */
	tokens: number;
	/** Exact input + output tokens; also the total the records must cover. */
	actualTokens: number;
	thinkingTokens: number;
	cacheReadTokens?: number;
	modelUsage: ModelUsage;
	/** Exact Copilot billing for the session in USD; omitted or 0 when there is none. */
	exactCostDollars?: number;
}

export interface ExactDailyRollupInput {
	/** Exact usage per local day, from the usage records. */
	dailyUsage: Record<string, DailyExactUsage>;
	/** Turns per local day (from `user.message` timestamps); a day with usage and no turn gets 0. */
	dailyInteractions: Record<string, number>;
	/**
	 * The session's turn count. Used only when no turn carries a date (`dailyInteractions` is
	 * empty): the turns are then spread over the days by token share, as the turn-weighted split
	 * would, instead of every day getting none.
	 */
	interactions?: number;
	totals: ExactDailyRollupTotals;
	taskCategoryShares?: TaskCategoryBreakdown;
	primaryTaskCategory?: TaskCategory;
}

function sumOver(dailyUsage: Record<string, DailyExactUsage>, pick: (d: DailyExactUsage) => number): number {
	return Object.values(dailyUsage).reduce((s, d) => s + pick(d), 0);
}

/** A model's recorded tokens: input, output, cache reads and cache writes. */
interface ModelTokens { input: number; output: number; cacheRead: number; cacheWrite: number }

const NO_TOKENS: ModelTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function modelTokens(modelUsage: ModelUsage, model: string): ModelTokens {
	const u = Object.hasOwn(modelUsage, model) ? modelUsage[model] : undefined;
	if (!u) { return NO_TOKENS; }
	return { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cachedReadTokens ?? 0, cacheWrite: u.cacheCreationTokens ?? 0 };
}

/** Per model, its recorded tokens over all days. */
function recordedModelTotals(dailyUsage: Record<string, DailyExactUsage>): Record<string, ModelTokens> {
	const totals: Record<string, ModelTokens> = {};
	for (const day of Object.values(dailyUsage)) {
		for (const model of Object.keys(day.modelUsage)) {
			if (isUnsafeObjectKey(model)) { continue; }
			const t = modelTokens(day.modelUsage, model);
			const total = totals[model] ?? (totals[model] = { ...NO_TOKENS });
			total.input += t.input;
			total.output += t.output;
			total.cacheRead += t.cacheRead;
			total.cacheWrite += t.cacheWrite;
		}
	}
	return totals;
}

/** Share of models' recorded tokens that may differ from the session's per-model totals before the per-model split is dropped. */
const MODEL_MISMATCH_TOLERANCE = 0.01;

/**
 * Whether each model's session total (input + output) matches what the records hold for it. When
 * the winning total came from elsewhere with a different model mix, placing each model by its own
 * records could move tokens between days against the records' daily totals; the days then scale
 * every model by the day's share instead.
 */
function recordsMatchModels(sessionUsage: ModelUsage, recorded: Record<string, ModelTokens>): boolean {
	const models = new Set([...Object.keys(sessionUsage), ...Object.keys(recorded)].filter(m => !isUnsafeObjectKey(m)));
	for (const model of models) {
		const session = modelTokens(sessionUsage, model);
		const rec = Object.hasOwn(recorded, model) ? recorded[model] : NO_TOKENS;
		// Input and output separately: a different input/output mix would also move tokens between days.
		if (!closeEnough(session.input, rec.input) || !closeEnough(session.output, rec.output)) { return false; }
	}
	return true;
}

function closeEnough(a: number, b: number): boolean {
	return Math.abs(a - b) <= MODEL_MISMATCH_TOLERANCE * Math.max(a, b);
}

/** `part / whole` of `total`, or `fallbackShare` of it when the records carry none of this measure. */
function splitBy(total: number, part: number, whole: number, fallbackShare: number): number {
	return total * (whole > 0 ? part / whole : fallbackShare);
}

/** One model's usage on one day: input, output, cache reads and cache writes each by their own recorded daily share. */
function dayModelEntry(model: string, usage: ModelUsage[string], onDay: ModelTokens, rec: ModelTokens): ModelUsage {
	const recTokens = rec.input + rec.output;
	const tokenShare = (onDay.input + onDay.output) / recTokens;
	const inputShare = splitBy(1, onDay.input, rec.input, tokenShare);
	const outputShare = splitBy(1, onDay.output, rec.output, tokenShare);
	if (inputShare <= 0 && outputShare <= 0) { return {}; }
	const scaled = scaleModelUsageInOut({ [model]: usage }, inputShare, outputShare);
	const entry = scaled[model];
	if (usage.cachedReadTokens !== undefined) { entry.cachedReadTokens = Math.round(usage.cachedReadTokens * splitBy(1, onDay.cacheRead, rec.cacheRead, inputShare)); }
	if (usage.cacheCreationTokens !== undefined) { entry.cacheCreationTokens = Math.round(usage.cacheCreationTokens * splitBy(1, onDay.cacheWrite, rec.cacheWrite, inputShare)); }
	return scaled;
}

/** A day's shares of all recorded tokens, cache reads and cache writes, for models not placed by their own records. */
interface DayShares { tokens: number; cacheRead: number; cacheWrite: number }

/** One model's usage scaled by the day's shares: tokens by the token share, each cache field by its own day share. */
function dayShareEntry(model: string, usage: ModelUsage[string], shares: DayShares): ModelUsage {
	const scaled = scaleModelUsageInOut({ [model]: usage }, shares.tokens, shares.tokens);
	const entry = scaled[model];
	if (usage.cachedReadTokens !== undefined) { entry.cachedReadTokens = Math.round(usage.cachedReadTokens * shares.cacheRead); }
	if (usage.cacheCreationTokens !== undefined) { entry.cacheCreationTokens = Math.round(usage.cacheCreationTokens * shares.cacheWrite); }
	const any = entry.inputTokens + entry.outputTokens + (entry.cachedReadTokens ?? 0) + (entry.cacheCreationTokens ?? 0) > 0;
	return shares.tokens > 0 || any ? scaled : {};
}

/**
 * One day's share of the session's model usage: each model by its own recorded daily shares when
 * the records match the session's models (`recordedByModel`), else every model by the day's
 * shares of all recorded tokens and cache (`shares`), so the models' cache fields add up to the
 * day's cache counts. A model the records never saw is also placed by the day's shares.
 */
function dayModelUsage(sessionUsage: ModelUsage, day: DailyExactUsage | undefined, recordedByModel: Record<string, ModelTokens> | null, shares: DayShares): ModelUsage {
	const result: ModelUsage = {};
	for (const [model, usage] of Object.entries(sessionUsage)) {
		if (isUnsafeObjectKey(model)) { continue; }
		const rec = recordedByModel && Object.hasOwn(recordedByModel, model) ? recordedByModel[model] : NO_TOKENS;
		const entry = rec.input + rec.output > 0
			? dayModelEntry(model, usage, day ? modelTokens(day.modelUsage, model) : NO_TOKENS, rec)
			: dayShareEntry(model, usage, shares);
		addModelUsage(result, entry);
	}
	return result;
}

/** Cache-write tokens of a day's records, over all models. */
function dayCacheWrite(day: DailyExactUsage | undefined): number {
	return day ? Object.values(day.modelUsage).reduce((s, u) => s + (u.cacheCreationTokens ?? 0), 0) : 0;
}

/**
 * Daily rollups built from the usage records' own dates, or undefined when they cannot place the
 * session's total — no records, or records covering only part of it (see usageRecordsSplitTheTotal) —
 * in which case the caller keeps its turn-weighted split.
 *
 * Tokens, model usage, cache reads and exact cost are each split by the records' per-day share of
 * that measure (cost by nano-AIU), so the days sum to the totals passed in, whichever source those
 * came from. A day with turns and no records keeps its turns with no tokens.
 */
export function buildExactDailyRollups(input: ExactDailyRollupInput): Record<string, DailyRollupEntry> | undefined {
	const { dailyUsage, dailyInteractions, totals } = input;
	if (!usageRecordsSplitTheTotal(dailyUsage, totals.actualTokens)) { return undefined; }
	const byModel = recordedModelTotals(dailyUsage);
	const recorded: RecordedTotals = {
		tokens: sumOver(dailyUsage, d => d.actualTokens),
		cache: sumOver(dailyUsage, d => d.cacheReadTokens),
		nanoAiu: sumOver(dailyUsage, d => d.nanoAiu),
		cacheWrite: sumOver(dailyUsage, d => dayCacheWrite(d)),
		byModel: recordsMatchModels(totals.modelUsage, byModel) ? byModel : null,
	};
	const turnsOn = dayTurns(dailyInteractions, input.interactions ?? 0, dailyUsage, recorded.tokens);
	const days = new Set([...Object.keys(dailyUsage), ...Object.keys(dailyInteractions)].filter(k => !isUnsafeObjectKey(k)));
	const rollups: Record<string, DailyRollupEntry> = {};
	for (const dayKey of [...days].sort()) {
		const day = Object.hasOwn(dailyUsage, dayKey) ? dailyUsage[dayKey] : undefined;
		const share = (day?.actualTokens ?? 0) / recorded.tokens;
		const interactions = turnsOn(dayKey);
		if (!day && interactions <= 0) { continue; }
		rollups[dayKey] = exactDayRollup(input, recorded, day, share, interactions);
	}
	return rollups;
}

/**
 * A day's turns: its dated count when any turn carries a date, else the session's turns spread by
 * each day's token share with {@link allocateTurnsByShare}, so they still add up to the session's.
 */
function dayTurns(dailyInteractions: Record<string, number>, interactions: number, dailyUsage: Record<string, DailyExactUsage>, recordedTokens: number): (dayKey: string) => number {
	const dated = Object.values(dailyInteractions).some(n => n > 0);
	const turns = dated
		? dailyInteractions
		: allocateTurnsByShare(interactions, Object.fromEntries(Object.entries(dailyUsage).map(([day, d]) => [day, d.actualTokens / recordedTokens])));
	return (dayKey) => (Object.hasOwn(turns, dayKey) ? turns[dayKey] : 0);
}

/**
 * Whole turns per day for `total` turns split by `shares` (largest remainder, ties to the earlier
 * day), so the days add up to `total` exactly. Days with no share get none.
 */
export function allocateTurnsByShare(total: number, shares: Record<string, number>): Record<string, number> {
	const days = Object.entries(shares).filter(([day, share]) => !isUnsafeObjectKey(day) && share > 0).sort(([a], [b]) => a.localeCompare(b));
	const sum = days.reduce((s, [, share]) => s + share, 0);
	const result: Record<string, number> = {};
	if (!(total > 0) || sum <= 0) { return result; }
	const exact = days.map(([day, share]) => ({ day, exact: total * share / sum }));
	for (const e of exact) { result[e.day] = Math.floor(e.exact); }
	let remaining = Math.round(total) - Object.values(result).reduce((s, n) => s + n, 0);
	for (const e of [...exact].sort((a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)) || a.day.localeCompare(b.day))) {
		if (remaining <= 0) { break; }
		result[e.day]++;
		remaining--;
	}
	for (const day of Object.keys(result)) { if (result[day] === 0) { delete result[day]; } }
	return result;
}

/** The records' totals over all days, the denominators of each day's shares. */
interface RecordedTotals {
	tokens: number;
	cache: number;
	nanoAiu: number;
	cacheWrite: number;
	/** Per model, when the records match the session's per-model totals; else null (see recordsMatchModels). */
	byModel: Record<string, ModelTokens> | null;
}

/** One day's rollup: the session totals times that day's share of the records (see buildExactDailyRollups). */
function exactDayRollup(input: ExactDailyRollupInput, recorded: RecordedTotals, day: DailyExactUsage | undefined, share: number, interactions: number): DailyRollupEntry {
	const { totals } = input;
	const shares: DayShares = {
		tokens: share,
		cacheRead: splitBy(1, day?.cacheReadTokens ?? 0, recorded.cache, share),
		cacheWrite: splitBy(1, dayCacheWrite(day), recorded.cacheWrite, share),
	};
	const modelUsage = dayModelUsage(totals.modelUsage, day, recorded.byModel, shares);
	const exactCost = totals.exactCostDollars ?? 0;
	return {
		tokens: Math.round(totals.tokens * share),
		// From the day's model usage when there is one, so Input + Output always equals Total.
		actualTokens: Object.keys(totals.modelUsage).length > 0 ? sumModelUsageTokens(modelUsage) : Math.round(totals.actualTokens * share),
		thinkingTokens: Math.round(totals.thinkingTokens * share),
		cachedReadTokens: Math.round(splitBy(totals.cacheReadTokens ?? 0, day?.cacheReadTokens ?? 0, recorded.cache, share)),
		interactions,
		modelUsage,
		...(input.taskCategoryShares ? { taskCategoryShares: input.taskCategoryShares } : {}),
		...(input.primaryTaskCategory ? { primaryTaskCategory: input.primaryTaskCategory } : {}),
		...(exactCost > 0 ? { copilotExactCostDollars: splitBy(exactCost, day?.nanoAiu ?? 0, recorded.nanoAiu, share) } : {}),
	};
}

/** Each day's share of the recorded tokens (summing to 1), for hosts that split by `dailyFractions`. */
export function exactDailyFractions(dailyUsage: Record<string, DailyExactUsage>): Record<string, number> {
	const total = sumOver(dailyUsage, d => d.actualTokens);
	if (total <= 0) { return {}; }
	const fractions: Record<string, number> = {};
	for (const [day, usage] of Object.entries(dailyUsage)) {
		if (!isUnsafeObjectKey(day) && usage.actualTokens > 0) { fractions[day] = usage.actualTokens / total; }
	}
	return fractions;
}
