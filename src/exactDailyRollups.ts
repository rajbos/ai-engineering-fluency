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
/** `cacheWrite1h` is the 1-hour part of `cacheWrite` (priced apart from 5-minute writes). */
interface ModelTokens { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }

const NO_TOKENS: ModelTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };

function modelTokens(modelUsage: ModelUsage, model: string): ModelTokens {
	const u = Object.hasOwn(modelUsage, model) ? modelUsage[model] : undefined;
	if (!u) { return NO_TOKENS; }
	return { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cachedReadTokens ?? 0, cacheWrite: u.cacheCreationTokens ?? 0, cacheWrite1h: u.cacheCreation1hTokens ?? 0 };
}

/** Per model, its recorded tokens over all days. */
function recordedModelTotals(dailyUsage: Record<string, DailyExactUsage>): Record<string, ModelTokens> {
	const totals: Record<string, ModelTokens> = {};
	for (const day of Object.values(dailyUsage)) {
		for (const model of Object.keys(day.modelUsage)) {
			if (isUnsafeObjectKey(model)) { continue; }
			totals[model] = addTokens(totals[model] ?? { ...NO_TOKENS }, modelTokens(day.modelUsage, model));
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
		// Each part separately: a different input/output or cache mix would also move tokens between
		// days, since the matched split places each part by its own recorded days.
		if (!closeEnough(session.input, rec.input) || !closeEnough(session.output, rec.output)) { return false; }
		if (!closeEnough(session.cacheRead, rec.cacheRead) || !closeEnough(session.cacheWrite, rec.cacheWrite)) { return false; }
		if (!closeEnough(session.cacheWrite1h, rec.cacheWrite1h)) { return false; }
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

/** A day's share of each part of a model's tokens: uncached input, cache reads, cache writes and output. */
interface PartShares { uncached: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; output: number }

const uncachedInput = (t: ModelTokens): number => Math.max(0, t.input - t.cacheRead - t.cacheWrite);

/** Each part's share of `rec` that falls on `onDay`, or `fallback` for a part the records carry none of. */
function partShares(onDay: ModelTokens, rec: ModelTokens, fallback: number): PartShares {
	return {
		uncached: splitBy(1, uncachedInput(onDay), uncachedInput(rec), fallback),
		cacheRead: splitBy(1, onDay.cacheRead, rec.cacheRead, fallback),
		cacheWrite: splitBy(1, onDay.cacheWrite, rec.cacheWrite, fallback),
		// The 1-hour writes by their own days: they can fall on other days than the 5-minute ones.
		cacheWrite1h: splitBy(1, onDay.cacheWrite1h, rec.cacheWrite1h, splitBy(1, onDay.cacheWrite, rec.cacheWrite, fallback)),
		output: splitBy(1, onDay.output, rec.output, fallback),
	};
}

/**
 * One model's usage on one day, part by part: its uncached input, cache reads and cache writes
 * each by their own share, and the day's input as their sum. Cache reads and writes therefore
 * always fit within the day's input, and every part still adds up to the session's over the days.
 */
function scaleByParts(model: string, usage: ModelUsage[string], shares: PartShares): ModelUsage {
	const read = usage.cachedReadTokens ?? 0;
	const write = usage.cacheCreationTokens ?? 0;
	const dayRead = Math.round(read * shares.cacheRead);
	const dayWrite = Math.round(write * shares.cacheWrite);
	const input = Math.round(Math.max(0, usage.inputTokens - read - write) * shares.uncached) + dayRead + dayWrite;
	const output = Math.round(usage.outputTokens * shares.output);
	if (input + output <= 0) { return {}; }
	const scaled = scaleModelUsageInOut({ [model]: usage }, usage.inputTokens > 0 ? input / usage.inputTokens : 0, shares.output);
	const entry = scaled[model];
	entry.inputTokens = input;
	entry.outputTokens = output;
	if (usage.cachedReadTokens !== undefined) { entry.cachedReadTokens = dayRead; }
	if (usage.cacheCreationTokens !== undefined) { entry.cacheCreationTokens = dayWrite; }
	if (usage.cacheCreation1hTokens !== undefined) { entry.cacheCreation1hTokens = Math.min(dayWrite, Math.round(usage.cacheCreation1hTokens * shares.cacheWrite1h)); }
	return scaled;
}

function addTokens(sum: ModelTokens, t: ModelTokens): ModelTokens {
	sum.input += t.input; sum.output += t.output; sum.cacheRead += t.cacheRead; sum.cacheWrite += t.cacheWrite; sum.cacheWrite1h += t.cacheWrite1h;
	return sum;
}

/**
 * One model's usage on one day when the records do not match the session's models: input and
 * output by the day's token share, so the day keeps the records' daily total, and the cache reads
 * and writes by their own day shares but never more than that input. In this (rare) case a cache
 * figure recorded on a day the token share gives little input is capped there, so the session's
 * cache total can come out lower; the day's input total and the cache-within-input rule hold.
 */
function scaleWithinDayShare(model: string, usage: ModelUsage[string], tokenShare: number, shares: PartShares): ModelUsage {
	if (tokenShare <= 0) { return {}; }
	const scaled = scaleModelUsageInOut({ [model]: usage }, tokenShare, tokenShare);
	const entry = scaled[model];
	const dayRead = Math.min(entry.inputTokens, Math.round((usage.cachedReadTokens ?? 0) * shares.cacheRead));
	const dayWrite = Math.min(entry.inputTokens - dayRead, Math.round((usage.cacheCreationTokens ?? 0) * shares.cacheWrite));
	if (usage.cachedReadTokens !== undefined) { entry.cachedReadTokens = dayRead; }
	if (usage.cacheCreationTokens !== undefined) { entry.cacheCreationTokens = dayWrite; }
	if (usage.cacheCreation1hTokens !== undefined) { entry.cacheCreation1hTokens = Math.min(dayWrite, Math.round(usage.cacheCreation1hTokens * shares.cacheWrite1h)); }
	return scaled;
}

/** All models' recorded tokens of one day, summed. */
function allModels(modelUsage: ModelUsage): ModelTokens {
	return Object.keys(modelUsage).filter(m => !isUnsafeObjectKey(m)).reduce((sum, m) => addTokens(sum, modelTokens(modelUsage, m)), { ...NO_TOKENS });
}

/**
 * One day's share of the session's model usage: each model part by part by its own recorded daily
 * shares when the records match the session's models (`recordedByModel`), else every model by the
 * day's token share with its cache fitted inside (see scaleWithinDayShare). A model the records
 * never saw is placed the second way too.
 */
function dayModelUsage(sessionUsage: ModelUsage, day: DailyExactUsage | undefined, recordedByModel: Record<string, ModelTokens> | null, dayShare: number, dayShares: PartShares): ModelUsage {
	const result: ModelUsage = {};
	for (const [model, usage] of Object.entries(sessionUsage)) {
		if (isUnsafeObjectKey(model)) { continue; }
		const rec = recordedByModel && Object.hasOwn(recordedByModel, model) ? recordedByModel[model] : NO_TOKENS;
		if (rec.input + rec.output <= 0) { addModelUsage(result, scaleWithinDayShare(model, usage, dayShare, dayShares)); continue; }
		const onDay = day ? modelTokens(day.modelUsage, model) : NO_TOKENS;
		addModelUsage(result, scaleByParts(model, usage, partShares(onDay, rec, (onDay.input + onDay.output) / (rec.input + rec.output))));
	}
	return result;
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
		all: Object.values(byModel).reduce((sum, t) => addTokens(sum, t), { ...NO_TOKENS }),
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

/** A day's turns, from {@link completeDailyTurns} over the records' token shares. */
function dayTurns(dailyInteractions: Record<string, number>, interactions: number, dailyUsage: Record<string, DailyExactUsage>, recordedTokens: number): (dayKey: string) => number {
	const turns = completeDailyTurns(dailyInteractions, interactions, Object.fromEntries(Object.entries(dailyUsage).map(([day, d]) => [day, d.actualTokens / recordedTokens])));
	return (dayKey) => (Object.hasOwn(turns, dayKey) ? turns[dayKey] : 0);
}

/**
 * Whole turns per day that add up to the session's `interactions`: each dated turn on its own day,
 * and the turns without a usable timestamp (all of them when none has one) spread over the days by
 * `shares` with {@link allocateTurnsByShare}. Dated counts are kept as they are.
 */
export function completeDailyTurns(dated: Record<string, number>, interactions: number, shares: Record<string, number>): Record<string, number> {
	const turns: Record<string, number> = {};
	let datedTotal = 0;
	for (const [day, n] of Object.entries(dated)) {
		if (isUnsafeObjectKey(day) || !(n > 0)) { continue; }
		turns[day] = n;
		datedTotal += n;
	}
	for (const [day, n] of Object.entries(allocateTurnsByShare(Math.max(0, interactions - datedTotal), shares))) {
		turns[day] = (turns[day] ?? 0) + n;
	}
	return turns;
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
	/** All models' recorded parts over all days. */
	all: ModelTokens;
	/** Per model, when the records match the session's per-model totals; else null (see recordsMatchModels). */
	byModel: Record<string, ModelTokens> | null;
}

/** One day's rollup: the session totals times that day's share of the records (see buildExactDailyRollups). */
function exactDayRollup(input: ExactDailyRollupInput, recorded: RecordedTotals, day: DailyExactUsage | undefined, share: number, interactions: number): DailyRollupEntry {
	const { totals } = input;
	const dayShares = partShares(day ? allModels(day.modelUsage) : NO_TOKENS, recorded.all, share);
	const modelUsage = dayModelUsage(totals.modelUsage, day, recorded.byModel, share, dayShares);
	const hasModels = Object.keys(totals.modelUsage).length > 0;
	const exactCost = totals.exactCostDollars ?? 0;
	return {
		tokens: Math.round(totals.tokens * share),
		// From the day's model usage when there is one, so Input + Output always equals Total.
		actualTokens: hasModels ? sumModelUsageTokens(modelUsage) : Math.round(totals.actualTokens * share),
		thinkingTokens: Math.round(totals.thinkingTokens * share),
		// From the day's model usage too when it carries cache reads, so both always agree.
		cachedReadTokens: modelsCarryCache(totals.modelUsage) ? modelCacheReads(modelUsage) : Math.round(splitBy(totals.cacheReadTokens ?? 0, day?.cacheReadTokens ?? 0, recorded.cache, share)),
		interactions,
		modelUsage,
		...(input.taskCategoryShares ? { taskCategoryShares: input.taskCategoryShares } : {}),
		...(input.primaryTaskCategory ? { primaryTaskCategory: input.primaryTaskCategory } : {}),
		...(exactCost > 0 ? { copilotExactCostDollars: splitBy(exactCost, day?.nanoAiu ?? 0, recorded.nanoAiu, share) } : {}),
	};
}

function modelsCarryCache(modelUsage: ModelUsage): boolean {
	return Object.values(modelUsage).some(u => u.cachedReadTokens !== undefined);
}

function modelCacheReads(modelUsage: ModelUsage): number {
	return Object.values(modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0);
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
