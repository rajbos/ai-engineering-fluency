/**
 * Per-user monthly budgets (issue #2804).
 *
 * Editor-neutral, pure functions: the VS Code extension, the CLI and the desktop app
 * all call computeBudgetStatus() with their own config source (extension settings,
 * CLI config file) and their own aggregated month stats. Nothing here reads files,
 * settings or the network — hosts inject everything through the arguments.
 *
 * A budget is either a monthly token limit or a monthly cost limit (USD, priced with
 * the bundled modelPricing.json at Copilot AI-Credit rates by default, matching the
 * extension's `estimatedCostCopilot`). When both are configured, the one that is
 * proportionally closest to (or past) its limit is reported as the active budget.
 *
 * Budgets are local-only: nothing in this module is ever uploaded (the sharing server
 * gets a team budget of its own — see docs/specs/budgets-alerts.md).
 */
import modelPricingData from './modelPricing.json';
import { calculateEstimatedCost } from './tokenEstimation';
import type { ModelPricing, ModelUsage } from './types';
import { toLocalDayKey } from './utils/dayKeys';

/** User-configured budget. Both limits are optional; a value <= 0 (or absent) disables that limit. */
export interface BudgetConfig {
	/** Monthly token budget. 0/undefined = no token budget. */
	monthlyTokens?: number;
	/** Monthly cost budget in USD. 0/undefined = no cost budget. */
	monthlyCostUsd?: number;
	/** Percentage of the limit at which the budget enters the warning state (default 80). */
	warningThresholdPct?: number;
	/** Percentage of the limit at which the budget is exceeded (default 100). */
	exceededThresholdPct?: number;
}

export const DEFAULT_WARNING_THRESHOLD_PCT = 80;
export const DEFAULT_EXCEEDED_THRESHOLD_PCT = 100;

export type BudgetKind = 'tokens' | 'cost';
export type BudgetState = 'ok' | 'warning' | 'exceeded';

export interface BudgetStatus {
	kind: BudgetKind;
	/** Display unit: 'tokens' or 'USD'. */
	unit: 'tokens' | 'USD';
	/** The configured limit (tokens or USD), always > 0. */
	limit: number;
	/** Spent so far this month, in the same unit as `limit`. */
	spent: number;
	/** spent / limit * 100, rounded to one decimal. 0 when there is no limit. */
	pct: number;
	state: BudgetState;
	warningThresholdPct: number;
	exceededThresholdPct: number;
	/** Budgets are monthly, in the user's local calendar month. */
	period: 'month';
	/** Local-calendar month key of the budget window, YYYY-MM. */
	monthKey: string;
}

/** Usage input for one calendar month. Either field may be supplied; cost wins when both are. */
export interface BudgetUsageInput {
	/** Total tokens spent in the current local month. */
	monthTokens: number;
	/**
	 * Precomputed month cost in USD (e.g. PeriodStats.estimatedCostCopilot). When present
	 * it is used as-is; otherwise `monthModelUsage` is priced through `deps`.
	 */
	monthCostUsd?: number;
	/** Per-model usage of the current month, used to estimate cost when `monthCostUsd` is absent. */
	monthModelUsage?: ModelUsage;
	/** Reference time; defaults to now. Injected so tests are deterministic. */
	now?: Date;
}

/** Injectable dependencies. Defaults price with the bundled modelPricing.json. */
export interface BudgetDeps {
	modelPricing?: { [key: string]: ModelPricing };
	/** Which rate set prices the cost budget. 'copilot' (default) matches estimatedCostCopilot. */
	pricingSource?: 'provider' | 'copilot';
}

/** Resolves the effective thresholds, applying the defaults for unset values. */
export function resolveBudgetThresholds(config: BudgetConfig): { warningThresholdPct: number; exceededThresholdPct: number } {
	const warning = Number.isFinite(config.warningThresholdPct) && (config.warningThresholdPct ?? 0) > 0
		? config.warningThresholdPct!
		: DEFAULT_WARNING_THRESHOLD_PCT;
	const exceeded = Number.isFinite(config.exceededThresholdPct) && (config.exceededThresholdPct ?? 0) > 0
		? config.exceededThresholdPct!
		: DEFAULT_EXCEEDED_THRESHOLD_PCT;
	// Keep the ordering sane even for a misconfigured pair: warning never above exceeded.
	return {
		warningThresholdPct: Math.min(warning, exceeded),
		exceededThresholdPct: exceeded,
	};
}

/** Maps a spent percentage to a state using the given thresholds. */
export function budgetStateForPct(pct: number, warningThresholdPct: number, exceededThresholdPct: number): BudgetState {
	if (pct >= exceededThresholdPct) { return 'exceeded'; }
	if (pct >= warningThresholdPct) { return 'warning'; }
	return 'ok';
}

/** Local-calendar month key (YYYY-MM) for a date. */
export function monthKeyForDate(now: Date): string {
	return toLocalDayKey(now).slice(0, 7);
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

function buildStatus(
	kind: BudgetKind,
	limit: number,
	spent: number,
	thresholds: { warningThresholdPct: number; exceededThresholdPct: number },
	monthKey: string
): BudgetStatus {
	const pct = limit > 0 ? round1((spent / limit) * 100) : 0;
	return {
		kind,
		unit: kind === 'tokens' ? 'tokens' : 'USD',
		limit,
		spent,
		pct,
		state: budgetStateForPct(pct, thresholds.warningThresholdPct, thresholds.exceededThresholdPct),
		warningThresholdPct: thresholds.warningThresholdPct,
		exceededThresholdPct: thresholds.exceededThresholdPct,
		period: 'month',
		monthKey,
	};
}

/**
 * Computes the active budget status for the current local month, or null when no limit
 * is configured. When both a token and a cost limit are set, the one with the higher
 * percentage of its limit spent is returned (cost wins a tie), so the status always
 * reflects the budget closest to being blown.
 */
export function computeBudgetStatus(
	config: BudgetConfig | null | undefined,
	usage: BudgetUsageInput,
	deps: BudgetDeps = {}
): BudgetStatus | null {
	if (!config) { return null; }
	const tokensLimit = config.monthlyTokens ?? 0;
	const costLimit = config.monthlyCostUsd ?? 0;
	if (!(tokensLimit > 0) && !(costLimit > 0)) { return null; }

	const now = usage.now ?? new Date();
	const monthKey = monthKeyForDate(now);
	const thresholds = resolveBudgetThresholds(config);

	const pricing = deps.modelPricing ?? (modelPricingData.pricing as { [key: string]: ModelPricing });
	const pricingSource = deps.pricingSource ?? 'copilot';
	const spentCost = usage.monthCostUsd
		?? (usage.monthModelUsage ? calculateEstimatedCost(usage.monthModelUsage, pricing, pricingSource) : 0);
	const spentTokens = Math.max(0, usage.monthTokens);

	const candidates: BudgetStatus[] = [];
	if (tokensLimit > 0) {
		candidates.push(buildStatus('tokens', tokensLimit, spentTokens, thresholds, monthKey));
	}
	if (costLimit > 0) {
		candidates.push(buildStatus('cost', costLimit, spentCost, thresholds, monthKey));
	}
	// Highest pct first; cost before tokens on a tie.
	candidates.sort((a, b) => (b.pct - a.pct) || (a.kind === 'cost' ? -1 : 1));
	return candidates[0];
}

/** Formats one budget amount for compact display: tokens get K/M/B suffixes, cost gets a $ prefix. */
export function formatBudgetAmount(kind: BudgetKind, value: number): string {
	if (kind === 'cost') {
		return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	}
	if (!Number.isFinite(value) || value < 0) { return '0'; }
	if (value >= 1_000_000_000) { return `${(value / 1_000_000_000).toFixed(1)}B`; }
	if (value >= 1_000_000) { return `${(value / 1_000_000).toFixed(1)}M`; }
	if (value >= 1_000) { return `${(value / 1_000).toFixed(1)}K`; }
	return value.toString();
}

/** "spent / limit" display pair for the status bar / segment, e.g. "$3.20/$10.00" or "42.0M/100.0M". */
export function formatBudgetProgress(status: BudgetStatus): string {
	return `${formatBudgetAmount(status.kind, status.spent)}/${formatBudgetAmount(status.kind, status.limit)}`;
}
