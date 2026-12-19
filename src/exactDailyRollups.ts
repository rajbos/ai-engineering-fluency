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
	totals: ExactDailyRollupTotals;
	taskCategoryShares?: TaskCategoryBreakdown;
	primaryTaskCategory?: TaskCategory;
}

function sumOver(dailyUsage: Record<string, DailyExactUsage>, pick: (d: DailyExactUsage) => number): number {
	return Object.values(dailyUsage).reduce((s, d) => s + pick(d), 0);
}

/** A model's recorded input and output tokens, and its cache fields. */
interface InOut { input: number; output: number; cachedRead: number; cacheCreation: number; cacheCreation1h: number }

/** The cache fields of a model's usage, each split by its own recorded daily share. */
const CACHE_FIELDS = [
	['cachedReadTokens', 'cachedRead'],
	['cacheCreationTokens', 'cacheCreation'],
	['cacheCreation1hTokens', 'cacheCreation1h'],
] as const;

function modelInOut(modelUsage: ModelUsage, model: string): InOut {
	const u = Object.hasOwn(modelUsage, model) ? modelUsage[model] : undefined;
	return {
		input: u?.inputTokens ?? 0, output: u?.outputTokens ?? 0,
		cachedRead: u?.cachedReadTokens ?? 0, cacheCreation: u?.cacheCreationTokens ?? 0, cacheCreation1h: u?.cacheCreation1hTokens ?? 0,
	};
}

const emptyInOut = (): InOut => ({ input: 0, output: 0, cachedRead: 0, cacheCreation: 0, cacheCreation1h: 0 });

/**
 * A cache field recorded per day (Claude Code dates every call's cache reads and writes) follows
 * its own daily share, not the model's input share: a model that wrote its cache yesterday and
 * read it today must not get half the writes and half the reads on each day.
 */
function applyRecordedCacheShares(scaled: ModelUsage, model: string, usage: ModelUsage[string], onDay: InOut, recorded: InOut): void {
	for (const [field, key] of CACHE_FIELDS) {
		const total = usage[field];
		if (total === undefined || recorded[key] <= 0) { continue; }
		scaled[model][field] = Math.round(total * onDay[key] / recorded[key]);
	}
}

/** Per model, its recorded input and output tokens over all days. */
function recordedModelTotals(dailyUsage: Record<string, DailyExactUsage>): Record<string, InOut> {
	const totals: Record<string, InOut> = {};
	for (const day of Object.values(dailyUsage)) {
		for (const model of Object.keys(day.modelUsage)) {
			if (isUnsafeObjectKey(model)) { continue; }
			const t = modelInOut(day.modelUsage, model);
			const total = totals[model] ?? (totals[model] = emptyInOut());
			total.input += t.input;
			total.output += t.output;
			total.cachedRead += t.cachedRead;
			total.cacheCreation += t.cacheCreation;
			total.cacheCreation1h += t.cacheCreation1h;
		}
	}
	return totals;
}

/**
 * One day's share of the session's model usage: each model's input (with its cache fields) and
 * output by that model's own recorded shares for the day, and a model the records never saw
 * (e.g. from a looked-up total) by the day's share of all recorded tokens.
 */
function dayModelUsage(sessionUsage: ModelUsage, day: DailyExactUsage | undefined, recordedByModel: Record<string, InOut>, dayShare: number): ModelUsage {
	const result: ModelUsage = {};
	for (const [model, usage] of Object.entries(sessionUsage)) {
		if (isUnsafeObjectKey(model)) { continue; }
		const recorded = Object.hasOwn(recordedByModel, model) ? recordedByModel[model] : emptyInOut();
		const onDay = day ? modelInOut(day.modelUsage, model) : emptyInOut();
		const seen = recorded.input + recorded.output > 0;
		const inputShare = seen ? splitBy(1, onDay.input, recorded.input, (onDay.input + onDay.output) / (recorded.input + recorded.output)) : dayShare;
		const outputShare = seen ? splitBy(1, onDay.output, recorded.output, (onDay.input + onDay.output) / (recorded.input + recorded.output)) : dayShare;
		if (inputShare <= 0 && outputShare <= 0) { continue; }
		const scaled = scaleModelUsageInOut({ [model]: usage }, inputShare, outputShare);
		applyRecordedCacheShares(scaled, model, usage, onDay, recorded);
		addModelUsage(result, scaled);
	}
	return result;
}

/** `part / whole` of `total`, or `fallbackShare` of it when the records carry none of this measure. */
function splitBy(total: number, part: number, whole: number, fallbackShare: number): number {
	return total * (whole > 0 ? part / whole : fallbackShare);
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
	const recorded: RecordedTotals = {
		tokens: sumOver(dailyUsage, d => d.actualTokens),
		cache: sumOver(dailyUsage, d => d.cacheReadTokens),
		nanoAiu: sumOver(dailyUsage, d => d.nanoAiu),
		byModel: recordedModelTotals(dailyUsage),
	};
	const days = new Set([...Object.keys(dailyUsage), ...Object.keys(dailyInteractions)].filter(k => !isUnsafeObjectKey(k)));
	const rollups: Record<string, DailyRollupEntry> = {};
	for (const dayKey of [...days].sort()) {
		const day = Object.hasOwn(dailyUsage, dayKey) ? dailyUsage[dayKey] : undefined;
		const interactions = Object.hasOwn(dailyInteractions, dayKey) ? dailyInteractions[dayKey] : 0;
		if (!day && interactions <= 0) { continue; }
		rollups[dayKey] = exactDayRollup(input, recorded, day, interactions);
	}
	return rollups;
}

/** The records' totals over all days, the denominators of each day's shares. */
interface RecordedTotals {
	tokens: number;
	cache: number;
	nanoAiu: number;
	byModel: Record<string, InOut>;
}

/** One day's rollup: the session totals times that day's share of the records (see buildExactDailyRollups). */
function exactDayRollup(input: ExactDailyRollupInput, recorded: RecordedTotals, day: DailyExactUsage | undefined, interactions: number): DailyRollupEntry {
	const { totals } = input;
	const share = (day?.actualTokens ?? 0) / recorded.tokens;
	const modelUsage = dayModelUsage(totals.modelUsage, day, recorded.byModel, share);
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
