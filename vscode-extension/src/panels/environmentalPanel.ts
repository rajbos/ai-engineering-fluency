/**
 * The Environmental Impact view.
 */
import * as vscode from 'vscode';
import { getEnvironmentalMethodologySourceUrl } from '../../../src/environmentalImpact';
import type { DetailedStats } from '../../../src/types';
import { getSkippedSessionFiles } from '../../../src/utils/safeFileRead';
import type { SessionFilePreload } from '../refreshPolicy';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import type { StatsLoadingState } from '../statsLoadingState';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { PanelHost } from './panelHost';
import type { DashboardPanel } from './dashboardPanel';

/** What {@link EnvironmentalPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface EnvironmentalPanelHost extends PanelHost {
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	readonly _cacheGeneration: number;
	/** The computed-stat caches, readable only while they are still current. */
	readonly currentDetailedStats: DetailedStats | undefined;
	readonly _updateTokenStatsStartedAt: number | undefined;
	readonly _refreshLoadingPanels: Set<vscode.WebviewPanel>;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	updateTokenStats(silent?: boolean, skipIfBusy?: boolean): Promise<DetailedStats | undefined>;
	/** Whether a cache clear landed after this refresh gathered its inputs. */
	isRefreshSuperseded(startedAtGeneration: number): boolean;
	getCompactNumbersSetting(): boolean;
	/** Failure state for a panel that was showing the loading screen when updateTokenStats() returned no data. */
	getRefreshFailedHtml(webview: vscode.Webview): string;
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** The shared loading screen — the one document that deliberately still declares `lang="en"`. */
	getLoadingHtml(webview: vscode.Webview, startedAtMs?: number): string;
}

export class EnvironmentalPanel {
	constructor(private readonly host: EnvironmentalPanelHost) {}

	updateEnvironmentalPanelIfOpen(detailedStats: DetailedStats, silent: boolean): void {
		if (!this.host.panels.environmental) { return; }
		if (silent) {
			void this.host.panels.environmental.webview.postMessage({
				command: 'updateStats',
				data: {
					today: detailedStats.today, month: detailedStats.month,
					lastMonth: detailedStats.lastMonth, last30Days: detailedStats.last30Days,
					lastUpdated: detailedStats.lastUpdated.toISOString(),
					backendConfigured: this.host.dashboardPanel.isBackendConfigured(), compactNumbers: this.host.getCompactNumbersSetting(),
					skippedSessionFileCount: getSkippedSessionFiles().length, statsLoading: this.host.statsLoading.active,
				},
			});
		} else {
			// See the matching comment in updateDetailsPanelIfOpen(): whichever refresh reaches
			// here first clears this panel's loading-tracking state, since a superseded run
			// deliberately leaves it registered for the replacement run to publish into.
			this.host._refreshLoadingPanels.delete(this.host.panels.environmental);
			try {
				this.host.panels.environmental.webview.html = this.getEnvironmentalHtml(this.host.panels.environmental.webview, detailedStats);
			} catch (err) {
				this.host.error('❌ Failed to render Environmental panel after refresh', err);
				// Same rationale as updateDetailsPanelIfOpen()'s catch: already out of
				// _refreshLoadingPanels above, so a render exception here needs its own fallback
				// or the panel is left frozen on the loading screen with no way to retry.
				this.host.panels.environmental.webview.html = this.host.getRefreshFailedHtml(this.host.panels.environmental.webview);
			}
		}
	}

	/** Environmental's counterpart to loadDetailsIntoPanel() — see that method's doc comment. */
	private async loadEnvironmentalIntoPanel(panel: vscode.WebviewPanel): Promise<void> {
		this.host._refreshLoadingPanels.add(panel);
		panel.webview.html = this.host.getLoadingHtml(panel.webview, this.host._updateTokenStatsStartedAt ?? Date.now());

		const startedAtGeneration = this.host._cacheGeneration;
		const stats = await this.host.updateTokenStats();

		if (this.host.panels.environmental !== panel) {
			// See loadDetailsIntoPanel()'s identical guard: defensive-only, since onDidDispose()
			// already unconditionally removes a disposed panel from the registry.
			this.host._refreshLoadingPanels.delete(panel);
			return;
		}
		if (!stats && this.host.isRefreshSuperseded(startedAtGeneration)) { return; }
		if (!this.host._refreshLoadingPanels.has(panel)) {
			// See loadDetailsIntoPanel()'s identical check for why: already given its terminal
			// state by publishRefreshResult()'s own non-silent render or, on a genuine failure, by
			// resolveStuckLoadingPanelsAsFailed() — taking ownership of the render again here would
			// overwrite already-current content for no benefit.
			return;
		}
		this.host._refreshLoadingPanels.delete(panel);
		if (!stats) {
			panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
			return;
		}
		try {
			panel.webview.html = this.getEnvironmentalHtml(panel.webview, stats);
		} catch (err) {
			// See loadDetailsIntoPanel()'s identical catch for why this fallback matters.
			this.host.error('❌ Failed to set Environmental panel HTML', err);
			panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
		}
	}

	public async showEnvironmental(): Promise<void> {
		this.host.log('🌿 Opening Environmental Impact view');
		this.host.navigation.recordViewVisit('environmental');

		if (this.host.panels.environmental) {
			this.host.panels.environmental.reveal();
			this.host.log('🌿 Environmental Impact view revealed (already exists)');
			return;
		}

		this.host.panels.environmental = vscode.window.createWebviewPanel(
			'copilotEnvironmental',
			'Environmental Impact',
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				]
			}
		);

		this.host.panels.environmental.webview.onDidReceiveMessage(async (message) => {
			if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
			if (await this.host.dispatchSharedCommand(message)) { return; }
			if (message.command === 'refresh') {
				await this.host.dispatch('refresh:environmental', async () => {
					const refreshed = await this.host.updateTokenStats();
					if (refreshed && this.host.panels.environmental) {
						this.host.panels.environmental.webview.html = this.getEnvironmentalHtml(this.host.panels.environmental.webview, refreshed);
					}
				});
			} else if (message.command === 'retryRefresh') {
				// From getRefreshFailedHtml()'s retry button — unlike plain 'refresh' above, this
				// shows the loading screen (with real progress) while it retries, instead of
				// leaving the failure page up with no feedback until it finishes.
				await this.host.dispatch('retryRefresh:environmental', () => this.loadEnvironmentalIntoPanel(panel));
			} else if (message.command === 'openMethodologySource') {
				const url = getEnvironmentalMethodologySourceUrl(message.source);
				if (url) { await vscode.env.openExternal(vscode.Uri.parse(url)); }
			}
		});

		this.host.panels.environmental.onDidDispose(() => {
			this.host.log('🌿 Environmental Impact view closed');
			// Same guard as showDetails()'s dispose handler: a stale callback for an
			// already-replaced panel (this.panels.environmental !== panel) must not clear the
			// replacement's own tracked reference.
			this.host._refreshLoadingPanels.delete(panel);
			if (this.host.panels.environmental === panel) { this.host.panels.environmental = undefined; }
		});

		const panel = this.host.panels.environmental;
		if (this.host.currentDetailedStats) {
			void (async () => {
				const stats = this.host.currentDetailedStats;
				if (this.host.panels.environmental !== panel || !stats) { return; }
				try {
					panel.webview.html = this.getEnvironmentalHtml(panel.webview, stats);
				} catch (err) {
					// See loadDetailsIntoPanel()'s identical catch: without this fallback the panel
					// would be left frozen on the loading screen forever, with no retry.
					this.host.error('❌ Failed to set Environmental panel HTML', err);
					panel.webview.html = this.host.getRefreshFailedHtml(panel.webview);
				}
			})();
		} else {
			void this.loadEnvironmentalIntoPanel(panel);
		}
	}

	getEnvironmentalHtml(webview: vscode.Webview, stats: DetailedStats): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'environmental.js')
		);

		const dataWithBackend = {
			...stats,
			backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
			compactNumbers: this.host.getCompactNumbersSetting(),
			statsLoading: this.host.statsLoading.active,
			...this.host.getWebviewLocaleFields(),
		};
		const initialData = JSON.stringify(dataWithBackend).replace(/</g, '\\u003c');

		return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>Environmental Impact</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_ENVIRONMENTAL__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'environmental')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
