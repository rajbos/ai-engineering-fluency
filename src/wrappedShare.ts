/**
 * The public projection of a Wrapped period: what leaves the machine when the user publishes
 * their review to a team server's anonymous `/w/<id>` page.
 *
 * Built from an allowlist. It has no field for a name, repository, MCP server, editor, cost or
 * file type, so none of those can be published by accident; the server validates the same shape
 * (sharing-server/src/validation/wrappedShareSchema.ts) and rejects anything else.
 *
 * Import-free apart from types, so every host can use it.
 */
import type { WrappedPeriodData, WrappedRankedItem } from './wrappedData';

export interface WrappedShareRanked {
	name: string;
	share: number;
}

export interface WrappedSharePayload {
	version: 1;
	period: { id: WrappedPeriodData['id']; year?: number; startDay: string; endDay: string };
	totals: { tokens: number; sessions: number; interactions: number; activeDays: number; streakDays: number };
	weeklyTokens: number[];
	models: WrappedShareRanked[];
	tools: WrappedShareRanked[];
	archetype: WrappedPeriodData['archetype']['id'] | null;
	chronotype: WrappedPeriodData['rhythm']['chronotype'];
	peakHour: number;
	fluency: {
		quarters: Array<{ quarter: number; overall: number; stages: number[] }>;
		growth: { category: string; from: number; to: number } | null;
	} | null;
}

const MAX_RANKED = 3;
/** The names the server accepts; a name outside it (an unusual custom tool) is left out rather than failing the upload. */
const SHAREABLE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._:()/+#@-]{0,79}$/u;

function ranked(items: readonly WrappedRankedItem[]): WrappedShareRanked[] {
	return items
		.filter(item => SHAREABLE_NAME.test(item.name))
		.slice(0, MAX_RANKED)
		.map(item => ({ name: item.name, share: Math.min(1, Math.max(0, item.share)) }));
}

/** Tokens per week (seven-day blocks from the period's first day), the shape the public page charts. */
export function weeklyTokens(dailyTokens: readonly number[]): number[] {
	const weeks: number[] = [];
	for (let start = 0; start < dailyTokens.length; start += 7) {
		weeks.push(Math.round(dailyTokens.slice(start, start + 7).reduce((sum, tokens) => sum + tokens, 0)));
	}
	return weeks;
}

/** The server's storage key for a period: one published review per period. */
export function wrappedSharePeriodKey(period: Pick<WrappedPeriodData, 'id' | 'year'>): string {
	return period.id === 'year' ? `year-${period.year}` : period.id;
}

export function buildWrappedSharePayload(period: WrappedPeriodData): WrappedSharePayload {
	const analysed = period.habits.analyzedSessions > 0;
	return {
		version: 1,
		period: { id: period.id, ...(period.id === 'year' && period.year !== undefined ? { year: period.year } : {}), startDay: period.startDay, endDay: period.endDay },
		totals: {
			tokens: Math.round(period.totals.tokens),
			sessions: Math.round(period.totals.sessions),
			interactions: Math.round(period.totals.interactions),
			activeDays: period.totals.activeDays,
			streakDays: period.streak?.days ?? 0,
		},
		weeklyTokens: weeklyTokens(period.dailyTokens),
		models: ranked(period.models),
		tools: ranked(period.habits.tools),
		archetype: analysed ? period.archetype.id : null,
		chronotype: period.rhythm.chronotype,
		peakHour: period.rhythm.peakHour,
		fluency: period.fluency
			? {
				quarters: period.fluency.quarters.map(quarter => ({ quarter: quarter.quarter, overall: quarter.overall, stages: [...quarter.stages] })),
				growth: period.fluency.growth ? { ...period.fluency.growth } : null,
			}
			: null,
	};
}
