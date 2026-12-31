/**
 * The Diagnostics view: session files, storage, worktrees, folder and model analysis, and settings.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getVSCodeUserPaths } from '../../../src/adapters/copilotChatAdapter';
import type { CopilotCliUsageComparison } from '../../../src/copilotCliUsageComparison';
import { computeCopilotCliUsageComparison } from '../../../src/copilotCliUsageComparisonBuilder';
import {
	buildCacheInfo,
	buildDiagnosticDataLoadedMessage,
	buildDiagnosticsViewData,
	buildSessionFolderData as buildSharedSessionFolderData,
	type SessionFolderEntry,
} from '../../../src/diagnosticsViewBuilder';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import type { MistralVibeDataAccess } from '../../../src/mistralvibe';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import { addModelUsage } from '../../../src/statsHelpers';
import { extractTtftSamplesFromDebugLog as _extractTtftSamplesFromDebugLog, hasKnownPrice, type TtftSample } from '../../../src/tokenEstimation';
import {
	buildTtftBuckets as _buildTtftBuckets,
	buildTtftModelSeries as _buildTtftModelSeries,
	type TtftGranularity,
} from '../../../src/ttftAnalysis';
import type { ModelId, ModelPricing, ModelUsage, SessionFileDetails } from '../../../src/types';
import { resolveDebugLogCandidatePaths as _resolveDebugLogCandidatePaths } from '../../../src/workspaceHelpers';
import { enrichClaudeCodeSessionHierarchy, enrichCopilotSessionHierarchy, enrichPiSessionHierarchy, enrichVibeSessionHierarchy } from '../analysis/sessionHierarchy';
import type { ClaudeCodeProjectsAccess } from '../../../src/claudeCodeProjects';
import type { BackendFacade } from '../backend/facade';
import type { CacheManager } from '../cacheManager';
import type { CopilotAppDataAccess } from '../copilotAppData';
import { redactDiagnosticReportForHost } from '../diagnosticReportRedaction';
import { countFilesByEditor as _countFilesByEditor, scanPricingCheckFiles as _scanPricingCheckFiles } from '../pricingCheckScan';
import { roundRobinSelect } from '../roundRobinSelect';
import type { DiagnosticReportBuilder } from '../services/diagnosticReportBuilder';
import type { GitHubAccountService } from '../services/githubAccountService';
import type { InsightsService } from '../services/insightsService';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import { StartupNotices } from '../services/startupNotices';
import type { SyncedUsageService } from '../services/syncedUsageService';
import type { StatusBarPresenter } from '../services/statusBarPresenter';
import type { WorktreeService } from '../services/worktreeService';
import { TtftScanResultCache } from '../ttftAnalysisCache';
import { type TtftScanRange, ttftScanRangeToMs } from '../ttftScanRange';
import { readUserLevelSetting } from '../userLevelSettings';
import { yieldToEventLoop } from '../utils/promises';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import { checkWebviewLocalPath, isWebviewDebugCounterUpdate, isWebviewDebugFlagUpdate } from '../webviewMessageGuards';
import type { DashboardPanel } from './dashboardPanel';
import type { LogViewerPanel } from './logViewerPanel';
import type { ViewNavigator } from '../services/viewNavigator';
import type { QuickSessionAnalysis } from '../analysis/sessionFileAnalyzer';
import type { CacheClearer } from '../services/cacheClearer';
import type { PanelHost } from './panelHost';
import { isPanelOpen } from './panelSlots';
import type { UsageAnalysisPanel } from './usageAnalysisPanel';
import { t as l10nT } from '../l10n';
import type { UsageStatsService } from '../services/usageStatsService';
import type { StatsRefresher } from '../services/statsRefresher';
import type { StatsStore } from '../services/statsStore';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/** What {@link DiagnosticsPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface DiagnosticsPanelHost extends PanelHost {
	readonly stats: Pick<StatsStore, 'detailed' | 'usage'>;
	readonly navigation: PanelHost['navigation'] & Pick<ViewNavigator, 'buildAboutGroupData'>;
	readonly mistralVibe: MistralVibeDataAccess;
	readonly cacheManager: CacheManager;
	readonly copilotAppData: CopilotAppDataAccess;
	/** Claude Code projects (Claude desktop sessions that started side sessions), for the hierarchy badges. */
	readonly claudeCodeProjects?: Pick<ClaudeCodeProjectsAccess, 'get'>;
	readonly sessionDiscovery: SessionDiscovery;
	readonly _cacheHits: number;
	readonly _cacheMisses: number;
	readonly modelPricing: { [key: string]: ModelPricing };
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, '_accountBudgets' | '_copilotQuotaEntitlements' | '_sessionRestorePromise' | 'authenticateWithGitHub' | 'getGitHubAuthStatus' | 'signOutFromGitHub'>;
	/** Finds, sizes and cleans up git worktrees for the Diagnostics view. */
	readonly worktrees: Pick<WorktreeService, 'discoverAndSendWorktreeRoots'>;
	/** Evaluates the usage insights and surfaces new ones. */
	readonly insights: Pick<InsightsService, 'resetInsightsState'>;
	/** The status bar items and their tooltip. */
	readonly statusBar: Pick<StatusBarPresenter, 'getMonthlyBudgetSetting' | 'getStatusBarShowCostSetting' | 'getStatusBarShowTokensSetting'>;
	/** The Session Log Viewer. */
	readonly logViewerPanel: Pick<LogViewerPanel, 'showFormattedJsonlFile' | 'showLogViewer'>;
	/** The Team Dashboard view. */
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** The Usage Analysis view. */
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'checkWebviewSessionFile'>;
	/** The plain-text diagnostic report. */
	readonly diagnosticReport: Pick<DiagnosticReportBuilder, 'generateDiagnosticReport'>;
	/** Usage of other environments, from the user's private repository; only a setup without its setting. */
	readonly syncedUsage: Pick<SyncedUsageService, 'tab' | 'load' | 'setUp' | 'setSwitch'>;
	readonly backend: BackendFacade | undefined;
	getRepositoryUrl(): string;
	/** Returns the first adapter that claims this session file, or null for Copilot Chat sessions. */
	findEcosystem(sessionFile: string): IEcosystemAdapter | null;
	/** Stat a session file, handling virtual paths for both OpenCode and Crush. */
	statSessionFile(sessionFile: string): Promise<import('fs').Stats>;
	readonly cacheClearer: Pick<CacheClearer, 'clearCache'>;
	readonly refresher: Pick<StatsRefresher, 'updateTokenStats'>;
	readonly usageStats: Pick<UsageStatsService, 'calculateUsageAnalysisStats'>;
	/** Interaction count + token estimate for content the caller already read; parsed off the host thread. */
	quickAnalyzeSessionContent(sessionFile: string, content: string, mtimeMs: number, size: number): Promise<QuickSessionAnalysis>;
	/** Get detailed session file information for diagnostics view. */
	getSessionFileDetails(sessionFile: string, existingStat?: fs.Stats): Promise<SessionFileDetails>;
	/** Detect which editor the session file belongs to based on its path. */
	detectEditorSource(filePath: string): string;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
}

export class DiagnosticsPanel {
	// Tracks whether the diagnostics panel has already received its session files
	diagnosticsHasLoadedFiles: boolean = false;
	// Cache of the last loaded detailed session files for diagnostics view
	diagnosticsCachedFiles: SessionFileDetails[] = [];
	// Per scan-range TTFT result cache. Granularity changes reuse the cached sample set instantly.
	readonly ttftScanCache = new TtftScanResultCache();
	// Incremented on each Pricing Check request; an in-flight scan stops once it is no longer the newest.
	private pricingCheckScanId = 0;
	// Cache of the last diagnostic report text for copy/issue operations
	private lastDiagnosticReport: string = '';

	constructor(private readonly host: DiagnosticsPanelHost) {}

	/** Reads and extracts TTFT samples from one session's debug log, trying each candidate path. Returns null when the session has no debug log or none of its llm_request events carry attrs.ttft. */
	private async readTtftSamplesForSessionFile(sessionFilePath: string): Promise<TtftSample[] | null> {
		const candidatePaths = _resolveDebugLogCandidatePaths(sessionFilePath);
		if (!candidatePaths) { return null; }
		for (const debugLogPath of candidatePaths) {
			try {
				const content = await fs.promises.readFile(debugLogPath, 'utf8');
				const samples = _extractTtftSamplesFromDebugLog(content);
				if (samples.length > 0) { return samples; }
			} catch { /* file doesn't exist or can't be read — try next variant */ }
		}
		return null;
	}

	/**
	 * Collects TTFT samples across many sessions' debug logs, bounding concurrency so a
	 * large session count doesn't open hundreds of file handles at once. Sessions with no
	 * debug log (non-VS-Code-Chat editors, or Chat sessions predating this file) resolve to
	 * null immediately with no I/O — see resolveDebugLogCandidatePaths in workspaceHelpers.ts.
	 *
	 * The scan result is cached per scan-range selector so granularity-only changes can reuse the
	 * same sample set instantly. When the range changes, the first miss for that range scans the
	 * full, unfiltered discovery list rather than `diagnosticsCachedFiles`, which only the
	 * Diagnostics panel fills and which is capped to the last 14 days / 500 files. That cap
	 * silently hid real `attrs.ttft` data that exists on disk but is older than 14 days; the
	 * tab's own picker widens the search instead. Debug-log-shaped
	 * candidates are found cheaply first (no I/O — a path check), then only those are stat'd for
	 * the requested range on a cache miss.
	 */
	private async collectTtftSamples(scanRange: TtftScanRange): Promise<{ samples: TtftSample[]; fileCount: number }> {
		return this.ttftScanCache.getOrLoad(scanRange, async () => {
			const scanRangeMs = ttftScanRangeToMs(scanRange);
			const candidates = (await this.host.sessionDiscovery.getCopilotSessionFiles()).filter(f => _resolveDebugLogCandidatePaths(f) !== undefined);
			const CONCURRENCY = 20;
			let inRange = candidates;
			if (scanRangeMs !== null) {
				const cutoff = Date.now() - scanRangeMs;
				const withStats: (string | null)[] = [];
				for (let i = 0; i < candidates.length; i += CONCURRENCY) {
					const batch = candidates.slice(i, i + CONCURRENCY);
					const results = await Promise.all(batch.map(async (file) => {
						try {
							const stat = await fs.promises.stat(file);
							return stat.mtimeMs >= cutoff ? file : null;
						} catch { return null; }
					}));
					withStats.push(...results);
				}
				inRange = withStats.filter((f): f is string => f !== null);
			}

			const all: TtftSample[] = [];
			for (let i = 0; i < inRange.length; i += CONCURRENCY) {
				const batch = inRange.slice(i, i + CONCURRENCY);
				const results = await Promise.all(batch.map(f => this.readTtftSamplesForSessionFile(f)));
				for (const r of results) { if (r) { all.push(...r); } }
			}
			return { samples: all, fileCount: inRange.length };
		});
	}

  public async showDiagnosticReport(): Promise<void> {
    this.host.log("🔍 Opening Diagnostic Report");
    this.host.navigation.recordViewVisit('diagnostics');
    if (this.host.panels.diagnostics) {
      this.host.panels.diagnostics.reveal();
      this.host.log("🔍 Diagnostic Report revealed (already exists)");
      this.loadDiagnosticDataInBackground(this.host.panels.diagnostics);
      return;
    }
    this.host.panels.diagnostics = vscode.window.createWebviewPanel(
      "copilotTokenDiagnostics", "Diagnostic Report",
      { viewColumn: vscode.ViewColumn.One, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview")] },
    );
    this.host.log("✅ Diagnostic Report panel created");
    this.host.panels.diagnostics.webview.onDidReceiveMessage(async (message) => { await this.handleDiagnosticMessage(message); });
    this.host.panels.diagnostics.webview.html = this.getDiagnosticReportHtml(this.host.panels.diagnostics.webview, "Loading...", [], [], [], null);
    this.host.panels.diagnostics.onDidDispose(() => {
      this.host.log("🔍 Diagnostic Report closed");
      this.host.panels.diagnostics = undefined;
    });
    this.loadDiagnosticDataInBackground(this.host.panels.diagnostics);
  }

  private async handleDiagnosticMessage(message: any): Promise<void> {
    if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
    if (await this.host.dispatchSharedCommand(message)) { return; }
    const simpleCommands: Record<string, () => Promise<void>> = {
      refresh: () => this.host.dispatch('refresh:diagnostics', () => this.refreshDiagnosticsPanel()),
      copyReport: () => this.host.dispatch('copyReport:diagnostics', () => this.diagHandleCopyReport()),
      openIssue: () => this.host.dispatch('openIssue:diagnostics', () => this.diagHandleOpenIssue()),
      clearCache: () => this.host.dispatch('clearCache:diagnostics', () => this.diagHandleClearCache()),
			resetInsightsState: () => this.host.dispatch('resetInsightsState:diagnostics', () => this.host.insights.resetInsightsState()),
      configureBackend: () => this.host.dispatch('configureBackend:diagnostics', () => this.diagHandleConfigureBackend()),
      configureTeamServer: () => this.host.dispatch('configureTeamServer:diagnostics', () => this.diagHandleConfigureTeamServer()),
      openDisplaySettings: () => this.host.dispatch('openDisplaySettings:diagnostics', () => vscode.commands.executeCommand("workbench.action.openSettings", "aiEngineeringFluency.display")),
      resetDebugCounters: () => this.host.dispatch('resetDebugCounters:diagnostics', () => this.diagHandleResetDebugCounters()),
      resetDiscoveredEditors: () => this.host.dispatch('resetDiscoveredEditors:diagnostics', () => this.diagHandleResetDiscoveredEditors()),
      authenticateGitHub: () => this.host.dispatch('authenticateGitHub:diagnostics', () => this.diagHandleGitHubAuth(true)),
      signOutGitHub: () => this.host.dispatch('signOutGitHub:diagnostics', () => this.diagHandleGitHubAuth(false)),
      pickFolder: () => this.host.dispatch('pickFolder:diagnostics', () => this.diagHandlePickFolder()),
      analyzeFolder: () => this.host.dispatch('analyzeFolder:diagnostics', () => this.diagHandleAnalyzeFolder(message)),
      analyzeModelUsage: () => this.diagHandleAnalyzeModelUsage(message),
      // Not behind dispatch(): its in-flight guard would drop the click that allows access while a load runs.
      loadSyncedUsage: () => this.host.syncedUsage.load(message.signIn === true),
      setUpSyncedUsage: () => this.host.dispatch('setUpSyncedUsage:diagnostics', () => this.host.syncedUsage.setUp()),
      setSyncedUsageUpload: () => this.host.dispatch('setSyncedUsageUpload:diagnostics', () => this.host.syncedUsage.setSwitch('upload', message.enabled === true)),
      setSyncedUsageTotals: () => this.host.dispatch('setSyncedUsageTotals:diagnostics', () => this.host.syncedUsage.setSwitch('includeInTotals', message.enabled === true)),
    };
    if (simpleCommands[message.command]) { await simpleCommands[message.command](); return; }
    await this.handleDiagnosticConditionalCommand(message);
  }

  /** The Environments tab shows its setup or the usage depending on its setting, and an open tab must not keep another repository's usage. */
  rerenderForSettingChange(): void {
    const panel = this.host.panels.diagnostics;
    if (!panel) { return; }
    panel.webview.html = this.getDiagnosticReportHtml(panel.webview, "Loading...", [], [], [], null);
    void this.loadDiagnosticDataInBackground(panel);
  }

  private async refreshDiagnosticsPanel(): Promise<void> {
    const panel = this.host.panels.diagnostics;
    if (!panel) { return; }
    this.host.log("🔄 Refreshing Diagnostic Report");
    await this.host.refresher.updateTokenStats();
    await this.loadDiagnosticDataInBackground(panel);
  }

  private async handleDiagnosticConditionalCommand(message: any): Promise<void> {
    switch (message.command) {
      case "reportNewEditorPath":
        if (message.path) { await this.host.dispatch('reportNewEditorPath:diagnostics', () => this.diagHandleReportNewEditorPath(message.path)); } break;
      case "openSessionFile":
        { const file = await this.host.usageAnalysisPanel.checkWebviewSessionFile(message.file, 'openSessionFile:diagnostics'); if (file) { await this.host.dispatch('openSessionFile:diagnostics', async () => { try { await this.host.logViewerPanel.showLogViewer(file); } catch { vscode.window.showErrorMessage(plainNotificationText("Could not open log viewer: " + file)); } }); } } break;
      case "openFormattedJsonlFile":
        { const file = await this.host.usageAnalysisPanel.checkWebviewSessionFile(message.file, 'openFormattedJsonlFile:diagnostics'); if (file) { await this.host.dispatch('openFormattedJsonlFile:diagnostics', () => this.diagHandleOpenFormattedJsonlFile(file)); } } break;
      case "revealPath":
        if (message.path) { await this.host.dispatch('revealPath:diagnostics', () => this.diagHandleRevealPath(message.path)); } break;
      default:
        await this.handleDiagnosticTypedCommand(message); break;
    }
  }

  private async handleDiagnosticTypedCommand(message: any): Promise<void> {
    switch (message.command) {
      case "updateDisplaySetting":
        if (typeof message.key === 'string' && message.value !== undefined) { await this.host.dispatch('updateDisplaySetting:diagnostics', () => this.diagHandleUpdateDisplaySetting(message.key, message.value)); } break;
      case "setDebugCounter":
        if (isWebviewDebugCounterUpdate(message.key, message.value)) { await this.host.dispatch('setDebugCounter:diagnostics', () => this.diagHandleSetDebugCounter(message.key, message.value)); } break;
      case "setDebugFlag":
        if (isWebviewDebugFlagUpdate(message.key, message.value)) { await this.host.dispatch('setDebugFlag:diagnostics', () => this.diagHandleSetDebugFlag(message.key, message.value)); } break;
    }
  }

  /** The report as it may be shared (see diagnosticReportRedaction.ts); the panel keeps the full text. */
  private shareableDiagnosticReport(): string {
    return redactDiagnosticReportForHost(this.lastDiagnosticReport, [vscode.env.machineId, vscode.env.sessionId, this.host.github.getGitHubAuthStatus().username]);
  }

  private async diagHandleCopyReport(): Promise<void> {
    await vscode.env.clipboard.writeText(this.shareableDiagnosticReport());
    vscode.window.showInformationMessage("Diagnostic report copied to clipboard");
  }

  private async diagHandleOpenIssue(): Promise<void> {
    await vscode.env.clipboard.writeText(this.shareableDiagnosticReport());
    vscode.window.showInformationMessage("Diagnostic report copied to clipboard. Please paste it into the GitHub issue.");
    const shortBody = encodeURIComponent("The diagnostic report has been copied to the clipboard. Please paste it below.");
    await vscode.env.openExternal(vscode.Uri.parse(`${this.host.getRepositoryUrl()}/issues/new?body=${shortBody}`));
  }

  private async diagHandleReportNewEditorPath(rawPath: string): Promise<void> {
    const home = os.homedir();
    const anonymizedPath = rawPath.startsWith(home) ? rawPath.replace(home, '~') : rawPath;
    const title = encodeURIComponent('New editor support: unknown session path found');
    const body = encodeURIComponent(['## Unknown editor session path found', '', 'The extension found a session file at a path it does not recognise:', '', '```', anonymizedPath, '```', '', '**Which editor or tool does this path belong to?**', '', 'Please describe the editor/tool and how you installed it so we can add support for it.'].join('\n'));
    await vscode.env.openExternal(vscode.Uri.parse(`${this.host.getRepositoryUrl()}/issues/new?title=${title}&body=${body}&labels=${encodeURIComponent('new-editor-support')}`));
  }

  private async diagHandleOpenFormattedJsonlFile(file: string): Promise<void> {
    try {
      await this.host.logViewerPanel.showFormattedJsonlFile(file);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(plainNotificationText("Could not open formatted file: " + file + " (" + errorMsg + ")"));
    }
  }

  async diagHandleRevealPath(pathToReveal: string): Promise<void> {
    try {
      const checked = checkWebviewLocalPath(pathToReveal, "revealPath", m => this.host.log(m));
      if (!checked) { return; }
      const normalized = path.normalize(checked);
      let isDirectory = false;
      try {
        isDirectory = (await fs.promises.stat(normalized)).isDirectory();
      } catch (err) {
        // Only a genuinely missing path is "gone"; permission/IO errors fall through to the reveal attempt.
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          vscode.window.showWarningMessage(plainNotificationText(l10n.t('usage.worktreeCleanup.revealMissing', normalized)));
          return;
        }
      }
      // revealFileInOS works for folders and files alike (openExternal on a folder URI is silently ignored on
      // some hosts). The openExternal fallback is folders only: on a file it would launch it with its default app.
      try {
        await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(normalized));
      } catch {
        if (isDirectory) { await vscode.env.openExternal(vscode.Uri.file(normalized)); }
      }
    } catch {
      vscode.window.showErrorMessage(plainNotificationText("Could not reveal: " + pathToReveal));
    }
  }

  private async diagHandleClearCache(): Promise<void> {
    this.host.log("clearCache message received from diagnostics webview");
    await this.host.cacheClearer.clearCache();
    if (this.host.panels.diagnostics) {
      this.host.panels.diagnostics.webview.postMessage({ command: "cacheCleared" });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await this.showDiagnosticReport();
    }
  }

  private async diagHandleConfigureBackend(): Promise<void> {
    try {
      await vscode.commands.executeCommand("aiEngineeringFluency.configureBackend");
    } catch {
      void (async () => {
        const openSettings = l10n.t('button.openSettings');
        const choice = await vscode.window.showInformationMessage(l10n.t('backendConfigMessage'), openSettings);
        if (choice === openSettings) { void vscode.commands.executeCommand("workbench.action.openSettings", "aiEngineeringFluency.backend"); }
      })();
    }
  }

  private async diagHandleConfigureTeamServer(): Promise<void> {
    try {
      await vscode.commands.executeCommand("aiEngineeringFluency.configureTeamServer");
    } catch {
      void (async () => {
        const openSettings = l10n.t('button.openSettings');
        const choice = await vscode.window.showInformationMessage(l10n.t('teamServerConfigMessage'), openSettings);
        if (choice === openSettings) { void vscode.commands.executeCommand("workbench.action.openSettings", "aiEngineeringFluency.backend.sharingServer"); }
      })();
    }
  }

  private async diagHandleUpdateDisplaySetting(key: string, value: any): Promise<void> {
    const fullKeyMap: Record<string, string> = {
      'display.statusBar.showTokens': 'aiEngineeringFluency.display.statusBar.showTokens',
      'display.statusBar.showCost': 'aiEngineeringFluency.display.statusBar.showCost',
      'display.statusBar.monthlyBudget': 'aiEngineeringFluency.display.statusBar.monthlyBudget',
    };
    const fullKey = fullKeyMap[key];
    if (!fullKey) { return; }
    let sanitised: any = value;
    if (key === 'display.statusBar.monthlyBudget') {
      const n = typeof value === 'number' ? value : parseFloat(value);
      sanitised = isNaN(n) ? 0 : Math.min(99999, Math.max(0, Math.round(n * 100) / 100));
    }
    await vscode.workspace.getConfiguration().update(fullKey, sanitised, vscode.ConfigurationTarget.Global);
  }

  private async diagHandleResetDebugCounters(): Promise<void> {
    await this.host.context.globalState.update('extension.openCount', 0);
    await this.host.context.globalState.update('extension.unknownMcpOpenCount', 0);
    await this.host.context.globalState.update('news.fluencyScoreBanner.v1.dismissed', false);
    await this.host.context.globalState.update('news.unknownMcpTools.dismissedVersion', undefined);
    await this.host.context.globalState.update('news.efficiencyTab.v1.dismissed', false);
    vscode.window.showInformationMessage('Debug counters and dismissed flags have been reset.');
    await this.showDiagnosticReport();
  }

  private async diagHandleResetDiscoveredEditors(): Promise<void> {
    await this.host.context.globalState.update(StartupNotices.SEEN_EDITORS_STATE_KEY, undefined);
    await this.host.context.globalState.update(StartupNotices.NOTIFIED_EDITORS_STATE_KEY, undefined);
    vscode.window.showInformationMessage('Discovered editor tracking has been reset.');
    await this.showDiagnosticReport();
  }

  private async diagHandleSetDebugCounter(key: string, value: number): Promise<void> {
    await this.host.context.globalState.update(key, value);
    vscode.window.showInformationMessage(plainNotificationText(`Set ${key} = ${value}`));
    await this.showDiagnosticReport();
  }

  private async diagHandleSetDebugFlag(key: string, value: boolean): Promise<void> {
    await this.host.context.globalState.update(key, value);
    vscode.window.showInformationMessage(plainNotificationText(`Set ${key} = ${value}`));
    await this.showDiagnosticReport();
  }

  private async diagHandleGitHubAuth(signIn: boolean): Promise<void> {
    if (signIn) { await this.host.github.authenticateWithGitHub(); } else { await this.host.github.signOutFromGitHub(); }
    if (this.host.panels.diagnostics) {
      this.host.panels.diagnostics.webview.postMessage({ command: 'githubAuthUpdated', githubAuth: this.host.github.getGitHubAuthStatus() });
    }
  }

  private async diagHandlePickFolder(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: "Select Folder to Analyze" });
    if (uris && uris.length > 0 && this.host.panels.diagnostics && isPanelOpen(this.host.panels.diagnostics)) {
      this.host.panels.diagnostics.webview.postMessage({ command: "folderPicked", folderPath: uris[0].fsPath });
    }
  }

  private async diagHandleAnalyzeFolder(message: any): Promise<void> {
    const { folderPath, toolType } = message as { folderPath: string; toolType: string };
    const effectiveToolType = toolType ?? "auto";
    if (!folderPath) {
      if (this.host.panels.diagnostics && isPanelOpen(this.host.panels.diagnostics)) {
        this.host.panels.diagnostics.webview.postMessage({ command: "folderAnalysisResult", error: "No folder path provided.", files: [], totalScanned: 0, parseErrors: 0, truncated: false, folderPath: "", toolType: effectiveToolType });
      }
      return;
    }
    try {
      await fs.promises.access(folderPath);
    } catch {
      if (this.host.panels.diagnostics && isPanelOpen(this.host.panels.diagnostics)) {
        this.host.panels.diagnostics.webview.postMessage({ command: "folderAnalysisResult", error: `Folder not found or not accessible: ${folderPath}`, files: [], totalScanned: 0, parseErrors: 0, truncated: false, folderPath, toolType: effectiveToolType });
      }
      return;
    }
    if (this.host.panels.diagnostics) { await this.analyzeFolderPath(this.host.panels.diagnostics, folderPath, effectiveToolType); }
  }

  /** Merge one file's per-model usage entries into the running aggregate. */
  private static mergeModelUsageEntry(aggregated: ModelUsage, model: string, usage: ModelUsage[ModelId]): void {
    if (!aggregated[model]) { aggregated[model] = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0, sessions: 0 }; }
    addModelUsage(aggregated, { [model]: { ...usage, sessions: 0 } });
  }

  /** Aggregate per-model usage (and per-model session counts) across a set of session files with modelUsage data. */
  private aggregateModelUsage(matching: SessionFileDetails[]): { aggregated: ModelUsage; filesWithUsage: number; sessionCounts: Record<string, number> } {
    const aggregated: ModelUsage = {};
    const sessionCounts: Record<string, number> = {};
    let filesWithUsage = 0;
    for (const f of matching) {
      if (!f.modelUsage) { continue; }
      filesWithUsage++;
      for (const [model, usage] of Object.entries(f.modelUsage)) {
        DiagnosticsPanel.mergeModelUsageEntry(aggregated, model, usage);
        sessionCounts[model] = (sessionCounts[model] || 0) + 1;
      }
    }
    return { aggregated, filesWithUsage, sessionCounts };
  }

  /**
   * Aggregates per-model token usage (and estimated cost) across every session file in the
   * chosen range, optionally filtered to a single editor. Reuses the same
   * modelUsage data the dashboard uses, for self-diagnosing "why does my cost look wrong"
   * reports without a separate script. Every model is priced at provider rates here, while the
   * dashboard uses Copilot rates or exact charges for Copilot, so the totals can differ.
   *
   * Note on Copilot CLI: "0 files with model attribution" for this editor is often
   * expected, not a bug. Copilot CLI has two storage backends — events.jsonl (project/
   * worktree sessions, rich per-model data) and session-store.db (chat-only sessions
   * with no workspace). The DB schema has no model/token columns at all, so
   * CopilotCliAdapter.getModelUsage() legitimately returns {} for those files — see the
   * comment there for the verified schema. A mixed editor total can therefore show many
   * "matched, 0 attributed" files simply because a large fraction are DB-only sessions.
   *
   * Not behind dispatch(): its in-flight guard would drop a range change made during a slow scan,
   * and the view would never get the answer it is waiting for. The newest request wins instead.
   */
  private async diagHandleAnalyzeModelUsage(message: any): Promise<void> {
    const editor = typeof message?.editor === 'string' && message.editor ? message.editor : 'all';
    const timeRange = typeof message?.timeRange === 'string' && message.timeRange ? message.timeRange : 'all';
    const panel = this.host.panels.diagnostics;
    if (!panel || !isPanelOpen(panel)) { return; }

    if (!this.diagnosticsHasLoadedFiles) {
      panel.webview.postMessage({
        command: 'modelUsageResult', editor, timeRange, fileCount: 0, filesWithUsage: 0, rows: [], totalCost: 0, stillLoading: true,
      });
      return;
    }

    const scanId = ++this.pricingCheckScanId;
    const isCurrent = () => scanId === this.pricingCheckScanId && isPanelOpen(panel);
    const scan = await _scanPricingCheckFiles({
      listSessionFiles: () => this.host.sessionDiscovery.getCopilotSessionFiles(),
      statSessionFile: (file) => this.host.statSessionFile(file),
      getSessionFileDetails: (file, stat) => this.host.getSessionFileDetails(file, stat),
      isCancelled: () => !isCurrent(),
      onProgress: (processed, total) => panel.webview.postMessage({ command: 'modelUsageScanProgress', processed, total }),
    }, timeRange).catch((error) => {
      this.host.error('Error scanning session files for the Pricing Check:', error);
      if (isCurrent()) { panel.webview.postMessage({ command: 'modelUsageResult', editor, timeRange, scanFailed: true }); }
      return null;
    });
    if (!scan) { return; }

    const matching = editor === 'all' ? scan.files : scan.files.filter(f => (f.editorSource || 'Unknown') === editor);
    const { aggregated, filesWithUsage, sessionCounts } = this.aggregateModelUsage(matching);

    const rows = Object.entries(aggregated).map(([model, usage]) => ({
      model,
      sessionCount: sessionCounts[model] || 0,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedReadTokens: usage.cachedReadTokens || 0,
      cacheCreationTokens: usage.cacheCreationTokens || 0,
      cacheCreation1hTokens: usage.cacheCreation1hTokens || 0,
      estimatedCost: this.host.calculateEstimatedCost({ [model]: usage }),
      hasKnownPrice: hasKnownPrice(model, this.host.modelPricing),
    })).sort((a, b) => b.estimatedCost - a.estimatedCost);

    const totalCost = this.host.calculateEstimatedCost(aggregated);
    // Only Anthropic/Claude models expose a 1-hour cache-TTL pricing tier. If none of the
    // models in this result set have that pricing field, the column would always be a
    // wall of zeros for this provider — hide it instead of showing dead data.
    const supportsCache1h = Object.keys(aggregated).some(model => this.host.modelPricing[model]?.cacheCreation1hCostPerMillion !== undefined);

    panel.webview.postMessage({
      command: 'modelUsageResult',
      editor,
      timeRange,
      fileCount: matching.length,
      filesWithUsage,
      rows,
      totalCost,
      supportsCache1h,
      unreadableCount: scan.unreadableCount,
      editorCounts: _countFilesByEditor(scan.files),
    });
  }

  /**
   * Computes time-to-first-token averages (overall and per model) bucketed by day/week/month,
   * for the Efficiency > TTFT tab. Reads every session's debug log fresh on each request rather
   * than persisting samples in the session cache — TTFT is not something the dashboard's
   * cost/token numbers depend on, so it doesn't warrant a session-cache schema change. The scan
   * range comes from the tab's own picker (default 14 days, up to "all time"). See
   * collectTtftSamples() for the scan and docs/logFilesSchema/vscode-chat-debug-log-format.md
   * for what attrs.ttft is and isn't.
   *
   * Not behind dispatch(): its in-flight guard would drop a range change made during a slow scan,
   * and the view would never get the answer it is waiting for.
   */
  async handleAnalyzeTtft(message: any): Promise<void> {
    const granularity: TtftGranularity = message?.granularity === 'week' || message?.granularity === 'month' ? message.granularity : 'day';
    const scanRange: TtftScanRange = message?.scanRange === '30d' || message?.scanRange === '90d' || message?.scanRange === '180d' || message?.scanRange === '365d' || message?.scanRange === 'all'
      ? message.scanRange
      : '14d';
    const { samples, fileCount } = await this.collectTtftSamples(scanRange).catch((error) => {
      this.host.error('Error scanning debug logs for TTFT:', error);
      return { samples: [] as TtftSample[], fileCount: 0 };
    });
    const buckets = _buildTtftBuckets(samples, granularity);
    const series = _buildTtftModelSeries(buckets);

    // The view drops an answer for a selection it no longer shows, so a replaced document is safe.
    this.host.panels.efficiency?.webview.postMessage({
      command: 'ttftResult',
      granularity,
      scanRange,
      buckets: buckets.map(b => ({ key: b.key, label: b.label, avgSeconds: b.avgSeconds, count: b.count })),
      series,
      sampleCount: samples.length,
      fileCount,
    });
  }

  /**
   * For every Copilot CLI session the OpenTelemetry file export covers: what each exact source
   * (billing table, OTel export, the session's own file) counted and which one is reported.
   * Powers the diagnostics "Usage Sources" tab; see src/copilotCliUsageComparisonBuilder.ts.
   */
  private computeCopilotCliOtelComparison(sessionFiles: string[]): Promise<CopilotCliUsageComparison> {
    return computeCopilotCliUsageComparison(sessionFiles, { statMtime: async (file) => (await this.host.statSessionFile(file)).mtime });
  }

  /** Computes the Copilot CLI OTel comparison, swallowing errors — this is an optional diagnostics enrichment. */
  private async tryComputeCopilotCliOtelComparison(sessionFiles: string[]): Promise<CopilotCliUsageComparison | null> {
    try {
      return await this.computeCopilotCliOtelComparison(sessionFiles);
    } catch (error) {
      this.host.warn(`Failed to compute Copilot CLI OTel comparison: ${error}`);
      return null;
    }
  }

  /**
   * Computes Backend Storage + GitHub Auth status and posts it to the webview immediately.
   * These are cheap relative to the stats/usage-analysis/report pipeline, so sending them early
   * lets the Settings > Backend Storage tab populate right away instead of showing a "not
   * available" placeholder for the several seconds the rest of diagnostics load takes.
   * Returns backendStorageInfo/githubAuthStatus so the caller can reuse them in the final
   * diagnosticDataLoaded message.
   */
  private async sendBackendStorageInfoEarly(
    panel: vscode.WebviewPanel,
  ): Promise<{
    backendStorageInfo: any;
    githubAuthStatus: { authenticated: boolean; username?: string };
  }> {
    const backendStorageInfo = await this.getBackendStorageInfo();
    this.host.log(
      `Backend storage info retrieved: azure.enabled=${backendStorageInfo.azure?.enabled}, azure.configured=${backendStorageInfo.azure?.isConfigured}, teamServer.enabled=${backendStorageInfo.teamServer?.enabled}, teamServer.configured=${backendStorageInfo.teamServer?.isConfigured}`,
    );
    const githubAuthStatus = this.host.github.getGitHubAuthStatus();
    if (isPanelOpen(panel)) {
      panel.webview.postMessage({
        command: "backendStorageInfoLoaded",
        backendStorageInfo,
        githubAuth: githubAuthStatus,
      });
    }
    return { backendStorageInfo, githubAuthStatus };
  }

  /**
   * Load all diagnostic data in the background and update the webview progressively.
   */
  async loadDiagnosticDataInBackground(
    panel: vscode.WebviewPanel,
  ): Promise<void> {
    try {
      this.host.log("🔄 Loading diagnostic data in background...");

      if (this.host.github._sessionRestorePromise) {
        await this.host.github._sessionRestorePromise;
      }

      const { backendStorageInfo } = await this.sendBackendStorageInfoEarly(panel);

      if (!this.host.stats.detailed) {
        this.host.log(
          "⚡ No cached stats found - forcing initial stats calculation to populate cache...",
        );
        await this.host.refresher.updateTokenStats(true);
        this.host.log("✅ Cache populated, proceeding with diagnostics load");
      }

      if (!this.host.stats.usage) {
        this.host.log("⚡ No usage analysis stats cached - computing for tool analysis tab...");
        await this.host.usageStats.calculateUsageAnalysisStats(false);
        this.host.log("✅ Usage analysis stats computed");
      }

      const report = await this.host.diagnosticReport.generateDiagnosticReport();
      this.lastDiagnosticReport = report;

      const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
      const sessionFileData = await this.getSessionFilePreviewData(sessionFiles);
      const sessionFolders = this.buildSessionFolderData(sessionFiles);
      const candidatePaths = this.host.sessionDiscovery.getDiagnosticCandidatePaths();
      const otelComparison = await this.tryComputeCopilotCliOtelComparison(sessionFiles);

      if (!isPanelOpen(panel)) {
        this.host.log("Diagnostic panel closed during data load, aborting update");
        return;
      }

      this.host.log(
        `Sending backend info to webview: ${backendStorageInfo ? "present" : "missing"}`,
      );
      panel.webview.postMessage(buildDiagnosticDataLoadedMessage({
        report,
        sessionFiles: sessionFileData,
        sessionFolders,
        candidatePaths,
        backendStorageInfo,
        // Read now, not reused from before the stats scan: a sign-in or sign-out during that scan
        // has already been pushed (githubAuthUpdated), and a stale copy here would undo it.
        githubAuth: this.host.github.getGitHubAuthStatus(),
        accountBudgets: this.host.github._accountBudgets,
        quotaEntitlements: this.host.github._copilotQuotaEntitlements,
        otelComparison,
      }));

      this.host.log("✅ Diagnostic data loaded and sent to webview");

      this.loadSessionFilesInBackground(panel, sessionFiles);
    } catch (error) {
      this.host.error(`Failed to load diagnostic data: ${error}`);
      if (isPanelOpen(panel)) {
        panel.webview.postMessage({
          command: "diagnosticDataError",
          error: String(error),
        });
      }
    }
  }

  private async getSessionFilePreviewData(sessionFiles: string[]): Promise<{ file: string; size: number; modified: string }[]> {
    const sessionFileData: { file: string; size: number; modified: string }[] = [];
    for (const file of sessionFiles.slice(0, 20)) {
      try {
        const stat = await this.host.statSessionFile(file);
        sessionFileData.push({ file, size: stat.size, modified: stat.mtime.toISOString() });
      } catch {
        // Skip inaccessible files
      }
    }
    return sessionFileData;
  }

  private buildSessionFolderData(sessionFiles: string[]): SessionFolderEntry[] {
    return buildSharedSessionFolderData(sessionFiles, { findEcosystem: (f) => this.host.findEcosystem(f), homeDir: os.homedir() });
  }

  /**
   * Load session file details in the background and send to webview.
   */
  private async loadSessionFilesInBackground(panel: vscode.WebviewPanel, sessionFiles: string[]): Promise<void> {
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);
    const detailedSessionFiles: SessionFileDetails[] = [];
    const initialCacheHits = this.host._cacheHits;
    const initialCacheMisses = this.host._cacheMisses;
    const filesToProcess = await this.selectSessionFilesRoundRobin(sessionFiles, fourteenDaysAgo.getTime());
    const total = filesToProcess.length;
    let processed = 0;
    let lastProgressPost = Date.now();
    for (const file of filesToProcess) {
      if (!isPanelOpen(panel)) { this.host.log("Diagnostic panel closed, stopping background load"); return; }
      try {
        const details = await this.host.getSessionFileDetails(file);
        const lastActivity = details.lastInteraction ? new Date(details.lastInteraction) : new Date(details.modified);
        if (lastActivity >= fourteenDaysAgo) { detailedSessionFiles.push(details); }
      } catch { /* Skip inaccessible files */ }
      processed++;
      // Throttle progress updates to ~5/sec so large scans don't flood the webview with messages.
      const now = Date.now();
      if (now - lastProgressPost >= 200 || processed === total) {
        lastProgressPost = now;
        panel.webview.postMessage({ command: "sessionFilesLoadProgress", processed, total });
      }
      await yieldToEventLoop();
    }
    await enrichCopilotSessionHierarchy(this.host.copilotAppData, f => this.extractCopilotCliUuid(f), detailedSessionFiles);
    await enrichPiSessionHierarchy(detailedSessionFiles);
    await enrichVibeSessionHierarchy(this.host.mistralVibe, detailedSessionFiles);
    await enrichClaudeCodeSessionHierarchy(this.host.claudeCodeProjects, detailedSessionFiles);
    await this.sendBgLoadResults(panel, detailedSessionFiles, initialCacheHits, initialCacheMisses);
  }

  /**
   * Extract the Copilot CLI events.jsonl UUID from a session file path.
   * Handles both:
   *   - ~/.copilot/session-state/{uuid}/events.jsonl  → returns the uuid directory name
   *   - ~/.copilot/session-store.db#{uuid}           → returns the uuid after '#'
   * Returns null for all other session types.
   */
  extractCopilotCliUuid(sessionFile: string): string | null {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    // Virtual DB path: .../session-store.db#uuid
    if (sessionFile.includes('session-store.db#')) {
      const uuid = sessionFile.split('session-store.db#')[1] ?? '';
      return UUID_RE.test(uuid) ? uuid : null;
    }
    // events.jsonl path: .../session-state/{uuid}/events.jsonl
    if (sessionFile.includes('session-state')) {
      const uuid = path.basename(path.dirname(sessionFile));
      return UUID_RE.test(uuid) ? uuid : null;
    }
    return null;
  }

  /**
   * Groups stat'd session files by editor, sorted most-recent-first within each
   * group, filtered to those newer than `cutoffMs`. Helper for
   * selectSessionFilesRoundRobin() below.
   */
  private groupSessionFilesByEditor(
    withStats: ({ file: string; mtime: number } | null)[],
    cutoffMs: number
  ): Map<string, { file: string; mtime: number }[]> {
    const byEditor = new Map<string, { file: string; mtime: number }[]>();
    for (const entry of withStats) {
      if (!entry || entry.mtime < cutoffMs) { continue; }
      const editor = this.host.detectEditorSource(entry.file) || 'Unknown';
      if (!byEditor.has(editor)) { byEditor.set(editor, []); }
      byEditor.get(editor)!.push(entry);
    }
    for (const list of byEditor.values()) { list.sort((a, b) => b.mtime - a.mtime); }
    return byEditor;
  }

  /**
   * Selects up to 500 session files, within the last 14 days, round-robin across
   * editors (most-recent-first within each editor) instead of a flat global
   * mtime sort.
   *
   * Why: a flat "top 500 by mtime across all editors" sort lets a single
   * high-volume editor crowd out every other editor entirely once its file
   * count exceeds 500 — this starved the Diagnostics screen's session cache
   * (Session Files list + Model Usage dropdown) of any files from lower-volume
   * editors (e.g. Claude Code) whenever a heavier editor (e.g. Copilot CLI, with
   * thousands of sessions) dominated the global sort. Round-robining by editor
   * guarantees every discovered editor gets fair representation up to the cap.
   */
  private async selectSessionFilesRoundRobin(sessionFiles: string[], cutoffMs: number): Promise<string[]> {
    const withStats = await Promise.all(
      sessionFiles.map(async (file) => {
        try { const stat = await this.host.statSessionFile(file); return { file, mtime: stat.mtime.getTime() }; }
        catch { return null; }
      })
    );
    const byEditor = this.groupSessionFilesByEditor(withStats, cutoffMs);
    return roundRobinSelect(byEditor, 500);
  }

  private async sendBgLoadResults(panel: vscode.WebviewPanel, detailedSessionFiles: SessionFileDetails[], initialCacheHits: number, initialCacheMisses: number): Promise<void> {
    try {
      if (panel === this.host.panels.diagnostics) { this.diagnosticsCachedFiles = detailedSessionFiles; }
      const withRepo = detailedSessionFiles.filter((s) => s.repository).length;
      this.host.log(`📊 Sending ${detailedSessionFiles.length} sessions to diagnostics (${withRepo} with repository info)`);
      await panel.webview.postMessage({ command: "sessionFilesLoaded", detailedSessionFiles });
      const cacheHits = this.host._cacheHits - initialCacheHits;
      const cacheMisses = this.host._cacheMisses - initialCacheMisses;
      const totalAccesses = cacheHits + cacheMisses;
      const hitRate = totalAccesses > 0 ? ((cacheHits / totalAccesses) * 100).toFixed(1) : "0.0";
      this.host.log(`Loaded ${detailedSessionFiles.length} session files in background (Cache: ${cacheHits} hits, ${cacheMisses} misses, ${hitRate}% hit rate)`);
      if (panel === this.host.panels.diagnostics) { this.diagnosticsHasLoadedFiles = true; }
      await this.host.worktrees.discoverAndSendWorktreeRoots(detailedSessionFiles);
    } catch { this.host.log("Could not send session files to panel (may be closed)"); }
  }

  /**
   * Analyze a custom folder for session files belonging to any of the supported AI tools.
   * Scans recursively up to depth 5, max 500 files.
   * Does NOT touch the cache — reads each file once and counts its interactions and estimates its tokens
   * from that content (off the host thread: these are arbitrary user-selected files, any of which can be large).
   */
  private async analyzeFolderPath(panel: vscode.WebviewPanel, folderPath: string, toolType: string): Promise<void> {
    const { allowJson, allowJsonl } = this.resolveFolderScanOptions(toolType);
    const ctx = { results: [] as Array<{ file: string; size: number; modified: string; interactions: number; tokens: number; actualTokens: number }>, totalScanned: 0, parseErrors: 0, truncated: false };
    await this.scanFolderRecursive(folderPath, 0, allowJson, allowJsonl, ctx);
    if (isPanelOpen(panel)) {
      panel.webview.postMessage({ command: "folderAnalysisResult", files: ctx.results, totalScanned: ctx.totalScanned, parseErrors: ctx.parseErrors, truncated: ctx.truncated, folderPath, toolType });
    }
  }

  private resolveFolderScanOptions(toolType: string): { allowJson: boolean; allowJsonl: boolean } {
    const jsonOnly = ["claude-code", "gemini-cli"];
    const jsonlOnly = ["continue", "opencode", "mistral-vibe", "claude-desktop"];
    if (jsonOnly.includes(toolType)) { return { allowJson: false, allowJsonl: true }; }
    if (jsonlOnly.includes(toolType)) { return { allowJson: true, allowJsonl: false }; }
    return { allowJson: true, allowJsonl: true };
  }

  private async scanFolderRecursive(dir: string, depth: number, allowJson: boolean, allowJsonl: boolean, ctx: { results: Array<{ file: string; size: number; modified: string; interactions: number; tokens: number; actualTokens: number }>; totalScanned: number; parseErrors: number; truncated: boolean }): Promise<void> {
    const MAX_FILES = 500; const MAX_DEPTH = 5;
    if (ctx.totalScanned >= MAX_FILES) { ctx.truncated = true; return; }
    if (depth > MAX_DEPTH) { return; }
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (ctx.totalScanned >= MAX_FILES) { ctx.truncated = true; break; }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await this.scanFolderRecursive(full, depth + 1, allowJson, allowJsonl, ctx); }
      else if (entry.isFile()) {
        const isJson = entry.name.endsWith(".json"); const isJsonl = entry.name.endsWith(".jsonl");
        if ((isJson && allowJson) || (isJsonl && allowJsonl)) { await this.scanFolderFile(full, ctx); }
      }
    }
  }

  private async scanFolderFile(full: string, ctx: { results: Array<{ file: string; size: number; modified: string; interactions: number; tokens: number; actualTokens: number }>; totalScanned: number; parseErrors: number }): Promise<void> {
    ctx.totalScanned++;
    // Open once and stat/read the same file handle (not the path) so the file
    // can't change between the size/mtime check and the read (TOCTOU race).
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(full, "r");
    } catch {
      ctx.parseErrors++;
      return;
    }
    try {
      const stat = await handle.stat();
      let content: string;
      try {
        content = await handle.readFile("utf8");
      } catch {
        ctx.parseErrors++;
        ctx.results.push({ file: full, size: stat.size, modified: stat.mtime.toISOString(), interactions: 0, tokens: 0, actualTokens: 0 });
        return;
      }
      const { interactions, tokenResult } = await this.host.quickAnalyzeSessionContent(full, content, stat.mtimeMs, stat.size);
      ctx.results.push({ file: full, size: stat.size, modified: stat.mtime.toISOString(), interactions, tokens: tokenResult.tokens, actualTokens: tokenResult.actualTokens });
    } finally {
      await handle.close();
      await yieldToEventLoop();
    }
  }

  /**
   * Get backend storage information for diagnostics
   */
  private async getBackendStorageInfo(): Promise<any> {
    const config = vscode.workspace.getConfiguration("aiEngineeringFluency");
    const settings = this.host.backend?.getSettings();
    const azureSettings = this.extractAzureStorageSettings(settings, config);
    const teamSettings = this.extractTeamServerSettings(settings, azureSettings.sharingProfile);
    // Azure Storage and the Team Server sync independently of each other, so each tracks its
    // own "last successful sync" timestamp rather than sharing a single value.
    const azureLastSyncAt = this.host.context.globalState.get<number>("backend.azureLastSyncAt");
    const azureLastSyncTime = azureLastSyncAt ? new Date(azureLastSyncAt).toISOString() : null;
    // Deliberately not the legacy "backend.sharingServerLastSyncAt": older versions wrote
    // that key from both the rollup and the fluency-score upload, so a value left behind
    // by a score upload would be displayed here as a confirmed usage sync and would keep
    // a failing rollup upload hidden after upgrade. The rollup marker starts fresh.
    const teamLastSyncAt = this.host.context.globalState.get<number>("backend.sharingServerRollupLastSyncAt");
    const teamLastSyncTime = teamLastSyncAt ? new Date(teamLastSyncAt).toISOString() : null;
    // The rollup upload and the fluency-score upload run on different schedules and
    // fail independently, so each tracks its own timestamp. Sharing one let a
    // succeeding score upload hide a failing rollup upload behind a green indicator.
    const teamFluencyLastSyncAt = this.host.context.globalState.get<number>("backend.sharingServerFluencyLastSyncAt");
    const teamFluencyLastSyncTime = teamFluencyLastSyncAt ? new Date(teamFluencyLastSyncAt).toISOString() : null;
    const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
    const workspaceIds = this.extractWorkspaceIdsFromFiles(sessionFiles);
    return {
      azure: { ...azureSettings, isConfigured: settings ? this.host.backend!.isConfigured(settings) : false, lastSyncTime: azureSettings.enabled ? azureLastSyncTime : null, deviceCount: workspaceIds.size, sessionCount: sessionFiles.length, recordCount: null },
      teamServer: { ...teamSettings, isConfigured: teamSettings.enabled && !!teamSettings.endpointUrl, lastSyncTime: teamSettings.enabled ? teamLastSyncTime : null, fluencyLastSyncTime: teamSettings.enabled ? teamFluencyLastSyncTime : null, sessionCount: sessionFiles.length },
    };
  }

  private extractAzureStorageSettings(settings: any, config: any): any {
    const s = settings ?? {};
    const subscriptionId = s.subscriptionId ?? "";
    return {
      enabled: s.enabled ?? false, storageAccount: s.storageAccount ?? "",
      subscriptionId: subscriptionId ? subscriptionId.substring(0, 8) + "..." : "",
      resourceGroup: s.resourceGroup ?? "", aggTable: s.aggTable ?? "usageAggDaily",
      eventsTable: s.eventsTable ?? "usageEvents", authMode: s.authMode ?? "entraId",
      // The effective (inferred) profile, not get()'s 'off' default for an unset value: a Team
      // Server-only user with no explicit profile uploads as teamAnonymized.
      sharingProfile: (s.sharingProfile ?? readUserLevelSetting<string>(config, "backend.sharingProfile", "off")) as string,
    };
  }

  private extractTeamServerSettings(settings: any, sharingProfile: string): any {
    return { enabled: settings?.sharingServerEnabled ?? false, endpointUrl: settings?.sharingServerEndpointUrl ?? "", sharingProfile };
  }

  private extractWorkspaceIdsFromFiles(sessionFiles: string[]): Set<string> {
    const workspaceIds = new Set<string>();
    for (const file of sessionFiles) {
      const parts = file.split(/[\\\/]/);
      const idx = parts.findIndex((p) => p.toLowerCase() === "workspacestorage");
      if (idx >= 0 && idx < parts.length - 1) {
        const workspaceId = parts[idx + 1];
        if (workspaceId && workspaceId.length > 10) { workspaceIds.add(workspaceId); }
      }
    }
    return workspaceIds;
  }

  private getDiagnosticReportHtml(
    webview: vscode.Webview,
    report: string,
    sessionFiles: { file: string; size: number; modified: string }[],
    detailedSessionFiles: SessionFileDetails[],
    sessionFolders: SessionFolderEntry[] = [],
    backendStorageInfo: any = null,
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "diagnostics.js"),
    );
    const cacheSizeInMB = this.resolveCacheSizeInMB();
    const persistedCacheSummary = this.resolvePersistedCacheSummary();
    const storageFilePath = this.findGlobalStateStoragePath();

    const cacheInfo = buildCacheInfo(this.host.cacheManager.cache.size, cacheSizeInMB, persistedCacheSummary, storageFilePath);

    const inspector = require('inspector') as { url(): string | undefined };
    const isDebugMode = inspector.url() !== undefined;
    const globalStateCounters = {
      openCount: this.host.context.globalState.get<number>('extension.openCount') ?? 0,
      unknownMcpOpenCount: this.host.context.globalState.get<number>('extension.unknownMcpOpenCount') ?? 0,
      fluencyBannerDismissed: this.host.context.globalState.get<boolean>('news.fluencyScoreBanner.v1.dismissed') ?? false,
      unknownMcpDismissedVersion: this.host.context.globalState.get<string>('news.unknownMcpTools.dismissedVersion') ?? '',
      efficiencyTabBannerDismissed: this.host.context.globalState.get<boolean>('news.efficiencyTab.v1.dismissed') ?? false,
    };

    const initialData = JSON.stringify({
      ...buildDiagnosticsViewData({
        report, sessionFiles, detailedSessionFiles, sessionFolders, cacheInfo, backendStorageInfo,
        backendConfigured: this.host.dashboardPanel.isBackendConfigured(), isDebugMode, globalStateCounters,
        displaySettings: { showTokens: this.host.statusBar.getStatusBarShowTokensSetting(), showCost: this.host.statusBar.getStatusBarShowCostSetting(), monthlyBudget: this.host.statusBar.getMonthlyBudgetSetting() },
        quotaEntitlements: this.host.github._copilotQuotaEntitlements,
        accountBudgets: this.host.github._accountBudgets,
      }),
      // The GitHub Auth tab's first paint. Without it the tab said "Not Authenticated" until the
      // whole diagnostics load finished, even with a session already restored.
      githubAuth: this.host.github.getGitHubAuthStatus(),
      syncedUsageTab: this.host.syncedUsage.tab(),
      ...this.host.navigation.buildAboutGroupData(),
      ...this.host.getWebviewLocaleFields(),
    }).replace(/</g, "\\u003c");

    return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>Diagnostic Report</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_DIAGNOSTICS__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'diagnostics')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }

  private resolveCacheSizeInMB(): number {
    try {
      const cacheData = Object.fromEntries(this.host.cacheManager.cache);
      const jsonString = JSON.stringify(cacheData);
      return (jsonString.length * 2) / (1024 * 1024);
    } catch {
      return 0;
    }
  }

  private resolvePersistedCacheSummary(): string {
    try {
      const snapshotPath = this.host.cacheManager.getSharedSnapshotPath();
      const entries = this.host.cacheManager.cache.size;
      return `Disk snapshot: ${snapshotPath} (${entries} entr${entries === 1 ? 'y' : 'ies'} in-memory)`;
    } catch {
      return "Error reading cache snapshot path";
    }
  }

  private findGlobalStateStoragePath(): string | null {
    try {
      const extensionIds = ["RobBos.ai-engineering-fluency", "RobBos.copilot-token-tracker"];
      const userPaths = getVSCodeUserPaths();
      for (const userPath of userPaths) {
        for (const extId of extensionIds) {
          const result = this.tryFindGlobalStateFile(userPath, extId);
          if (result) { return result; }
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  private tryFindGlobalStateFile(userPath: string, extId: string): string | null {
    try {
      const candidate = path.join(userPath, "globalStorage", extId);
      if (fs.existsSync(candidate)) {
        const match = fs.readdirSync(candidate).find((f) => f.includes("state") || f.endsWith(".vscdb") || f.endsWith(".json"));
        if (match) { return path.join(candidate, match); }
      }
    } catch { /* ignore path access errors */ }
    return null;
  }
}
