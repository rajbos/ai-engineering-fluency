/**
 * The values the VS Code status bar item shows, shared with the desktop app's tray item so both
 * hosts report the same numbers for the same data.
 *
 * Editor-neutral: hosts pass in their own number formatting (compact or not, locale) and add
 * their own icons and labels around the values.
 */

import type { DetailedStats, PeriodStats } from './types';

/** Which periods a status bar part shows; same values as `aiEngineeringFluency.display.statusBar.*`. */
export type StatusBarDisplaySetting = 'none' | 'today' | 'last30days' | 'currentMonth' | 'both' | 'todayAndCurrentMonth';

export type StatusBarPeriod = 'today' | 'last30days' | 'currentMonth';

/** The periods a setting shows, in display order. */
export function statusBarPeriods(show: StatusBarDisplaySetting): StatusBarPeriod[] {
    const periods: StatusBarPeriod[] = [];
    if (show === 'today' || show === 'both' || show === 'todayAndCurrentMonth') { periods.push('today'); }
    if (show === 'last30days' || show === 'both') { periods.push('last30days'); }
    if (show === 'currentMonth' || show === 'todayAndCurrentMonth') { periods.push('currentMonth'); }
    return periods;
}

export function statsForPeriod(stats: DetailedStats, period: StatusBarPeriod): PeriodStats {
    switch (period) {
        case 'today': return stats.today;
        case 'last30days': return stats.last30Days;
        case 'currentMonth': return stats.month;
    }
}

/** Sums per-provider costs into a total-across-all-providers figure. */
export function sumBillingGroupCosts(billingGroupCosts: Record<string, number> | undefined): number {
    return Object.values(billingGroupCosts ?? {}).reduce((s, v) => s + v, 0);
}

/**
 * A period's total cost across providers. Falls back to the Copilot estimate only for stats
 * that predate the per-provider breakdown (no `billingGroupCosts` at all).
 */
export function periodTotalCost(period: PeriodStats): number {
    const billingTotal = sumBillingGroupCosts(period.billingGroupCosts);
    return billingTotal > 0 || period.billingGroupCosts ? billingTotal : (period.estimatedCostCopilot ?? 0);
}

/** Dollar amount as the status bar shows it: `$1,234.50`. */
export function formatStatusBarCost(value: number, locale?: string): string {
    return `$${value.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Token count as the status bar shows it: `1.2M` when compact, else `1,234,567`. */
export function formatStatusBarTokens(value: number, compact: boolean, locale?: string): string {
    if (!compact) { return value.toLocaleString(locale); }
    return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

/** The token values for a setting, one per period, formatted by the host. */
export function statusBarTokenValues(show: StatusBarDisplaySetting, stats: DetailedStats, format: (value: number) => string): string[] {
    return statusBarPeriods(show).map((p) => format(statsForPeriod(stats, p).tokens));
}

/**
 * Whether to show "no session data" instead of the values. Usage only GitHub reports has a cost for
 * the month but no sessions, so it still counts when that cost is on show: in the values
 * (`showCost`) or in a budget (`showsBudget`).
 */
export function hasNothingToShow(stats: DetailedStats, showCost: StatusBarDisplaySetting, showsBudget = false): boolean {
    if (stats.today.sessions > 0 || stats.last30Days.sessions > 0) { return false; }
    const showsMonthCost = showsBudget || statusBarPeriods(showCost).includes('currentMonth');
    return !(showsMonthCost && periodTotalCost(stats.month) > 0);
}

/** The cost values for a setting, one per period. */
export function statusBarCostValues(show: StatusBarDisplaySetting, stats: DetailedStats, locale?: string): string[] {
    return statusBarPeriods(show).map((p) => formatStatusBarCost(periodTotalCost(statsForPeriod(stats, p)), locale));
}
