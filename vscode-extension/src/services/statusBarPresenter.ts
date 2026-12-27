/**
 * The two status bar items: today's usage with its tooltip, loading state and budget colour, and the
 * new-insights badge. The table formatting is in `statusBarFormat.ts`.
 */
import * as vscode from 'vscode';
import type { DayAnomaly } from '../../../src/anomalyDetection';
import { trackedBillingGroupCosts } from '../../../src/copilotQuotaCost';
import { aiuToUsd } from '../../../src/hydrafusion';
import { hasNothingToShow, statusBarCostValues, type StatusBarDisplaySetting, statusBarTokenValues } from '../../../src/statusBarText';
import type { DetailedStats } from '../../../src/types';
import { toUtcDayKey } from '../../../src/utils/dayKeys';
import { escapeMarkdownParagraphs } from '../../../src/utils/markdownText';
import {
	anomalyTooltipLines,
	budgetProgressText,
	budgetStatusFromStats,
	budgetTooltipLine,
	dayAnomalyFromDailyStats,
	getAnomaliesEnabled,
	hasBudgetConfigured,
	sessionAnomaliesFromRecentSessions,
	type SessionAnomalyInfo,
} from '../budgetStatus';
import { formatAccountBudgetLines } from '../githubAccountBudgets';
import { generateLoadingSvg } from '../loadingTooltipSvg';
import { type NotificationBudget, showWithTurnOff } from '../notificationBudget';
import type { SessionFilePreload } from '../refreshPolicy';
import type { StatsLoadingState } from '../statsLoadingState';
import {
	buildCopilotBudgetSubRowLabels,
	computeCopilotBudgetDisplay,
	type CopilotBudgetGauge,
	defaultSumBillingGroupCosts,
	formatProviderCostTable,
	formatTooltipStatsTable,
} from '../statusBarFormat';
import { buildBarSvg, buildTwoSegmentBarSvg } from '../tooltipBars';
import type { GitHubAccountService } from './githubAccountService';
import type { InsightsService } from './insightsService';
import { t as l10nT } from '../l10n';
import type { DetailsPanel } from '../panels/detailsPanel';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { StatsRefresher } from './statsRefresher';
import type { StatsStore } from './statsStore';

const l10n = { t: l10nT };

/** What {@link StatusBarPresenter} needs from the extension; `CopilotTokenTracker` provides it. */
export interface StatusBarPresenterHost {
	readonly stats: Pick<StatsStore, 'daily' | 'detailed' | 'fullDaily' | 'usage'>;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	readonly _devBranch: string | undefined;
	readonly detailsPanel: Pick<DetailsPanel, '_detailsPanelIsLoading'>;
	readonly _loadingEditors: { icon: string; name: string }[];
	readonly refresher: Pick<StatsRefresher, '_prevLoadingPercentage'>;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, '_accountBudgets' | '_copilotPlanResolved' | '_copilotQuotaEntitlements'>;
	/** Evaluates the usage insights and surfaces new ones. */
	readonly insights: Pick<InsightsService, '_newInsightCount' | '_topInsightId' | '_topInsightTitle'>;
	log(message: string): void;
	/** Formats a token count using K/M suffixes for compact display (e.g. */
	formatCompact(value: number): string;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, '_buildCopilotApiBalance'>;
}

export class StatusBarPresenter {
	statusBarItem!: vscode.StatusBarItem;
	/** Dedicated status bar item for insights — shown only when new insights exist. */
	insightsStatusBarItem!: vscode.StatusBarItem;
	/** UTC day key for which a burn-rate anomaly notification was already shown (once per day). */
	private _lastNotifiedAnomalyDay: string | undefined;
	/** The last non-badge status bar text (so badge can be appended/removed). */
	private _statusBarBaseText = '';

	constructor(private readonly host: StatusBarPresenterHost) {}

	initializeStatusBar(): void {
		this.statusBarItem = vscode.window.createStatusBarItem('ai-engineering-fluency', vscode.StatusBarAlignment.Right, 102);
		this.statusBarItem.name = l10n.t("statusBar.name");
		this.setStatusBarText(l10n.t("statusBar.loadingText"));
		this.statusBarItem.tooltip = l10n.t("statusBar.tooltip");
		this.statusBarItem.command = 'aiEngineeringFluency.showDetails';
		this.statusBarItem.show();

		// Separate insights badge — hidden until there are new insights
		this.insightsStatusBarItem = vscode.window.createStatusBarItem('ai-engineering-fluency-insights', vscode.StatusBarAlignment.Right, 101);
		this.insightsStatusBarItem.name = l10n.t("statusBar.nameInsights");
		this.insightsStatusBarItem.command = 'aiEngineeringFluency.openInsightsTab';
		// starts hidden; shown in refreshStatusBarInsightBadge when count > 0

		this.host.log('Status bar item created and shown');
	}

	setStatusBarText(text: string): void {
		this._statusBarBaseText = text;
		this.statusBarItem.text = this.host._devBranch ? `${text} [${this.host._devBranch}]` : text;
	}

	/**
	 * Repaints the insights badge. `topInsight` is set unconditionally rather than carried over:
	 * once the previous top insight is dismissed, snoozed or marked done, keeping it would leave
	 * the tooltip naming — and a click scrolling to — a card that is no longer at the top of the
	 * list. Callers that only know the count use `refreshInsightBadgeFromState`.
	 */
	refreshStatusBarInsightBadge(count: number, topInsight?: { title: string; id: string }): void {
		this.host.insights._newInsightCount = count;
		this.host.insights._topInsightTitle = topInsight?.title ?? null;
		this.host.insights._topInsightId = topInsight?.id ?? null;
		// Main status bar: remove the 💡 badge — it now lives in its own item
		this.setStatusBarText(this._statusBarBaseText);

		if (count > 0) {
			const label = count === 1 ? '1 insight' : `${count} insights`;
			this.insightsStatusBarItem.text = `💡 ${label}`;
			const tooltip = new vscode.MarkdownString();
			tooltip.isTrusted = false;
			tooltip.appendMarkdown(`**${l10n.t('aiFluencyInsights')}** — ${label} waiting for you\n\n`);
			if (this.host.insights._topInsightTitle) {
				// Can carry an automation's name, which comes from local files.
				tooltip.appendMarkdown(`${escapeMarkdownParagraphs(this.host.insights._topInsightTitle)}\n\n`);
			}
			tooltip.appendMarkdown('Click to open the Insights tab');
			this.insightsStatusBarItem.tooltip = tooltip;
			// Pass the insight the tooltip names so the click lands on that card, not just the tab.
			this.insightsStatusBarItem.command = this.host.insights._topInsightId
				? { command: 'aiEngineeringFluency.openInsightsTab', title: l10n.t('button.openInsightsTab'), arguments: [this.host.insights._topInsightId] }
				: 'aiEngineeringFluency.openInsightsTab';
			this.insightsStatusBarItem.show();
		} else {
			this.insightsStatusBarItem.hide();
		}
	}

	updateStatusBarAndTooltip(detailedStats: DetailedStats): void {
		const nothingToShow = hasNothingToShow(detailedStats, this.getStatusBarShowCostSetting(), budgetStatusFromStats(detailedStats)?.kind === 'cost');
		this.setStatusBarText(nothingToShow ? l10n.t('statusBar.noSessionData') : this.buildStatusBarText(detailedStats));
		if (this.host.statsLoading.active) { this.showStatusBarSpinner(); }
		this.statusBarItem.tooltip = this.buildTooltipMarkdown(detailedStats);
		this.updateStatusBarBackgroundColor(detailedStats);
		this.notifyDayAnomalyIfNeeded();
	}

	/**
	 * Shows the loading tooltip for `step`, unless this is a silent refresh or the Details panel is
	 * already showing its own loading screen (which owns the tooltip while it is up).
	 *
	 * With numbers already on show (the instant paint at startup, a manual refresh) they and their
	 * tooltip stay readable, with a spinner in front, until updateStatusBarAndTooltip() replaces them.
	 */
	showLoadingTooltipForStep(step: 'discovering' | 'parsing' | 'computing', silent: boolean): void {
		if (silent) { return; }
		if (!this.host.stats.detailed) {
			if (!this.host.detailsPanel._detailsPanelIsLoading) { this.statusBarItem.tooltip = this.buildLoadingTooltipMarkdown(step); }
		} else {
			this.showStatusBarSpinner();
		}
	}

	/** Puts a spinner in front of the current status bar text, once. */
	showStatusBarSpinner(): void {
		if (this._statusBarBaseText.startsWith('$(loading~spin)')) { return; }
		this.setStatusBarText(`$(loading~spin) ${this._statusBarBaseText}`);
	}

	private buildLoadingTooltipMarkdown(step: 'discovering' | 'parsing' | 'computing', percentage?: number): vscode.MarkdownString {
		const svg = generateLoadingSvg(step, this.host._loadingEditors, percentage, this.host.refresher._prevLoadingPercentage);
		this.host.refresher._prevLoadingPercentage = percentage ?? this.host.refresher._prevLoadingPercentage;
		const tooltip = new vscode.MarkdownString(`![Loading](data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)})`);
		tooltip.isTrusted = false;
		tooltip.supportThemeIcons = false;
		return tooltip;
	}

	buildTooltipMarkdown(detailedStats: DetailedStats): vscode.MarkdownString {
		const tooltip = new vscode.MarkdownString();
		// No command links here, and inline data: images do not need trust. Keep it off: the text
		// includes session titles, account names and provider names.
		tooltip.isTrusted = false;
		tooltip.supportThemeIcons = false;
		tooltip.appendMarkdown(`#### ${l10n.t('tooltip.title')}`);
		tooltip.appendMarkdown('\n---\n');
		tooltip.appendMarkdown(formatTooltipStatsTable(detailedStats, (costs) => this.sumBillingGroupCosts(costs)));
		tooltip.appendMarkdown('\n---\n');
		this.appendProviderCostSection(tooltip, detailedStats);
		// A lone account's row is redundant only when the gauge both renders (local cost groups and a budget)
		// and reflects that account's quota. A user-configured monthly budget overrides the quota, so the
		// gauge then shows the setting rather than the account.
		const gaugeShown = Object.keys(detailedStats.month.billingGroupCosts ?? {}).length > 0
			&& this.getEffectiveMonthlyBudget() > 0
			&& this.getMonthlyBudgetSetting() <= 0;
		const accountLines = formatAccountBudgetLines(this.host.github._accountBudgets, {
			usedLeft: (used, budget, pct) => l10n.t('accountBudgets.usedLeft', used, budget, pct),
			noQuota: l10n.t('accountBudgets.noQuota'),
			unavailable: l10n.t('accountBudgets.unavailable'),
			noSession: l10n.t('accountBudgets.noSession'),
			lookupFailed: (detail) => l10n.t('accountBudgets.lookupFailed', detail),
		}, gaugeShown);
		if (accountLines.length > 0) {
			tooltip.appendMarkdown(`\n---\n**${l10n.t('accountBudgets.title')}**\n\n${accountLines.join('\n')}\n`);
		}
		this.appendBudgetAndAnomalySection(tooltip, detailedStats);
		return tooltip;
	}

	/** Appends the monthly budget line and any active burn-rate anomalies (issue #2804). Local-only data. */
	private appendBudgetAndAnomalySection(tooltip: vscode.MarkdownString, detailedStats: DetailedStats): void {
		const budgetLine = budgetTooltipLine(budgetStatusFromStats(detailedStats), l10n.t);
		const recent = this.host.stats.usage?.recentSessions;
		const lines = [
			...(budgetLine ? [budgetLine] : []),
			...anomalyTooltipLines(
				this.host.stats.fullDaily ?? this.host.stats.daily,
				recent ? (recent.currentMonth?.length ? recent.currentMonth : (recent.last30 ?? [])) : undefined,
				getAnomaliesEnabled(),
				l10n.t,
				(n) => this.host.formatCompact(n)
			),
		];
		if (lines.length > 0) {
			tooltip.appendMarkdown(`\n---\n${lines.join('\n')}\n`);
		}
	}

	/** Sums per-provider costs into a total-across-all-providers figure. */
	private sumBillingGroupCosts(billingGroupCosts: Record<string, number> | undefined): number {
		return defaultSumBillingGroupCosts(billingGroupCosts);
	}

	/** Builds and appends the cost sections: a GitHub Copilot budget gauge on top (spend vs.
	 *  budget, health-colored), then a spend breakdown where every provider's bar is its share
	 *  of total monthly spend (so those bars sum to 100%). */
	private appendProviderCostSection(tooltip: vscode.MarkdownString, detailedStats: DetailedStats): void {
		const monthCosts = detailedStats.month.billingGroupCosts ?? {};
		if (Object.keys(monthCosts).length === 0) { return; }
		const { budget, source } = this.getEffectiveMonthlyBudgetWithSource();
		tooltip.appendMarkdown(formatProviderCostTable(
			monthCosts,
			this.sumBillingGroupCosts(monthCosts),
			budget > 0 ? this.buildCopilotBudgetGauge(trackedBillingGroupCosts(detailedStats.month)?.['GitHub Copilot'] ?? 0, budget, source) : null,
			(ratio) => `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildBarSvg(ratio, '#5B9BD5'))})`,
		));
	}

	/** Builds the "🎯 Copilot Budget" gauge row's parts (the rendered pieces that need live state,
	 *  so formatProviderCostTable() itself stays pure and testable). The API balance (when
	 *  available) reports usage across all channels — other
	 *  PCs/VDIs, WSL, web chat, cloud agent, review agent — not just this device's local
	 *  session logs. The gap between that total and our local copilotCost is usage we can't
	 *  attribute to a tracked session, so it gets its own hatched bar segment instead of
	 *  silently inflating (or understating) the "tracked" portion. */
	private buildCopilotBudgetGauge(copilotCost: number, budget: number, source: string): CopilotBudgetGauge {
		const apiBalance = this.host.usageAnalysisPanel._buildCopilotApiBalance();
		const apiUsedUsd = apiBalance ? aiuToUsd(apiBalance.usedAiCredits) : null;
		const { totalUsed, remaining, trackedRatio, gapRatio, gapUsd } = computeCopilotBudgetDisplay(copilotCost, budget, apiUsedUsd);
		const totalRatio = trackedRatio + gapRatio;
		const color = totalRatio >= 0.9 ? '#EF5350' : totalRatio >= 0.75 ? '#FFA726' : '#4CAF50';
		return {
			// The headline figure is total spend (tracked + untracked) against budget, so it
			// agrees with the bar's percentage. Remaining budget is deliberately not part of it:
			// in a hover popup this narrow, "$X / $Y · $Z left" wraps onto a second line, and
			// the figure is already implied by the "$X / $Y" pair. It is a sub-row instead —
			// see buildCopilotBudgetSubRowLabels().
			usedOfBudget: `$${totalUsed.toFixed(2)} / $${budget.toFixed(2)}`,
			barCell: `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildTwoSegmentBarSvg(trackedRatio, gapRatio, color))})`,
			subRowLabels: buildCopilotBudgetSubRowLabels(copilotCost, remaining, gapUsd),
			source,
		};
	}

	getStatusBarShowTokensSetting(): StatusBarDisplaySetting {
		return vscode.workspace.getConfiguration('aiEngineeringFluency.display.statusBar').get<StatusBarDisplaySetting>('showTokens', 'both');
	}

	getStatusBarShowCostSetting(): StatusBarDisplaySetting {
		return vscode.workspace.getConfiguration('aiEngineeringFluency.display.statusBar').get<StatusBarDisplaySetting>('showCost', 'none');
	}

	getMonthlyBudgetSetting(): number {
		return vscode.workspace.getConfiguration('aiEngineeringFluency.display.statusBar').get<number>('monthlyBudget', 0);
	}

	/** Returns the effective monthly budget: the explicitly configured value if set, otherwise falls back
	 *  to the monthly AI credits included with the user's Copilot plan, or the premium_interactions
	 *  quota entitlement from the API if available. */
	getEffectiveMonthlyBudget(): number {
		return this.getEffectiveMonthlyBudgetWithSource().budget;
	}

	/** Same as getEffectiveMonthlyBudget, but also reports where the value comes from,
	 *  so the UI can explain a budget the user never configured themselves. */
	private getEffectiveMonthlyBudgetWithSource(): { budget: number; source: string } {
		const configured = this.getMonthlyBudgetSetting();
		if (configured > 0) { return { budget: configured, source: 'monthlyBudget setting' }; }
		// Fall back to quota entitlement (premium_interactions) if available, then to plan credits
		if (this.host.github._copilotQuotaEntitlements.premium_interactions) {
			return { budget: this.host.github._copilotQuotaEntitlements.premium_interactions, source: 'Copilot plan quota' };
		}
		const planCredits = this.host.github._copilotPlanResolved?.monthlyAiCreditsUsd ?? 0;
		return { budget: planCredits, source: 'Copilot plan credits' };
	}

	/** Updates the status bar background color based on current-month GitHub Copilot spend vs. the configured budget.
	 *  Uses the Copilot-only cost from billingGroupCosts so the comparison is provider-specific.
	 *  Uses VS Code's built-in theme colors: warning (yellow) at ≥75%, error (red/orange) at ≥90%.
	 *  Clears the background when no budget is configured or spend is below 75%. */
	updateStatusBarBackgroundColor(stats: DetailedStats): void {
		// The budget.* settings (issue #2804) drive the color at their own configurable
		// thresholds; when they are unset, fall back to the legacy monthlyBudget behavior.
		if (hasBudgetConfigured()) {
			const status = budgetStatusFromStats(stats);
			if (!status) {
				this.statusBarItem.backgroundColor = undefined;
				return;
			}
			if (status.state === 'exceeded') {
				this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
			} else if (status.state === 'warning') {
				this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
			} else {
				this.statusBarItem.backgroundColor = undefined;
			}
			return;
		}
		const budget = this.getEffectiveMonthlyBudget();
		if (budget <= 0) {
			this.statusBarItem.backgroundColor = undefined;
			return;
		}
		const copilotCost = stats.month.billingGroupCosts?.['GitHub Copilot'] || stats.month.estimatedCostCopilot || stats.month.estimatedCost || 0;
		const ratio = copilotCost / budget;
		if (ratio >= 0.90) {
			this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
		} else if (ratio >= 0.75) {
			this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			this.statusBarItem.backgroundColor = undefined;
		}
	}

	private buildTokenParts(show: StatusBarDisplaySetting, stats: DetailedStats): string[] {
		return statusBarTokenValues(show, stats, (v) => this.host.formatCompact(v));
	}

	private buildCostParts(show: StatusBarDisplaySetting, stats: DetailedStats): string[] {
		return statusBarCostValues(show, stats);
	}

	buildStatusBarText(stats: DetailedStats): string {
		const showTokens = this.getStatusBarShowTokensSetting();
		const showCost = this.getStatusBarShowCostSetting();
		const parts: string[] = [];

		if (showTokens !== 'none') {
			parts.push(`$(symbol-numeric) ${this.buildTokenParts(showTokens, stats).join(' | ')}`);
		}
		if (showCost !== 'none') {
			parts.push(`$(credit-card) ${this.buildCostParts(showCost, stats).join(' | ')}`);
		}
		// Monthly budget (issue #2804): "spent / limit" for the active budget, when configured.
		const budget = budgetStatusFromStats(stats);
		if (budget) {
			const icon = budget.kind === 'cost' ? '$(credit-card)' : '$(symbol-numeric)';
			parts.push(`${icon} ${budgetProgressText(budget)}`);
		}
		// Burn-rate anomaly warning (issue #2804): local-only signal, shown as an icon.
		if (getAnomaliesEnabled() && this.getActiveAnomaly() !== null) {
			parts.push('$(warning)');
		}

        return parts.length > 0 ? parts.join('  ') : `$(symbol-numeric) ${l10n.t('statusBar.defaultText')}`;
	}

	/** The strongest active burn-rate anomaly (day or session) right now, or null. Local-only. */
	private getActiveAnomaly(): DayAnomaly | SessionAnomalyInfo | null {
		const daily = this.host.stats.fullDaily ?? this.host.stats.daily;
		const day = daily ? dayAnomalyFromDailyStats(daily) : null;
		if (day) { return day; }
		const recent = this.host.stats.usage?.recentSessions;
		const sessions = recent ? sessionAnomaliesFromRecentSessions(recent.currentMonth?.length ? recent.currentMonth : (recent.last30 ?? []), 1) : [];
		return sessions.length > 0 ? sessions[0] : null;
	}

	/** Shows a warning notification at most once per day when today's spend is anomalous. */
	private notifyDayAnomalyIfNeeded(): void {
		if (!getAnomaliesEnabled()) { return; }
		const daily = this.host.stats.fullDaily ?? this.host.stats.daily;
		if (!daily) { return; }
		const now = new Date();
		const day = dayAnomalyFromDailyStats(daily, now);
		if (!day) { return; }
		const todayKey = toUtcDayKey(now);
		if (this._lastNotifiedAnomalyDay === todayKey) { return; }
		this._lastNotifiedAnomalyDay = todayKey;
		// The in-memory day above only covers this window; the budget's per-kind day covers every
		// window and reload. A spend spike is urgent, so it does not wait for the shared daily budget.
		const message = l10n.t('budget.anomaly.dayNotification', this.host.formatCompact(day.value), String(day.ratio), String(day.windowDays), this.host.formatCompact(Math.round(day.baseline)));
		void this.host.notifyBudget.tryClaim('anomaly', { urgent: true, minDaysBetween: 1 })
			.then((allowed) => allowed ? showWithTurnOff('warning', message, 'alerts.anomaliesEnabled') : undefined);
	}
}
