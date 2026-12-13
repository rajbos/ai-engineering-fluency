/**
 * Cost by task category for a Usage Analysis period: how many tokens, sessions and
 * estimated dollars each kind of work (Coding, Debugging, Delegation, ...) took.
 *
 * A session's tokens and cost are split across categories by its `taskCategoryShares`
 * (falling back to its primary category, then "Conversation"), the same attribution the
 * Chart view's "By Task" split uses (`resolveTaskCategoryShares` in statsHelpers.ts), so
 * the two views agree. Shared by the extension and the CLI so both hosts fill the period
 * the same way.
 */
import type { ModelPricing, ModelUsage, TaskCategoryCostTotals, UsageAnalysisPeriod } from './types';
import type { TaskCategory, TaskCategoryBreakdown } from './taskClassification';
import { calculateEstimatedCost } from './tokenEstimation';
import { resolveTaskCategoryShares } from './statsHelpers';
import { isUnsafeObjectKey } from './utils/protoGuard';

/** What one session contributes to a period's cost-by-task-category totals. */
export interface TaskCategoryCostSessionInput {
	/** The session's token total (actual when known, otherwise estimated). */
	tokens: number;
	modelUsage: ModelUsage | undefined;
	taskCategory?: TaskCategory;
	taskCategoryShares?: TaskCategoryBreakdown;
	/** Exact Copilot billing for the session, when the editor reported it; preferred over the estimate. */
	exactCostDollars?: number;
	/** 1 for a session, 0 for a sub-agent transcript folded into its parent (see sessionCounting.ts). */
	sessionWeight: number;
}

/**
 * Fold one session into `period.taskCategoryCost`. The session's cost is its exact Copilot
 * billing when known, otherwise the provider-rate estimate — the same figure the Recent
 * Sessions table shows for it.
 */
export function mergeTaskCategoryCost(
	period: UsageAnalysisPeriod,
	session: TaskCategoryCostSessionInput,
	modelPricing: { [key: string]: ModelPricing },
): void {
	const tokens = Number(session.tokens) || 0;
	const cost = session.exactCostDollars ?? calculateEstimatedCost(session.modelUsage ?? {}, modelPricing);
	if (tokens <= 0 && cost <= 0) { return; }
	const safeCategory = session.taskCategory && !isUnsafeObjectKey(session.taskCategory) ? session.taskCategory : undefined;
	const shares = resolveTaskCategoryShares(safeCategory, session.taskCategoryShares);
	const totals = period.taskCategoryCost ??= {};
	for (const [category, shareRaw] of Object.entries(shares)) {
		if (isUnsafeObjectKey(category)) { continue; }
		const share = Number(shareRaw) || 0;
		if (share <= 0) { continue; }
		const entry: TaskCategoryCostTotals = (Object.hasOwn(totals, category) && totals[category]) || { tokens: 0, sessions: 0, costUsd: 0 };
		entry.tokens += tokens * share;
		entry.sessions += session.sessionWeight * share;
		entry.costUsd += cost * share;
		totals[category] = entry;
	}
}

/** One row of the "Cost by task category" table. */
export interface TaskCategoryCostRow {
	category: string;
	tokens: number;
	/** Weighted session count: a session split 60/40 counts 0.6 and 0.4. */
	sessions: number;
	costUsd: number;
	/** Percentage (0–100) of the period's classified tokens. */
	tokenSharePercent: number;
	/** Percentage (0–100) of the period's classified cost. */
	costSharePercent: number;
	/** Cost per weighted session; null when the category has no whole-session weight. */
	costPerSession: number | null;
}

/** Rows for a period, most expensive first (then by tokens). Empty when nothing was classified. */
export function buildTaskCategoryCostRows(totals: UsageAnalysisPeriod['taskCategoryCost']): TaskCategoryCostRow[] {
	const entries = Object.entries(totals ?? {}).filter(([category, t]) => !isUnsafeObjectKey(category) && t && (t.tokens > 0 || t.costUsd > 0));
	const totalTokens = entries.reduce((sum, [, t]) => sum + t.tokens, 0);
	const totalCost = entries.reduce((sum, [, t]) => sum + t.costUsd, 0);
	return entries
		.map(([category, t]) => ({
			category,
			tokens: t.tokens,
			sessions: t.sessions,
			costUsd: t.costUsd,
			tokenSharePercent: totalTokens > 0 ? (t.tokens / totalTokens) * 100 : 0,
			costSharePercent: totalCost > 0 ? (t.costUsd / totalCost) * 100 : 0,
			costPerSession: t.sessions > 0 ? t.costUsd / t.sessions : null,
		}))
		.sort((a, b) => (b.costUsd - a.costUsd) || (b.tokens - a.tokens) || a.category.localeCompare(b.category));
}
