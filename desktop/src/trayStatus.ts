/**
 * The desktop app's counterpart of the VS Code extension's status bar item: the same token (and
 * cost) values, shown where a tray app can show them. A Windows tray icon cannot carry text, so
 * the values go into the icon's hover tooltip and into a line at the top of the tray menu that
 * opens Details when clicked, as a click on the status bar item does in VS Code. The app window's
 * own status bar (statusBar.ts) shows the same line.
 *
 * Kept free of `electron` imports so it can be unit-tested under plain Node.
 */

import type { DetailedStats } from '../../src/types';
import {
    formatStatusBarTokens,
    statusBarCostValues,
    statusBarPeriods,
    statusBarTokenValues,
    type StatusBarDisplaySetting,
    type StatusBarPeriod,
} from '../../src/statusBarText';

export const TRAY_APP_NAME = 'AI Engineering Fluency';

/**
 * Windows truncates a tray tooltip to 127 characters (NOTIFYICONDATA.szTip); longer text is cut
 * mid-word, so the tooltip is kept under it.
 */
export const TRAY_TOOLTIP_MAX_LENGTH = 127;

/** Same defaults as `aiEngineeringFluency.display.statusBar.showTokens` / `showCost`. */
export const TRAY_SHOW_TOKENS: StatusBarDisplaySetting = 'both';
export const TRAY_SHOW_COST: StatusBarDisplaySetting = 'none';

const PERIOD_LABELS: Record<StatusBarPeriod, string> = {
    today: 'today',
    last30days: 'last 30 days',
    currentMonth: 'this month',
};

export interface TrayStatusOptions {
    compactNumbers: boolean;
    showTokens?: StatusBarDisplaySetting;
    showCost?: StatusBarDisplaySetting;
    locale?: string;
}

export interface TrayStatus {
    /** The first tray menu line, e.g. `Tokens: 1.2M today | 34.5M last 30 days`. */
    menuLabel: string;
    /** The tray icon's hover text, at most TRAY_TOOLTIP_MAX_LENGTH characters. */
    tooltip: string;
}

/** `1.2M today | 34.5M last 30 days`: the status bar's values, each named by its period. */
function labelledValues(values: string[], periods: StatusBarPeriod[]): string {
    return values.map((v, i) => `${v} ${PERIOD_LABELS[periods[i]]}`).join(' | ');
}

/**
 * The tray status for the current stats. `stats` is null while the first scan runs; a scan that
 * found no session files reports that instead of a row of zeros, like the status bar does.
 */
export function buildTrayStatus(stats: DetailedStats | null, options: TrayStatusOptions): TrayStatus {
    if (!stats) {
        return { menuLabel: 'Loading token usage…', tooltip: `${TRAY_APP_NAME}\nLoading token usage…` };
    }
    // Same rule as the status bar's "no session data" text.
    if (stats.today.sessions === 0 && stats.last30Days.sessions === 0) {
        return { menuLabel: 'No session data found', tooltip: `${TRAY_APP_NAME}\nNo session data found` };
    }
    const showTokens = options.showTokens ?? TRAY_SHOW_TOKENS;
    const showCost = options.showCost ?? TRAY_SHOW_COST;
    const lines: string[] = [];
    if (showTokens !== 'none') {
        const values = statusBarTokenValues(showTokens, stats, (v) => formatStatusBarTokens(v, options.compactNumbers, options.locale));
        lines.push(`Tokens: ${labelledValues(values, statusBarPeriods(showTokens))}`);
    }
    if (showCost !== 'none') {
        lines.push(`Cost: ${labelledValues(statusBarCostValues(showCost, stats, options.locale), statusBarPeriods(showCost))}`);
    }
    if (lines.length === 0) {
        return { menuLabel: TRAY_APP_NAME, tooltip: TRAY_APP_NAME };
    }
    return { menuLabel: lines.join('  ·  '), tooltip: fitTooltip([TRAY_APP_NAME, ...lines]) };
}

/** Joins the lines, dropping trailing ones (never the first) until it fits the Windows limit. */
function fitTooltip(lines: string[]): string {
    const kept = [...lines];
    while (kept.length > 1 && kept.join('\n').length > TRAY_TOOLTIP_MAX_LENGTH) { kept.pop(); }
    const text = kept.join('\n');
    return text.length > TRAY_TOOLTIP_MAX_LENGTH ? `${text.slice(0, TRAY_TOOLTIP_MAX_LENGTH - 1)}…` : text;
}
