/**
 * The Chart view, the preferences it remembers, and saving the chart as an image.
 */
import * as vscode from 'vscode';
import { buildChartData as _buildChartData } from '../../../src/chartDataBuilder';
import { withSyncedDays } from '../../../src/usageSyncTotals';
import { getBundledModelDisplayName } from '../../../src/modelDisplayNames';
import { calculateEstimatedCost as _calculateEstimatedCost } from '../../../src/tokenEstimation';
import type { ChartDataPayload, ChartTimeWindow, DailyTokenStats, ModelPricing } from '../../../src/types';
import { getRepoDisplayName as _getRepoDisplayName } from '../../../src/workspaceHelpers';
import type { SessionFilePreload } from '../refreshPolicy';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import type { StatusBarPresenter } from '../services/statusBarPresenter';
import type { StatsLoadingState } from '../statsLoadingState';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { ViewNavigator } from '../services/viewNavigator';
import type { PanelHost } from './panelHost';
import { t as l10nT } from '../l10n';
import type { DashboardPanel } from './dashboardPanel';
import type { PeriodStatsService } from '../services/periodStatsService';
import type { StatsRefresher } from '../services/statsRefresher';
import type { StatsStore } from '../services/statsStore';
import type { SyncedTotals } from '../services/syncedTotals';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/** What {@link ChartPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface ChartPanelHost extends PanelHost {
	readonly stats: Pick<StatsStore, 'daily' | 'fullDaily'>;
	readonly navigation: PanelHost['navigation'] & Pick<ViewNavigator, 'openView'>;
	readonly refresher: Pick<StatsRefresher, 'trackFullYearBackfill' | 'updateTokenStats'>;
	readonly modelPricing: { [key: string]: ModelPricing };
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** The status bar items and their tooltip. */
	readonly statusBar: Pick<StatusBarPresenter, 'getEffectiveMonthlyBudget'>;
	getCompactNumbersSetting(): boolean;
	readonly periodStats: Pick<PeriodStatsService, 'calculateDailyStats'>;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** Sessions of the user's other environments, from the private usage repository. */
	readonly syncedTotals: Pick<SyncedTotals, 'sessions'>;
}

export class ChartPanel {
	/** globalState key for the Chart view's collapsed "By Editor" section; survives closing and reopening the panel. */
	private static readonly CHART_EDITOR_LIST_COLLAPSED_KEY = 'chart.editorListCollapsed';
	/** Last period selected by the user in the chart view; restored on next open. */
	private lastChartPeriod: 'day' | 'week' | 'month' = 'day';
	/** Last view selected by the user in the chart view; restored on next open. */
	private lastChartView: 'total' | 'model' | 'editor' | 'repository' | 'cost' | 'task' | 'taskCategory' = 'total';
	private lastChartMetric: 'tokens' | 'output' | 'cost' | 'sessions' = 'tokens';
	private lastChartSplit: 'total' | 'model' | 'editor' | 'repository' | 'language' | 'provider' | 'task' | 'taskCategory' = 'total';
	private lastChartTimeWindow: ChartTimeWindow = 'last30';

	constructor(private readonly host: ChartPanelHost) {}

	updateChartPanelIfOpen(silent: boolean): void {
		if (!this.host.panels.chart || (!this.host.stats.fullDaily && !this.host.stats.daily)) { return; }
		const chartStats = this.host.stats.fullDaily ?? this.host.stats.daily!;
		if (silent) {
			void this.host.panels.chart.webview.postMessage({ command: 'updateChartData', data: { ...this.buildChartData(chartStats), compactNumbers: this.host.getCompactNumbersSetting(), monthlyBudget: this.host.statusBar.getEffectiveMonthlyBudget() } });
		} else {
			this.host.panels.chart.webview.html = this.getChartHtml(this.host.panels.chart.webview, chartStats);
		}
	}

	public async showChart(): Promise<void> {
		this.host.log('📈 Opening Chart view');
		this.host.navigation.recordViewVisit('chart');

		// If panel already exists, just reveal it
		if (this.host.panels.chart) {
			this.host.panels.chart.reveal();
			this.host.log('📈 Chart view revealed (already exists)');
			return;
		}

		// Open the panel IMMEDIATELY with whatever daily stats are already in memory.
		// Full-year data (needed for Week/Month views) is computed in the background below.
		// Having full-year stats is not enough: a build already running when clearCache()
		// fires finishes afterwards and repopulates it with pre-clear data, stamped with the
		// generation the clear just superseded. stats.fullDaily rejects that stamp so
		// this falls back to the 30-day cache (or triggers a fresh full-year calculation below)
		// instead of rendering stale data.
		const hasFullData = !!this.host.stats.fullDaily;
		const initialStats = this.host.stats.fullDaily ?? this.host.stats.daily ?? [];

		// Create webview panel now so the tab appears without waiting for I/O
		this.host.panels.chart = vscode.window.createWebviewPanel(
			'copilotTokenChart',
			'Token Usage Over Time',
			{
				viewColumn: vscode.ViewColumn.One,
				preserveFocus: true
			},
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview')]
			}
		);

		this.host.log('✅ Chart view created successfully');

		// Handle messages from the webview
		this.host.panels.chart.webview.onDidReceiveMessage(async (message) => {
			if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
			if (await this.host.dispatchSharedCommand(message)) { return; }
			if (message.command === 'refresh') { await this.host.dispatch('refresh:chart', () => this.refreshChartPanel()); }
			if (message.command === 'setPeriodPreference') { this.setChartPeriodPreference(message.period); }
			if (message.command === 'setTimeWindowPreference') { this.setChartTimeWindowPreference(message.timeWindow); }
			if (message.command === 'setViewPreference') { this.setChartViewPreference(message); }
			if (message.command === 'setEditorListCollapsed' && typeof message.collapsed === 'boolean') {
				await this.host.context.globalState.update(ChartPanel.CHART_EDITOR_LIST_COLLAPSED_KEY, message.collapsed);
			}
		});

		// Render immediately; Week/Month buttons are shown as loading if full-year data isn't ready
		this.host.panels.chart.webview.html = this.getChartHtml(this.host.panels.chart.webview, initialStats, hasFullData);

		// Handle panel disposal
		this.host.panels.chart.onDidDispose(() => {
			this.host.log('📈 Chart view closed');
			this.host.panels.chart = undefined;
		});

		// If we only have 30-day data, compute the full year in the background and push an update.
		// This must NOT be awaited here: showChart() is wrapped in dispatch()'s in-flight guard, which
		// only releases the 'showChart' key once this function returns. Awaiting the (potentially long)
		// full-year calculation would keep that key locked — if the user closes the panel and reopens it
		// before the calculation finishes, the reopen would be silently dropped as "already in flight".
		if (!hasFullData) {
			void (async () => {
				// Tracked (not just detached) so clearCache() can wait it out — see
				// _pendingFullYearBackfills' own doc comment.
				const fullStats = await this.host.refresher.trackFullYearBackfill(this.host.periodStats.calculateDailyStats());
				if (this.host.panels.chart) {
					void this.host.panels.chart.webview.postMessage({
						command: 'updateChartData',
						data: { ...this.buildChartData(fullStats), periodsReady: true, compactNumbers: this.host.getCompactNumbersSetting() }
					});
				}
			})();
		}
	}

	/**
	 * Opens the Chart by month over all time (Wrapped's "Open in Chart"). An open Chart restores its
	 * own saved toggles, so it is closed first and comes back on the new ones.
	 */
	public async showChartByMonth(): Promise<void> {
		this.lastChartPeriod = 'month';
		this.lastChartTimeWindow = 'allTime';
		this.host.panels.chart?.dispose();
		await this.host.navigation.openView('chart');
	}

	private setChartPeriodPreference(period: string): void {
		if (period === 'day' || period === 'week' || period === 'month') { this.lastChartPeriod = period; }
	}

	private setChartTimeWindowPreference(timeWindow: string): void {
		const valid: ChartTimeWindow[] = ['today', 'last7', 'last30', 'last90', 'currentMonth', 'allTime'];
		if (valid.includes(timeWindow as ChartTimeWindow)) { this.lastChartTimeWindow = timeWindow as ChartTimeWindow; }
	}

	private normalizeLegacyChartPreference<T extends string>(value: string | undefined, validValues: readonly T[]): T | undefined {
		if (typeof value !== 'string') { return undefined; }
		const normalized = value === 'taskCategory' ? 'task' : value;
		return (validValues as readonly string[]).includes(normalized) ? (normalized as T) : undefined;
	}

	private setChartViewPreference(message: any): void {
		const v = this.normalizeLegacyChartPreference(message.view, ['total', 'model', 'editor', 'repository', 'cost', 'task']);
		const validMetrics = new Set(['tokens', 'output', 'cost', 'sessions']);
		const split = this.normalizeLegacyChartPreference(message.split, ['total', 'model', 'editor', 'repository', 'language', 'provider', 'task']);
		if (v) { this.lastChartView = v as typeof this.lastChartView; }
		if (typeof message.metric === 'string' && validMetrics.has(message.metric)) { this.lastChartMetric = message.metric as typeof this.lastChartMetric; }
		if (split) { this.lastChartSplit = split as typeof this.lastChartSplit; }
	}

	private async refreshChartPanel(): Promise<void> {
		if (!this.host.panels.chart) {
			return;
		}

		this.host.log('🔄 Refreshing Chart view');
		// Refresh the full-year daily stats so week/month period views are up to date. Tracked (not
		// just awaited locally) so a concurrent clearCache() can wait it out too — see
		// _pendingFullYearBackfills' own doc comment.
		await this.host.refresher.trackFullYearBackfill(this.host.periodStats.calculateDailyStats());
		// Refresh all stats so the status bar and tooltip stay in sync
		await this.host.refresher.updateTokenStats();
		this.host.log('✅ Chart view refreshed');
	}

  /**
   * Download the fluency chart as an image
   */
  async downloadChartImage(): Promise<void> {
    await vscode.window.showInformationMessage(
      '💡 Click the "Download Chart Image" button to save the radar chart as a PNG file.',
      "Got it",
    );
    this.host.log("Showed chart download instructions");
  }

  async saveChartImageData(dataUrl: string, isToolboxCard = false): Promise<void> {
    const base64Match = dataUrl.match(/^data:image\/png;base64,(.+)$/);
    if (!base64Match) {
      void vscode.window.showErrorMessage(
        "Failed to process chart image data.",
      );
      return;
    }

    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(isToolboxCard ? "ai-coding-toolbox.png" : "copilot-fluency-score.png"),
      filters: { "PNG Image": ["png"] },
      title: isToolboxCard ? l10n.t('share.toolbox.saveImageTitle') : "Save Fluency Score Chart",
    });

    if (!uri) {
      return;
    }

    const buffer = Buffer.from(base64Match[1], "base64");
    await vscode.workspace.fs.writeFile(uri, buffer);
    void (async () => {
      const selection = await vscode.window.showInformationMessage(
        plainNotificationText(`Chart image saved to ${uri.fsPath}`),
        "Open Image",
      );
      if (selection === "Open Image") {
        void vscode.env.openExternal(uri);
      }
    })();
    this.host.log(`Chart image saved to ${uri.fsPath}`);
  }

  /** `fullDailyStats` has this machine's sessions only; the ones of other environments are added here. */
  buildChartData(fullDailyStats: DailyTokenStats[]): ChartDataPayload & { statsLoading: boolean } {
    return { statsLoading: this.host.statsLoading.active, ..._buildChartData(withSyncedDays(fullDailyStats, this.host.syncedTotals.sessions()), {
      getRepoDisplayName: _getRepoDisplayName,
      calculateEstimatedCost: (modelUsage, pricingSource) => _calculateEstimatedCost(modelUsage, this.host.modelPricing, pricingSource),
      backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
      compactNumbers: this.host.getCompactNumbersSetting(),
      getModelDisplayName: getBundledModelDisplayName,
    }) };
  }

  getChartHtml(
    webview: vscode.Webview,
    dailyStats: DailyTokenStats[],
    periodsReady = true,
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "chart.js"),
    );

    const chartData = { 
      ...this.buildChartData(dailyStats), 
      periodsReady, 
      initialPeriod: this.lastChartPeriod, 
      initialTimeWindow: this.lastChartTimeWindow, 
      initialView: this.normalizeLegacyChartPreference(this.lastChartView, ['total', 'model', 'editor', 'repository', 'cost', 'task']) ?? 'total', 
      initialMetric: this.lastChartMetric, 
      initialSplit: this.normalizeLegacyChartPreference(this.lastChartSplit, ['total', 'model', 'editor', 'repository', 'language', 'provider', 'task']) ?? 'total', 
      initialEditorListCollapsed: this.host.context.globalState.get<boolean>(ChartPanel.CHART_EDITOR_LIST_COLLAPSED_KEY, false),
      monthlyBudget: this.host.statusBar.getEffectiveMonthlyBudget(),
      ...this.host.getWebviewLocaleFields()
    };

    const initialData = JSON.stringify(chartData).replace(/</g, "\\u003c");

    return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>${l10n.t('htmlTitleChart')}</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_CHART__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'chart')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }
}
