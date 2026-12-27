/**
 * Per-user budget + burn-rate anomaly status for the VS Code extension (issue #2804).
 *
 * All computation lives in the shared, editor-neutral src/budgets.ts and
 * src/anomalyDetection.ts; this module only reads the extension's settings
 * (`aiEngineeringFluency.budget.*`, `aiEngineeringFluency.alerts.anomaliesEnabled`)
 * and adapts the extension's aggregated stats into their inputs. Budgets and anomaly
 * alerts are local-only — nothing here is uploaded.
 */
import * as vscode from 'vscode';
import {
	computeBudgetStatus,
	formatBudgetProgress,
	type BudgetConfig,
	type BudgetStatus,
} from '../../src/budgets';
import { detectDayAnomaly, detectSessionAnomaly, type DayAnomaly, type SessionAnomaly } from '../../src/anomalyDetection';
import { toUtcDayKey } from '../../src/utils/dayKeys';
import { escapeMarkdownText } from '../../src/utils/markdownText';
import type { DailyTokenStats, DetailedStats, TodaySessionSummary } from '../../src/types';

const CONFIG_SECTION = 'aiEngineeringFluency';

/** Reads the `aiEngineeringFluency.budget.*` settings into the shared BudgetConfig shape. */
export function getBudgetConfigFromSettings(): BudgetConfig {
	const budget = vscode.workspace.getConfiguration(CONFIG_SECTION).get<{
		monthlyTokens?: number;
		monthlyCostUsd?: number;
		warningThresholdPct?: number;
		exceededThresholdPct?: number;
	}>('budget', {});
	return {
		monthlyTokens: budget.monthlyTokens,
		monthlyCostUsd: budget.monthlyCostUsd,
		warningThresholdPct: budget.warningThresholdPct,
		exceededThresholdPct: budget.exceededThresholdPct,
	};
}

/** Whether burn-rate anomaly alerts are enabled (default true). */
export function getAnomaliesEnabled(): boolean {
	return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('alerts.anomaliesEnabled', true);
}

/** True when any budget limit is configured via the new `budget.*` settings. */
export function hasBudgetConfigured(config: BudgetConfig = getBudgetConfigFromSettings()): boolean {
	return (config.monthlyTokens ?? 0) > 0 || (config.monthlyCostUsd ?? 0) > 0;
}

/**
 * The active monthly budget for the given detailed stats, or null when no limit is
 * configured. Cost spend prefers the GitHub Copilot billing group (same source the
 * status-bar background uses), falling back to the Copilot-rate estimate, then the
 * provider-rate estimate.
 */
export function budgetStatusFromStats(stats: DetailedStats, config: BudgetConfig = getBudgetConfigFromSettings(), now = new Date()): BudgetStatus | null {
	const month = stats.month;
	const copilotCost = month.billingGroupCosts?.['GitHub Copilot'] || month.estimatedCostCopilot || month.estimatedCost || 0;
	return computeBudgetStatus(config, {
		monthTokens: month.tokens,
		monthCostUsd: copilotCost,
		monthModelUsage: month.modelUsage,
		now,
	});
}

/** "spent / limit" text for the status bar, e.g. "$3.20/$10.00" or "42.0M/100.0M". */
export function budgetProgressText(status: BudgetStatus): string {
	return formatBudgetProgress(status);
}

/** Today's day anomaly from daily stats (UTC day keys, same as the chart pipeline). */
export function dayAnomalyFromDailyStats(daily: DailyTokenStats[], now = new Date()): DayAnomaly | null {
	const sorted = [...daily].sort((a, b) => a.date.localeCompare(b.date));
	const todayKey = toUtcDayKey(now);
	const idx = sorted.findIndex(d => d.date === todayKey);
	const todayTokens = idx >= 0 ? sorted[idx].tokens : 0;
	const previous = (idx >= 0 ? sorted.slice(0, idx) : sorted).map(d => d.tokens);
	return detectDayAnomaly(todayTokens, previous, { windowDays: 30 });
}

export interface SessionAnomalyInfo {
	session: TodaySessionSummary;
	anomaly: SessionAnomaly;
}

/** Per-session anomalies among recent sessions, strongest first (cap 5). */
export function sessionAnomaliesFromRecentSessions(sessions: TodaySessionSummary[], maxResults = 5): SessionAnomalyInfo[] {
	const usable = sessions
		.filter(s => s.totalTokens > 0)
		.sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
		.slice(0, 30);
	const results: SessionAnomalyInfo[] = [];
	for (let i = 0; i < usable.length; i++) {
		const session = usable[i];
		const history = usable.filter((_, j) => j !== i).map(s => ({ tokens: s.totalTokens, durationMs: s.activeDurationMs }));
		const anomaly = detectSessionAnomaly({ tokens: session.totalTokens, durationMs: session.activeDurationMs }, history);
		if (anomaly) {
			results.push({ session, anomaly });
		}
	}
	results.sort((a, b) => b.anomaly.ratio - a.anomaly.ratio);
	return results.slice(0, maxResults);
}

/** Key-based translator, injected (matches the extension's l10n t()). */
export type BudgetTranslate = (key: string, ...args: Array<string | number | boolean>) => string;

/** The budget line for the status-bar tooltip, or null when no budget is configured. */
export function budgetTooltipLine(status: BudgetStatus | null, t: BudgetTranslate): string | null {
	if (!status) { return null; }
	return t(
		'tooltip.budgetLine',
		t(status.kind === 'cost' ? 'budget.kind.cost' : 'budget.kind.tokens'),
		formatBudgetProgress(status),
		status.pct.toFixed(1),
		t(`budget.state.${status.state}`)
	);
}

/**
 * Anomaly lines for the status-bar tooltip: the day anomaly first, then per-session
 * anomalies. Empty when alerts are disabled or nothing is anomalous. `formatCompact`
 * renders token counts (host-supplied). The lines are Markdown: titles and paths come from
 * session logs, so they are escaped.
 */
export function anomalyTooltipLines(
	daily: DailyTokenStats[] | undefined,
	recentSessions: TodaySessionSummary[] | undefined,
	enabled: boolean,
	t: BudgetTranslate,
	formatCompact: (n: number) => string
): string[] {
	if (!enabled) { return []; }
	const lines: string[] = [];
	const day = daily ? dayAnomalyFromDailyStats(daily) : null;
	if (day) {
		lines.push(t('tooltip.anomalyDay', formatCompact(day.value), day.ratio, day.windowDays, formatCompact(Math.round(day.baseline))));
	}
	if (recentSessions) {
		for (const entry of sessionAnomaliesFromRecentSessions(recentSessions)) {
			lines.push(t(
				'tooltip.anomalySession',
				escapeMarkdownText(entry.session.title ?? entry.session.filePath),
				entry.anomaly.ratio,
				t(entry.anomaly.kind === 'burn-rate' ? 'budget.anomaly.burnRate' : 'budget.anomaly.total')
			));
		}
	}
	return lines;
}
