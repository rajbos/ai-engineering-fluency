/**
 * The Details view: token usage per period, editor and model.
 */
import * as vscode from 'vscode';
import type { DetailedStats } from '../../../src/types';
import { getSkippedSessionFiles } from '../../../src/utils/safeFileRead';
import type { SessionFilePreload } from '../refreshPolicy';
import type { GitHubAccountService } from '../services/githubAccountService';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import type { StatusBarPresenter } from '../services/statusBarPresenter';
import type { StatsLoadingState } from '../statsLoadingState';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { PanelHost } from './panelHost';
import { t as l10nT } from '../l10n';
import type { DashboardPanel } from './dashboardPanel';
import type { StatsRefresher } from '../services/statsRefresher';
import type { StatsStore } from '../services/statsStore';

const l10n = { t: l10nT };

/** What {@link DetailsPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface DetailsPanelHost extends PanelHost {
	readonly stats: Pick<StatsStore, 'detailed' | 'generation'>;
	readonly refresher: Pick<StatsRefresher, '_updateTokenStatsStartedAt' | 'isRefreshSuperseded' | 'updateTokenStats'>;
	readonly _refreshLoadingPanels: Set<vscode.WebviewPanel>;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, '_copilotPlanResolved'>;
	/** The status bar items and their tooltip. */
	readonly statusBar: Pick<StatusBarPresenter, 'statusBarItem'>;
	getCompactNumbersSetting(): boolean;
	/** Failure state for a panel that was showing the loading screen when updateTokenStats() returned no data. */
	getRefreshFailedHtml(webview: vscode.Webview): string;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** The shared loading screen — the one document that deliberately still declares `lang="en"`. */
	getLoadingHtml(webview: vscode.Webview, startedAtMs?: number): string;
}

export class DetailsPanel {
	// Flag to track if details panel is currently showing the loading screen
	_detailsPanelIsLoading = false;

	constructor(private readonly host: DetailsPanelHost) {}

	/** Shows changed cost figures in an open panel; a panel on the loading screen gets them with its first stats. */
	refreshDetailsPanelCosts(detailedStats: DetailedStats): void {
		if (!this._detailsPanelIsLoading) { this.updateDetailsPanelIfOpen(detailedStats, true); }
	}

	updateDetailsPanelIfOpen(detailedStats: DetailedStats, silent: boolean): void {
		if (!this.host.panels.details) { return; }
		// A hidden panel drops messages and reloads its last HTML when shown again, so replace that instead.
		if (silent && this.host.panels.details.visible !== false) {
			void this.host.panels.details.webview.postMessage({
				command: 'updateStats',
				data: {
					statsLoading: this.host.statsLoading.active,
					today: detailedStats.today, month: detailedStats.month,
					lastMonth: detailedStats.lastMonth, last30Days: detailedStats.last30Days,
					lastUpdated: detailedStats.lastUpdated.toISOString(),
					backendConfigured: this.host.dashboardPanel.isBackendConfigured(), compactNumbers: this.host.getCompactNumbersSetting(),
					skippedSessionFileCount: getSkippedSessionFiles().length,
				},
			});
		} else {
			// Whichever refresh reaches here first owns clearing this panel's loading-tracking
			// state, not only the one showDetails() itself awaited: a run that gets superseded by
			// a cache clear deliberately leaves the panel registered as loading (see
			// isRefreshSuperseded() call sites in showDetails()) so it keeps receiving progress
			// from whatever run replaces it — that replacement's own publish, right here, is what
			// finally clears it. Without this, a superseded run leaves _detailsPanelIsLoading
			// stuck true (suppressing the normal status-bar tooltip) and the panel stuck in
			// _refreshLoadingPanels (a future loadingStep broadcast would hit its real content).
			this.host._refreshLoadingPanels.delete(this.host.panels.details);
			this._detailsPanelIsLoading = false;
			try {
				this.host.panels.details.webview.html = this.getDetailsHtml(this.host.panels.details.webview, detailedStats);
			} catch (err) {
				this.host.error('❌ Failed to render Details panel after refresh', err);
				// Already out of _refreshLoadingPanels above — without this fallback a render
				// exception here would leave the panel frozen on the loading screen with no
				// further messages and no way to retry (see loadDetailsIntoPanel()'s own catch).
				this.host.panels.details.webview.html = this.host.getRefreshFailedHtml(this.host.panels.details.webview);
			}
		}
	}

	/**
	 * Shows the loading screen on `panel`, awaits a fresh updateTokenStats(), and renders the
	 * result — success, "stay on loading" for a superseded run, or the failure/retry page.
	 * Shared by showDetails()'s initial load and the failure page's retry button, so retrying
	 * after a genuine failure gets the same loading feedback the first load did, instead of
	 * sitting on the stale error page with no visible progress until the fetch finishes.
	 */
	private async loadDetailsIntoPanel(panel: vscode.WebviewPanel): Promise<void> {
		this._detailsPanelIsLoading = true;
		this.host._refreshLoadingPanels.add(panel);
		this.host.statusBar.statusBarItem.tooltip = l10n.t('statusBar.loadingInPanel');
		panel.webview.html = this.host.getLoadingHtml(panel.webview, this.host.refresher._updateTokenStatsStartedAt ?? Date.now());

		const startedAtGeneration = this.host.stats.generation;
		const stats = await this.host.refresher.updateTokenStats();

		if (this.host.panels.details !== panel) {
			// panel was replaced (never disposed without going through onDidDispose, which already
			// unconditionally deletes it from the registry) — but drop it defensively too, so a
			// future refactor of that invariant can't leave a stale panel registered for broadcast.
			this.host._refreshLoadingPanels.delete(panel);
			return;
		}
		if (!stats && this.host.refresher.isRefreshSuperseded(startedAtGeneration)) { return; }
		this._detailsPanelIsLoading = false;
		if (!this.host._refreshLoadingPanels.has(panel)) {
			// Already given its terminal state by someone else: a successful, non-superseded
			// `stats` result means publishRefreshResult() already ran updateDetailsPanelIfOpen()'s
			// non-silent branch as part of this same updateTokenStats() call — it deletes the panel
			// from this registry right after rendering the real content. A genuine failure instead
			// means resolveStuckLoadingPanelsAsFailed() already installed the failure page and
			// cleared the whole registry. Either way, taking ownership of the render again here
			// would overwrite already-current content — including any sort/tab/expansion state the
			// user changed while evaluateAndSurfaceInsights() was awaiting an interactive toast —
			// for no benefit.
			return;
		}
		this.host._refreshLoadingPanels.delete(panel);
		if (!stats) {
			panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
			return;
		}
		try {
			panel.webview.html = this.getDetailsHtml(panel.webview, stats);
			this.host.log('✅ Details panel HTML set successfully');
		} catch (err) {
			this.host.error('❌ Failed to set Details panel HTML', err);
			// A real `stats` result means this run succeeded — only the render itself failed. The
			// panel is already out of _refreshLoadingPanels by this point, so without a fallback here
			// it would otherwise stay frozen on the loading screen (or blank, from showDetails()'s
			// cached-stats path) with no further messages and no way to retry.
			panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
		}
	}

	public async showDetails(): Promise<void> {
		this.host.log('📊 Opening Details panel');
		this.host.navigation.recordViewVisit('details');

		// If panel already exists, just reveal it
		if (this.host.panels.details) {
			this.host.panels.details.reveal();
			this.host.log('📊 Details panel revealed (already exists)');
			return;
		}

		this.host.panels.details = this.createDetailsPanel();
		// Captured once, right after creation: the loading-registry bookkeeping and the
		// post-await continuation below must track *this* panel specifically, not whatever
		// `this.panels.details` happens to hold by the time they run — a close-then-reopen while
		// `await this.updateTokenStats()` is still pending would otherwise let this call's
		// continuation delete/overwrite the *replacement* panel instead of a no-op on its own.
		const panel = this.host.panels.details;

		// Track when the panel becomes active or inactive
		this.host.panels.details.onDidChangeViewState((e) => { this.host.log(`📊 Details panel view state changed: active=${e.webviewPanel.active}, visible=${e.webviewPanel.visible}`); });

		// Handle messages from the webview
		this.host.panels.details.webview.onDidReceiveMessage(async (message) => {
			if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
			if (await this.host.dispatchSharedCommand(message)) { return; }
			switch (message.command) {
				case 'refresh':
					await this.host.dispatch('refresh:details', () => this.refreshDetailsPanel());
					break;
				case 'retryRefresh':
					// From getRefreshFailedHtml()'s retry button — unlike plain 'refresh' above,
					// this shows the loading screen (with real progress) while it retries, instead
					// of leaving the failure page up with no feedback until it finishes.
					await this.host.dispatch('retryRefresh:details', () => this.loadDetailsIntoPanel(panel));
					break;
				case 'saveSortSettings':
					await this.host.dispatch('saveSortSettings:details', () =>
						this.host.context.globalState.update('details.sortSettings', message.settings)
					);
					break;
			}
		});

		// Handle panel disposal
		this.host.panels.details.onDidDispose(() => { this.handleDetailsPanelDisposed(panel); });

		// Use cached stats if available, otherwise show loading screen while calculating
		const stats = this.host.stats.detailed;
		if (!stats) {
			this.host.log('No cached stats — showing loading screen while calculating...');
			await this.loadDetailsIntoPanel(panel);
			return;
		}

		// Set the HTML content
		try {
			panel.webview.html = this.getDetailsHtml(panel.webview, stats);
			this.host.log('✅ Details panel HTML set successfully');
		} catch (err) {
			// See loadDetailsIntoPanel()'s identical catch: without this fallback the panel would be
			// left blank forever (this branch never painted a loading screen first) with no retry.
			this.host.error('❌ Failed to set Details panel HTML', err);
			panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
		}
	}

	/** Creates the (still empty) Details webview panel. */
	private createDetailsPanel(): vscode.WebviewPanel {
		// Log environment context to help diagnose blank-panel issues
		this.host.log(`📊 Creating Details panel (uiKind=${vscode.env.uiKind === vscode.UIKind.Desktop ? 'Desktop' : 'Web'}, remote=${vscode.env.remoteName || 'none'})`);

		// Create a small webview panel
		const panel = vscode.window.createWebviewPanel(
			'copilotTokenDetails',
			l10n.t('aiEngineeringFluency'),
			{
				viewColumn: vscode.ViewColumn.One,
				preserveFocus: true
			},
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [vscode.Uri.joinPath(this.host.extensionUri, 'dist'), vscode.Uri.joinPath(this.host.extensionUri, 'media')]
			}
		);

		this.host.log('✅ Details panel created successfully');
		return panel;
	}

	/** Clears what was tracked for `panel` once it is closed. */
	private handleDetailsPanelDisposed(panel: vscode.WebviewPanel): void {
		this.host.log('📊 Details panel closed');
		// Always remove this specific panel from the registry, but only clear the tracked
		// fields when they still point at it — a stale dispose callback for a panel that has
		// already been replaced (this.panels.details !== panel) must not clear the replacement's
		// own state out from under its own, still-in-flight showDetails() call.
		this.host._refreshLoadingPanels.delete(panel);
		if (this.host.panels.details === panel) {
			this.host.panels.details = undefined;
			this._detailsPanelIsLoading = false;
		}
	}

	private async refreshDetailsPanel(): Promise<void> {
		if (!this.host.panels.details) {
			return;
		}

		this.host.log('🔄 Refreshing Details panel');
		// Update token stats and refresh the webview content
		const stats = await this.host.refresher.updateTokenStats();
		if (stats) {
			this.host.panels.details.webview.html = this.getDetailsHtml(this.host.panels.details.webview, stats);
			this.host.log('✅ Details panel refreshed');
		}
	}

  getDetailsHtml(
    webview: vscode.Webview,
    stats: DetailedStats,
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "details.js"),
    );

    const sortSettings = this.host.context.globalState.get('details.sortSettings', {
      editor: { key: 'last30Days', dir: 'desc' },
      model: { key: 'last30Days', dir: 'desc' },
      modelOtherExpanded: false,
      editorOtherExpanded: false,
      editorSectionCollapsed: false,
      excludedProviders: [],
    });
    const dataWithBackend = {
      ...stats,
      backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
      sortSettings,
      compactNumbers: this.host.getCompactNumbersSetting(),
      copilotPlan: this.host.github._copilotPlanResolved,
      skippedSessionFileCount: getSkippedSessionFiles().length,
      statsLoading: this.host.statsLoading.active,
      ...this.host.getWebviewLocaleFields(),
    };
    const initialData = JSON.stringify(dataWithBackend).replace(
      /</g,
      "\\u003c",
    );

    return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>${l10n.t('htmlTitle')}</title>
		</head>
		<body>
			<div id="root"><p style="padding:16px;margin:0;opacity:.7;">${l10n.t('htmlTitleLoading')}</p></div>
			<script nonce="${nonce}">window.__INITIAL_DETAILS__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'details')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }
}
