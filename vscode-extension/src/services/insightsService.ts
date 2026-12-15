/**
 * Evaluates the usage insights after a refresh, remembers which ones the user has seen or dismissed,
 * and surfaces a new one as a toast or through the status bar badge.
 */
import * as vscode from 'vscode';
import {
	countNewInsights as _countNewInsights,
	DEFAULT_INSIGHT_CADENCE_DAYS,
	evaluateUsageInsights as _evaluateUsageInsights,
	insightToastMessage as _insightToastMessage,
	insightTooltipTitle as _insightTooltipTitle,
	mergeInsightStates as _mergeInsightStates,
	pickToastInsight as _pickToastInsight,
	reopenFailingAutomationInsight as _reopenFailingAutomationInsight,
	SCHEDULED_AUTOMATION_FAILING_INSIGHT_ID,
} from '../../../src/insightsEngine';
import type { EvaluatedInsight, InsightStateBag, UsageAnalysisStats } from '../../../src/types';
import type { UsageAnalysisViewInputs } from '../../../src/usageAnalysisViewBuilder';
import { t as l10nT } from '../l10n';
import { type NotificationBudget, showWithTurnOff } from '../notificationBudget';
import { isPanelOpen, type PanelSlots } from '../panels/panelSlots';
import type { StatusBarPresenter } from './statusBarPresenter';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';

const l10n = { t: l10nT };

/** What {@link InsightsService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface InsightsServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly context: vscode.ExtensionContext;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	readonly currentUsageAnalysisStats: UsageAnalysisStats | undefined;
	error(message: string, error?: unknown): void;
	readonly statusBar: Pick<StatusBarPresenter, 'refreshStatusBarInsightBadge'>;
	/** Whether a publication belonging to `originGeneration` may still reach a panel. */
	mayPublishAt(originGeneration: number | undefined): boolean;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'showUsageAnalysisOnInsightsTab'>;
}

export class InsightsService {
	/** Insight engine: persisted state for all surfaced insights. */
	private _insightStateBag: InsightStateBag = {};
	/** ISO timestamp of the last time an insight toast was shown. */
	private _lastInsightNudgeAt: string | null = null;
	/** Count of insights currently in 'new' status (drives the status-bar badge). */
	_newInsightCount = 0;
	/** Cached top new insight title for tooltip display. */
	_topInsightTitle: string | null = null;
	/** Id of the insight behind `_topInsightTitle`, so clicking the badge scrolls to that card. */
	_topInsightId: string | null = null;

	constructor(private readonly host: InsightsServiceHost) {}

	public async resetInsightsState(): Promise<void> {
		try {
			this._insightStateBag = {};
			this._lastInsightNudgeAt = null;
			await this.host.context.globalState.update('insights.state', {});
			await this.host.context.globalState.update('insights.lastNudgeAt', undefined);
			this.host.statusBar.refreshStatusBarInsightBadge(0);

			const usageForInsights = this.host.currentUsageAnalysisStats;
			if (usageForInsights && this.host.panels.analysis && isPanelOpen(this.host.panels.analysis)) {
				const insights = this.buildCurrentInsights(usageForInsights);
				void this.host.panels.analysis.webview.postMessage({ command: 'updateInsights', insights });
			}

			vscode.window.showInformationMessage('Insights dismissal state has been reset.');
		} catch (error) {
			this.host.error('Error resetting insights state:', error);
			const errorMsg = error instanceof Error ? error.message : String(error);
			vscode.window.showErrorMessage(`Failed to reset insights state: ${errorMsg}`);
		}
	}

	loadInsightState(): void {
		this._insightStateBag = this.host.context.globalState.get<InsightStateBag>('insights.state', {});
		this._lastInsightNudgeAt = this.host.context.globalState.get<string>('insights.lastNudgeAt', '') || null;
	}

	/**
	 * Recomputes the badge so its count, tooltip and click target all describe the same, current
	 * list. `evaluated` lets a caller that already built that list pass it in rather than
	 * evaluating every insight twice.
	 *
	 * The count comes from the evaluated list rather than the persisted state bag: the bag keeps
	 * entries for insights that no longer apply (`mergeInsightStates` adds and refreshes, never
	 * removes), so a bag-derived count can claim insights the Insights tab does not show and name
	 * none of them. Counting the 'new' entries of the list is exactly what the tab's own badge
	 * does, so the two can no longer disagree. Only with no list at all — stats not loaded yet —
	 * is the bag the only thing left to go on.
	 */
	private refreshInsightBadgeFromState(now: string, evaluated?: EvaluatedInsight[]): void {
		const stats = this.host.currentUsageAnalysisStats;
		const list = evaluated ?? (stats ? this.buildCurrentInsights(stats) : undefined);
		if (!list) {
			this.host.statusBar.refreshStatusBarInsightBadge(_countNewInsights(this._insightStateBag, now));
			return;
		}
		const newInsights = list.filter(i => i.status === 'new');
		const topNew = newInsights[0];
		this.host.statusBar.refreshStatusBarInsightBadge(
			newInsights.length,
			topNew ? { title: _insightTooltipTitle(topNew), id: topNew.id } : undefined,
		);
	}

	async evaluateAndSurfaceInsights(originGeneration?: number): Promise<void> {
		const stats = this.host.currentUsageAnalysisStats;
		if (!stats) { return; }

		const insightsEnabled = vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('insights.enabled', true);
		if (!insightsEnabled) { return; }

		const cadenceDays = vscode.workspace.getConfiguration('aiEngineeringFluency').get<number>('insights.cadenceDays', DEFAULT_INSIGHT_CADENCE_DAYS);
		const now = new Date().toISOString();

		// A scheduled task that started failing since the last refresh re-opens its insight, even if dismissed.
		const failing = _reopenFailingAutomationInsight(stats.repeatedTasks?.scheduledTasks ?? [], this._insightStateBag, this.host.context.globalState.get<string[]>('insights.notifiedFailingAutomations', []));
		// The same evaluation the Usage Analysis payload runs, so a toast never sees fewer inputs than the panel.
		const evaluated = _evaluateUsageInsights(stats, this.insightEvaluationState());
		_mergeInsightStates(evaluated, this._insightStateBag, now);

		this.refreshInsightBadgeFromState(now, evaluated);

		await Promise.all([this.host.context.globalState.update('insights.state', this._insightStateBag), this.host.context.globalState.update('insights.notifiedFailingAutomations', failing.nextNotifiedKeys)]);
		if (!this.host.mayPublishAt(originGeneration)) { return; }

		// Push updated insights to the analysis panel if it is open
		if (this.host.panels.analysis) {
			void this.host.panels.analysis.webview.postMessage({
				command: 'updateInsights',
				insights: evaluated,
			});
		}

		// Surface a toast for the highest-weight 'new' allowToast insight (rate-limited)
		const toastsEnabled = vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('insights.toastsEnabled', true);
		if (!toastsEnabled) { return; }
		// Rate-limited by the cadence, except a scheduled automation that just started failing.
		const toastCandidate = _pickToastInsight(evaluated, cadenceDays, this._lastInsightNudgeAt, now, failing.reopened);
		if (!toastCandidate) { return; }
		// A newly failing automation is urgent; every other insight waits for a day with no other notification.
		if (!(await this.host.notifyBudget.tryClaim('insight', { urgent: toastCandidate.id === SCHEDULED_AUTOMATION_FAILING_INSIGHT_ID }))) { return; }

		this._lastInsightNudgeAt = now;
		await this.host.context.globalState.update('insights.lastNudgeAt', now);
		// Second check, for the same reason as the first: the toast is a publication too, and this
		// await is another window for a clear to land in.
		if (!this.host.mayPublishAt(originGeneration)) { return; }

		const view = l10n.t('button.openInsightsTab');
		const dismiss = l10n.t('button.dismiss');
		const choice = await showWithTurnOff('info',
			_insightToastMessage(toastCandidate),
			'insights.toastsEnabled',
			view,
			dismiss,
		);
		if (choice === view) {
			await this.host.usageAnalysisPanel.showUsageAnalysisOnInsightsTab(toastCandidate.id);
		} else if (choice === dismiss) {
			this._insightStateBag[toastCandidate.id] = {
				...(this._insightStateBag[toastCandidate.id] ?? { firstSurfacedAt: now }),
				status: 'dismissed',
				lastSurfacedAt: now,
			};
			await this.host.context.globalState.update('insights.state', this._insightStateBag);
			this.refreshInsightBadgeFromState(now);
		}
	}

	/** Builds the current evaluated insight list from cached state + latest stats. */
	private buildCurrentInsights(stats: UsageAnalysisStats): EvaluatedInsight[] {
		return _evaluateUsageInsights(stats, this.insightEvaluationState());
	}

	/** The extension's insight state for the shared evaluator: t(), the persisted bag and cadence. */
	insightEvaluationState(): UsageAnalysisViewInputs['insights'] {
		return {
			// insightsEngine.ts stays VS Code-free, so it cannot reach l10n's t()
			// itself — the host injects it (issue #2081).
			translate: l10nT,
			stateBag: this._insightStateBag,
			cadenceDays: vscode.workspace.getConfiguration('aiEngineeringFluency').get<number>('insights.cadenceDays', DEFAULT_INSIGHT_CADENCE_DAYS),
			lastNudgeAt: this._lastInsightNudgeAt,
		};
	}

	async handleInsightAction(message: any): Promise<void> {
		const id = typeof message.id === 'string' ? message.id : '';
		const action = typeof message.action === 'string' ? message.action : '';
		if (!id || !action) { return; }
		const now = new Date().toISOString();
		const existing = this._insightStateBag[id] ?? { status: 'new', firstSurfacedAt: now, lastSurfacedAt: now };
		switch (action) {
			case 'seen':
				if (existing.status === 'new') {
					this._insightStateBag[id] = { ...existing, status: 'seen', lastSurfacedAt: now };
				}
				break;
			case 'dismiss':
				this._insightStateBag[id] = { ...existing, status: 'dismissed', lastSurfacedAt: now };
				break;
			case 'snooze': {
				const snoozeUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
				this._insightStateBag[id] = { ...existing, status: 'snoozed', lastSurfacedAt: now, snoozeUntil };
				break;
			}
			case 'done':
				this._insightStateBag[id] = { ...existing, status: 'done', lastSurfacedAt: now };
				break;
		}
		await this.host.context.globalState.update('insights.state', this._insightStateBag);
		// Re-evaluate once and use it for both surfaces: the insight just acted on may no longer be
		// the top 'new' one, and a badge left naming it would send a click to the wrong card.
		const evaluated = this.host.currentUsageAnalysisStats ? this.buildCurrentInsights(this.host.currentUsageAnalysisStats) : undefined;
		this.refreshInsightBadgeFromState(now, evaluated);
		// Push refreshed state back to the webview
		if (this.host.panels.analysis && evaluated) {
			void this.host.panels.analysis.webview.postMessage({ command: 'updateInsights', insights: evaluated });
		}
	}
}
