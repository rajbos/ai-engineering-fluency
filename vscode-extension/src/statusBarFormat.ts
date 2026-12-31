/**
 * Pure formatting for the status bar and its hover tooltip: period selection, the cost and token
 * tables, and the Copilot budget gauge. No `vscode` API and no tracker state, so it is unit-testable.
 */
import { type StatusBarDisplaySetting, sumBillingGroupCosts } from '../../src/statusBarText';
import type { DetailedStats, PeriodStats } from '../../src/types';
import { unpricedTokensToShow } from '../../src/unpricedUsage';
import { escapeMarkdownText } from '../../src/utils/markdownText';
import { t as l10nT } from './l10n';

const l10n = { t: l10nT };

export type { StatusBarDisplaySetting };

/**
 * Determines which secondary period section to show in the hover tooltip.
 * Returns 'last30days' if either setting explicitly requests a rolling 30-day window
 * (i.e. 'last30days' or 'both'), preserving backwards-compatible behaviour.
 * Otherwise returns 'currentMonth' so users who opted into current-month views
 * see a consistent tooltip.
 */
export function tooltipSecondaryPeriod(
	tokensSetting: StatusBarDisplaySetting,
	costSetting: StatusBarDisplaySetting,
): 'last30days' | 'currentMonth' {
	const usesLast30 = (s: StatusBarDisplaySetting) => s === 'last30days' || s === 'both';
	return usesLast30(tokensSetting) || usesLast30(costSetting) ? 'last30days' : 'currentMonth';
}

/** Sums per-provider costs into a total-across-all-providers figure. */
export function defaultSumBillingGroupCosts(billingGroupCosts: Record<string, number> | undefined): number {
	return sumBillingGroupCosts(billingGroupCosts);
}

/**
 * Computes the figures for the Copilot Budget gauge row: total spend against budget
 * (locally-tracked usage plus any usage the Copilot API reports that this device has no
 * local session data for) and how much budget remains. Folding the untracked gap into the
 * headline total keeps the "$X / $Y" figure consistent with the bar's percentage, so a
 * reader doesn't have to subtract the untracked sub-row themselves to find out how much
 * budget is actually left — that figure is rendered as its own sub-row.
 */
export function computeCopilotBudgetDisplay(
	copilotCost: number,
	budget: number,
	apiUsedUsd: number | null,
): { totalUsed: number; remaining: number; trackedRatio: number; gapRatio: number; gapUsd: number } {
	const gapUsd = apiUsedUsd !== null ? Math.max(0, apiUsedUsd - copilotCost) : 0;
	const totalUsed = copilotCost + gapUsd;
	const remaining = budget - totalUsed;
	const trackedRatio = budget > 0 ? copilotCost / budget : 0;
	const gapRatio = budget > 0 ? gapUsd / budget : 0;
	return { totalUsed, remaining, trackedRatio, gapRatio, gapUsd };
}

/**
 * Labels for the indented sub-rows rendered under the "🎯 Copilot Budget" gauge row, in order.
 *
 * Each figure gets its own short line rather than being crammed into one: the tracked and
 * untracked amounts used to share a single "$X tracked here + $Y untracked (other
 * devices/cloud)" row that wrapped mid-parenthetical, and remaining budget used to be appended
 * to the gauge row itself, where "$X / $Y · $Z left" pushed that row onto a second line too.
 * Remaining budget is always listed; the tracked/untracked split only when there is a gap
 * worth a cent to split.
 */
export function buildCopilotBudgetSubRowLabels(copilotCost: number, remaining: number, gapUsd: number): string[] {
	const labels: string[] = [];
	if (gapUsd > 0.005) {
		labels.push(l10n.t('tooltip.budgetTrackedHere', `$${copilotCost.toFixed(2)}`));
		labels.push(l10n.t('tooltip.budgetUntracked', `$${gapUsd.toFixed(2)}`));
	}
	labels.push(remaining >= 0
		? l10n.t('tooltip.budgetRemaining', `$${remaining.toFixed(2)}`)
		: l10n.t('tooltip.budgetOverBy', `$${Math.abs(remaining).toFixed(2)}`));
	return labels;
}

/**
 * Trailing spacer appended to every non-final cell of the hover tooltip's Markdown tables.
 *
 * VS Code renders tooltip Markdown without any stylesheet this extension can reach, so table
 * cells sit flush against each other and columns of long numbers visually run together.
 * Widening each cell with non-breaking spaces is the only column gutter available.
 */
export const TOOLTIP_COLUMN_GUTTER = '&nbsp;'.repeat(6);

/**
 * Formats the main stats table in Markdown for the status bar hover tooltip.
 * Renders Today, Current Month, and Last 30 Days columns side by side.
 */
export function formatTooltipStatsTable(
	detailedStats: DetailedStats,
	sumCosts: (costs: Record<string, number> | undefined) => number = defaultSumBillingGroupCosts
): string {
	// Gutter padding on every column but the last — the header row included, so a header and its
	// values agree on one column width — keeps the three period columns from running together.
	const pad = (cell: string) => `${cell}${TOOLTIP_COLUMN_GUTTER}`;
	const row = (label: string, today: string, month: string, last30Days: string) =>
		`| ${pad(label)} | ${pad(today)} | ${pad(month)} | ${last30Days} |\n`;
	// Hide decimals once the rounded display value reaches 1000+ so large totals stay readable.
	const formatUsageValue = (n: number, fractionDigits: number, unit: string) => {
		const rounded = Math.round(n * (10 ** fractionDigits)) / (10 ** fractionDigits);
		const format = Math.abs(rounded) >= 1000
			? { minimumFractionDigits: 0, maximumFractionDigits: 0 }
			: { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits };
		return `${n.toLocaleString(undefined, format)} ${unit}`;
	};
	const grams = (n: number) => formatUsageValue(n, 2, 'grams');
	const liters = (n: number) => formatUsageValue(n, 3, 'liters');
	const tokens = (period: PeriodStats) => period.tokens.toLocaleString();
	const copilotCost = (period: PeriodStats) => `$ ${(period.estimatedCostCopilot ?? 0).toFixed(2)}`;
	const allProvidersCost = (period: PeriodStats) => `$ ${sumCosts(period.billingGroupCosts).toFixed(2)}`;
	const { today, month, last30Days } = detailedStats;
	const syncedTokens = (period: PeriodStats) => (period.syncedUsage?.tokens ?? 0).toLocaleString();
	const syncedRow = [today, month, last30Days].some(period => period.syncedUsage)
		? row(`↳ ${l10n.t('tooltip.syncedLabel')} :`, syncedTokens(today), syncedTokens(month), syncedTokens(last30Days))
		: '';
	const leftOut = [today, month, last30Days].map(unpricedTokensToShow);
	const leftOutCell = (count: number) => count > 0 ? count.toLocaleString() : '—';
	const leftOutRow = leftOut.some(count => count > 0)
		? row(`${l10n.t('tooltip.unpricedTokensLabel')} :`, leftOutCell(leftOut[0]), leftOutCell(leftOut[1]), leftOutCell(leftOut[2]))
		: '';

	return (
		row('', `📅 ${l10n.t('tooltip.todayLabel')}`, `📊 ${l10n.t('tooltip.currentMonthLabel')}`, `📈 ${l10n.t('tooltip.last30DaysLabel')}`) +
		`|:---|:---|:---|:---|\n` +
		row(`${l10n.t('tooltip.tokensLabel')} :`, tokens(today), tokens(month), tokens(last30Days)) +
		syncedRow +
		row(`${l10n.t('tooltip.copilotCostLabel')} :`, copilotCost(today), copilotCost(month), copilotCost(last30Days)) +
		row(`${l10n.t('tooltip.allProvidersCostLabel')} :`, allProvidersCost(today), allProvidersCost(month), allProvidersCost(last30Days)) +
		leftOutRow +
		row(`${l10n.t('tooltip.co2Label')} :`, grams(today.co2), grams(month.co2), grams(last30Days.co2)) +
		row(`${l10n.t('tooltip.waterLabel')} :`, liters(today.waterUsage), liters(month.waterUsage), liters(last30Days.waterUsage))
	);
}

/**
 * The Copilot Budget gauge row's rendered pieces. Built by the tracker rather than by
 * formatProviderCostTable() because they depend on the live API balance and on SVG rendering,
 * which would drag an extension host into what is otherwise a pure string formatter.
 */
export interface CopilotBudgetGauge {
	/** Total spend against budget, e.g. "$794.07 / $1250.00". */
	usedOfBudget: string;
	/** Markdown image cell holding the two-segment (tracked + untracked) bar. */
	barCell: string;
	/** Indented sub-row labels, from buildCopilotBudgetSubRowLabels(). */
	subRowLabels: string[];
	/** Where the budget figure came from (not currently rendered in the tooltip). */
	source: string;
}

/**
 * Formats the "💰 Costs by Provider" table for the status bar hover tooltip: the Copilot Budget
 * gauge and its sub-rows on top (when a budget is set), then every provider's share of total
 * monthly spend.
 *
 * The section title doubles as the table's header row. A title line above an empty `|  |  |  |`
 * header left a blank band between the two, wasting vertical space in a popup narrow enough that
 * rows already wrap. Costs are right-aligned (`---:`) with the same trailing gutter as the period
 * table, so every amount ends at the same offset instead of drifting with each provider name's
 * length.
 *
 * Returns an empty string when there are no providers, so the caller appends nothing.
 */
export function formatProviderCostTable(
	monthCosts: Record<string, number>,
	totalCost: number,
	gauge: CopilotBudgetGauge | null,
	shareBarCell: (ratio: number) => string,
): string {
	const providers = Object.keys(monthCosts).sort((a, b) => (monthCosts[b] ?? 0) - (monthCosts[a] ?? 0));
	if (providers.length === 0) { return ''; }
	const pad = (cell: string) => `${cell}${TOOLTIP_COLUMN_GUTTER}`;
	let markdown = `\n| 💰 ${l10n.t('tooltip.costsByProvider')} |  |  |\n|:---|---:|:---|\n`;
	if (gauge) {
		markdown += `| 🎯 ${pad(l10n.t('tooltip.copilotBudgetLabel'))} | ${pad(gauge.usedOfBudget)} | ${gauge.barCell} |\n`;
		for (const label of gauge.subRowLabels) {
			markdown += `| &nbsp;&nbsp;↳ ${label} |  |  |\n`;
		}
		markdown += `| **${l10n.t('tooltip.shareOfTotalSpend')}** |  |  |\n`;
	}
	for (const provider of providers) {
		const cost = monthCosts[provider] ?? 0;
		markdown += `| ${pad(escapeMarkdownText(provider))} | ${pad(`$${cost.toFixed(2)}`)} | ${shareBarCell(totalCost > 0 ? cost / totalCost : 0)} |\n`;
	}
	return markdown;
}
