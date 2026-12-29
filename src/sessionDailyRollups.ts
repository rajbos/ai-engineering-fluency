/**
 * A parsed session split over the days it was used, in the shape the CLI and desktop cache store.
 * Shared because every host that reports usage per day (Project slices, `sync` rows) must place it
 * on the same days.
 */
import { buildExactDailyRollups } from './exactDailyRollups';
import { dailyChargesCoverSession, dailyRollupsCoverSession, reconcileDailyRollups, type ImportedSessionParse } from './extensionSessionCache';
import { scaleModelUsage } from './statsHelpers';
import type { DailyRollupEntry } from './types';
import { isUnsafeObjectKey } from './utils/protoGuard';

/**
 * Per-day rollups from the CLI parse, the attribution the extension's cache uses: by the session's
 * dated usage records when it has them (each day's tokens, models and exact cost from the calls
 * made that day, its turns from its `user.message` events), else by its `dailyFractions`.
 * `exactCostDollars` (the session's exact billing) is placed on the days when given.
 */
export type CliDailyRollupInput = Pick<ImportedSessionParse, 'dailyFractions' | 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions' | 'dailyExactUsage' | 'dailyRollups' | 'dailyCompactions'>;

export interface CliDailyRollupResult {
	rollups: Record<string, DailyRollupEntry>;
	/** True when dated usage records supplied the rollups rather than proportional fallback. */
	dated: boolean;
}

export function dailyRollupsFromCliDataWithSource(
	data: CliDailyRollupInput,
	exactCostDollars?: number,
): CliDailyRollupResult {
	const result = dailyRollupsBySource(data, exactCostDollars);
	return { ...result, rollups: withDatedCompactions(result.rollups, data.dailyCompactions) };
}

/** Dated compactions go on their own day (a copy), so a period sums the ones inside it. */
function withDatedCompactions(
	rollups: Record<string, DailyRollupEntry>,
	dailyCompactions: Record<string, number> | undefined,
): Record<string, DailyRollupEntry> {
	const counted = Object.entries(dailyCompactions ?? {}).filter(([, count]) => count > 0);
	if (counted.length === 0) { return rollups; }
	const out = { ...rollups };
	for (const [dayKey, count] of counted) {
		const day = Object.hasOwn(out, dayKey) ? out[dayKey] : undefined;
		out[dayKey] = day
			? { ...day, compactions: count }
			: { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: count };
	}
	return out;
}

function dailyRollupsBySource(data: CliDailyRollupInput, exactCostDollars: number | undefined): CliDailyRollupResult {
	// Imported rollups stand in for the session only when they cover it (the import checks this too).
	if (data.dailyRollups && Object.keys(data.dailyRollups).length > 0
		&& dailyRollupsCoverSession(data.dailyRollups, { tokens: data.tokens, actualTokens: data.actualTokens })) {
		const hasExactCharges = Object.values(data.dailyRollups).some(day => day.copilotExactCostDollars !== undefined);
		const chargesTrusted = exactCostDollars === undefined || (hasExactCharges && dailyChargesCoverSession(data.dailyRollups, exactCostDollars));
		// Coverage allows up to 1% missing: scale the rollups to the session's totals, so daily and
		// period figures add up to the session's tokens and exact cost.
		const imported = reconcileDailyRollups(data.dailyRollups, {
			tokens: data.tokens, actualTokens: data.actualTokens,
			...(chargesTrusted && exactCostDollars !== undefined ? { exactCostDollars } : {}),
		});
		if (chargesTrusted) {
			return { rollups: imported, dated: true };
		}
		// Older snapshots may have a session total but no per-day charges, and charges that miss part of
		// it are not trusted. Keep their dated model maps and spread the exact cost by token share.
		const fallback = dailyRollupsFromFractions(data, exactCostDollars);
		const rollups: Record<string, DailyRollupEntry> = {};
		for (const [day, rollup] of Object.entries(imported)) {
			const withoutCharge: DailyRollupEntry = { ...rollup };
			delete withoutCharge.copilotExactCostDollars;
			const exactCost = fallback[day]?.copilotExactCostDollars;
			rollups[day] = exactCost !== undefined ? { ...withoutCharge, copilotExactCostDollars: exactCost } : withoutCharge;
		}
		return { rollups, dated: true };
	}
	const exact = exactDailyRollupsFromCliData(data, exactCostDollars);
	return { rollups: exact ?? dailyRollupsFromFractions(data, exactCostDollars), dated: exact !== undefined };
}

export function dailyRollupsFromCliData(
	data: CliDailyRollupInput,
	exactCostDollars?: number,
): Record<string, DailyRollupEntry> {
	return dailyRollupsFromCliDataWithSource(data, exactCostDollars).rollups;
}

/** The session's per-day rollups from its usage records, or undefined when it has none that place its total. */
export function exactDailyRollupsFromCliData(
	data: Pick<CliDailyRollupInput, 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions' | 'dailyExactUsage'>,
	exactCostDollars?: number,
): Record<string, DailyRollupEntry> | undefined {
	return data.dailyExactUsage && buildExactDailyRollups({
		dailyUsage: data.dailyExactUsage,
		dailyInteractions: data.dailyInteractions ?? {},
		interactions: data.interactions,
		totals: {
			tokens: data.tokens,
			actualTokens: data.actualTokens,
			thinkingTokens: data.thinkingTokens,
			cacheReadTokens: Object.values(data.modelUsage).reduce((s, u) => s + (u.cachedReadTokens ?? 0), 0),
			modelUsage: data.modelUsage,
			exactCostDollars,
		},
	});
}

function dailyRollupsFromFractions(
	data: Pick<CliDailyRollupInput, 'dailyFractions' | 'tokens' | 'actualTokens' | 'thinkingTokens' | 'interactions' | 'modelUsage' | 'dailyInteractions'>,
	exactCostDollars: number | undefined,
): Record<string, DailyRollupEntry> {
	const interactions = Math.max(0, data.interactions);
	const turns = data.dailyInteractions;
	const dailyRollups: Record<string, DailyRollupEntry> = {};
	for (const [dayKey, fraction] of fallbackRollupDays(data.dailyFractions, turns)) {
		dailyRollups[dayKey] = {
			tokens: Math.round(data.tokens * fraction),
			actualTokens: Math.round(data.actualTokens * fraction),
			thinkingTokens: Math.round(data.thinkingTokens * fraction),
			// Counted turns when the fractions are token shares, else the turn share.
			interactions: turns
				? (Object.hasOwn(turns, dayKey) ? turns[dayKey] : 0)
				: Math.max(1, Math.round(Math.max(1, interactions) * fraction)),
			modelUsage: fraction > 0 ? scaleModelUsage(data.modelUsage, fraction) : {},
			...(exactCostDollars !== undefined ? { copilotExactCostDollars: exactCostDollars * fraction } : {}),
		};
	}
	return dailyRollups;
}

/**
 * The days a fraction-based rollup covers: those with a token share, plus — when turns are counted
 * per day — those with turns and no tokens, at a share of 0, so a project slice still counts their
 * turns and activity (as the shared daily stats do).
 */
function fallbackRollupDays(dailyFractions: Record<string, number>, dailyInteractions: Record<string, number> | undefined): Array<[string, number]> {
	const days = new Map(Object.entries(dailyFractions).filter(([day, fraction]) => fraction > 0 && !isUnsafeObjectKey(day)));
	for (const [day, n] of Object.entries(dailyInteractions ?? {})) {
		if (n > 0 && !isUnsafeObjectKey(day) && !days.has(day)) { days.set(day, 0); }
	}
	return [...days].sort(([a], [b]) => a.localeCompare(b));
}
