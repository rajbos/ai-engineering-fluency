/**
 * Pure helpers that fold Copilot cloud-agent credits into the month's GitHub Copilot cost.
 *
 * GitHub's monthly AI-credit quota counts cloud-agent runs, but they never appear in the local
 * session logs. The agent tasks API reports them per session (see `agentSessionsService.ts`), and
 * the credits are bucketed there by the UTC month each session was created in so the figure can be
 * compared with the quota's calendar month — the same UTC month `aggregatePeriodStats` uses.
 */
import type { PeriodStats } from '../../src/types';

/** USD per AI credit (1 credit = $0.01), matching `NANO_AIU_TO_DOLLARS`. */
export const USD_PER_AI_CREDIT = 0.01;

/** The `YYYY-MM` UTC bucket for a timestamp, or undefined when it is missing or unparseable. */
export function utcMonthKey(value: Date | string | number | undefined | null): string | undefined {
	if (value === undefined || value === null || value === '') { return undefined; }
	const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
	if (!Number.isFinite(ms)) { return undefined; }
	return new Date(ms).toISOString().slice(0, 7);
}

/** Add `credits` to a month bucket, ignoring non-positive or non-finite amounts. */
export function addMonthCredits(target: Record<string, number>, month: string | undefined, credits: number): void {
	if (!month || !Number.isFinite(credits) || credits <= 0) { return; }
	target[month] = (target[month] ?? 0) + credits;
}

/** Merge every bucket of `source` into `target`. */
export function mergeCreditsByMonth(target: Record<string, number>, source: Record<string, number> | undefined): void {
	if (!source) { return; }
	for (const [month, credits] of Object.entries(source)) { addMonthCredits(target, month, credits); }
}

/** Cloud-agent credits for one `YYYY-MM` bucket; 0 when there is no snapshot or no usage. */
export function cloudAgentCreditsForMonth(byMonth: Record<string, number> | undefined, month: string): number {
	const credits = byMonth?.[month];
	return typeof credits === 'number' && Number.isFinite(credits) && credits > 0 ? credits : 0;
}

/**
 * Returns `period` with the cloud-agent cost added to its total (`estimatedCost`) and to its GitHub
 * Copilot figures, or the same object when there is nothing to add. Every cost figure grows by the
 * same amount, so the total stays in step with the sum of `billingGroupCosts` and no view that
 * reads one figure or falls back to another counts the cloud agent twice or not at all.
 * `cloudAgentCostUsd` records how much of the total it is, so the views can show local and cloud
 * usage separately.
 */
export function withCloudAgentCost(period: PeriodStats, credits: number): PeriodStats {
	if (!(credits > 0)) { return period; }
	const usd = credits * USD_PER_AI_CREDIT;
	const costs = period.billingGroupCosts ?? {};
	return {
		...period,
		estimatedCost: (period.estimatedCost ?? 0) + usd,
		estimatedCostCopilot: (period.estimatedCostCopilot ?? 0) + usd,
		billingGroupCosts: { ...costs, 'GitHub Copilot': (costs['GitHub Copilot'] ?? 0) + usd },
		cloudAgentCostUsd: usd,
	};
}
