/**
 * The Usage Analysis view: opening it on a tab, the messages it posts, and the payloads it renders.
 */
import * as vscode from 'vscode';
import { buildCorrectionImprovementPrompt as _buildCorrectionImprovementPrompt } from '../../../src/correctionDetection';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import type {
	ChartTimeWindow,
	DarkFactoryReport,
	DetailedStats,
	SessionFileCache,
	UsageAnalysisStats,
} from '../../../src/types';
import { buildUsageAnalysisViewData as _buildUsageAnalysisViewData } from '../../../src/usageAnalysisViewBuilder';
import { buildOptimizationBacklogPayload, handleBacklogMessage, type OptimizationBacklogHostDeps } from '../backend/optimizationBacklog';
import { handleWebviewSearchSessions, type SessionSearchCommandDeps } from '../backend/sessionSearchCommands';
import { DARK_FACTORY_CACHE_KEY, isReportStale, parseCacheEntry, readinessScopeKey, scanDarkFactoryReadiness, withSessionCounts } from '../darkFactoryService';
import { computeApiBalance } from '../githubAccountBudgets';
import { getConfiguredGitHubEnterpriseUri } from '../githubApiConfig';
import { insightCardElementId } from '../insightAnchors';
import { type ComputedStatsKey, isComputedStatsCurrent, type SessionFilePreload } from '../refreshPolicy';
import type { GitHubAccountService } from '../services/githubAccountService';
import type { GitHubActivityService } from '../services/githubActivityService';
import type { InsightsService } from '../services/insightsService';
import type { LocalViewRegressionRunner } from '../services/localViewRegressionRunner';
import type { RepoHygieneService } from '../services/repoHygieneService';
import type { ServerMemoriesService } from '../services/serverMemoriesService';
import { isDreamingCheckScope, type CopilotDreamingService } from '../services/copilotDreamingService';
import { WorktreeService } from '../services/worktreeService';
import { checkWebviewSessionFilePath, parseWebviewTurnNumber } from '../sessionFilePathGuard';
import type { StatsLoadingState } from '../statsLoadingState';
import { getToolFamilies } from '../toolFamilies';
import type { SessionsTabPreset, UsageAnalysisTab } from '../usageAnalysisTabs';
import { readUserLevelSetting } from '../userLevelSettings';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import { WebviewMessageReplay } from '../webviewMessageReplay';
import type { WorktreeBackgroundScanResult } from '../worktreeBackgroundScan';
import type { DashboardPanel } from './dashboardPanel';
import type { LogViewerPanel } from './logViewerPanel';
import type { ViewNavigator } from '../services/viewNavigator';
import type { PanelHost } from './panelHost';
import { t as l10nT } from '../l10n';
import type { DiagnosticsPanel } from './diagnosticsPanel';
import type { UsageStatsService } from '../services/usageStatsService';
import type { StatsRefresher } from '../services/statsRefresher';
import { CreditLedgerViewCache } from '../creditLedgerFile';

const l10n = { t: l10nT };

/** What {@link UsageAnalysisPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface UsageAnalysisPanelHost extends PanelHost {
	readonly navigation: PanelHost['navigation'] & Pick<ViewNavigator, 'runOpenerFocused'>;
	/** Host deps for the search webview commands, kept out of this file by the max-lines pin. */
	readonly searchCommandDeps: SessionSearchCommandDeps;
	readonly sessionDiscovery: SessionDiscovery;
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	_cacheGeneration: number;
	/** Per-cache generation stamps: for each computed-stat cache, the `_cacheGeneration` that was in effect when the computation now holding it *began*. */
	readonly _statsGeneration: Partial<Record<ComputedStatsKey, number>>;
	/** The computed-stat caches, readable only while they are still current. */
	readonly currentDetailedStats: DetailedStats | undefined;
	readonly currentUsageAnalysisStats: UsageAnalysisStats | undefined;
	lastUsageAnalysisStats: UsageAnalysisStats | undefined;
	readonly usageStats: Pick<UsageStatsService, '_lastCustomizationMatrix' | '_lastScheduledTasks' | '_memoryFilesAnalysisScannedAt' | 'calculateUsageAnalysisStats' | 'correctionMomentCount' | 'loadRecentSessions'>;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: Pick<LocalViewRegressionRunner, 'handleLocalViewRegressionMessage'>;
	/** Copilot's server-side memories of the workspace's repository. */
	readonly serverMemories: Pick<ServerMemoriesService, '_serverMemoriesAnalysis' | 'buildServerMemoriesView' | 'draftServerMemoryPromotion' | 'getServerMemoriesEnabledSetting' | 'openServerMemoryCitation'>;
	/** The Copilot Dreaming section: runs only when the user clicks one of its buttons. */
	readonly copilotDreaming: Pick<CopilotDreamingService, 'check' | 'loadLast'>;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, '_accountBudgets' | '_copilotQuotaEntitlements' | 'dismissGitHubConnectionWarning' | 'githubSession'>;
	/** Repository PR statistics and cloud agent sessions, with their on-disk snapshots. */
	readonly githubActivity: Pick<GitHubActivityService, '_buildWorkspacePaths' | '_lastRepoPrStats' | 'loadAgentSessions' | 'loadRepoPrStats' | 'refreshGitHubActivity'>;
	/** Finds, sizes and cleans up git worktrees for the Diagnostics view. */
	readonly worktrees: Pick<WorktreeService, 'buildInitialWorktreeRoots' | 'diagHandleCancelCleanupPushedWorktrees' | 'diagHandleCancelWorktreeScan' | 'diagHandleCleanupPushedWorktrees' | 'diagHandleDeleteWorktree' | 'diagHandleOpenWorktreeInEditor' | 'diagHandlePickWorktreeRoot' | 'diagHandleScanWorktrees' | 'postWorktreeBackgroundResults'>;
	/** Evaluates the usage insights and surfaces new ones. */
	readonly insights: Pick<InsightsService, 'handleInsightAction' | 'insightEvaluationState'>;
	/** Copilot-assisted repository hygiene analysis. */
	readonly repoHygiene: Pick<RepoHygieneService, 'handleAnalyseAllRepositories' | 'handleAnalyseRepository' | 'handleCheckCcrActivity'>;
	/** The Session Log Viewer. */
	readonly logViewerPanel: Pick<LogViewerPanel, 'showLogViewer'>;
	/** The Team Dashboard view. */
	readonly dashboardPanel: Pick<DashboardPanel, 'isBackendConfigured'>;
	/** Checks if the cache is valid for a file by comparing mtime and size. */
	getCachedSessionData(filePath: string): SessionFileCache | undefined;
	readonly refresher: Pick<StatsRefresher, 'mayPublishAt' | 'updateTokenStats'>;
	getUse24HourTimeSetting(): boolean;
	getHideAutomaticToolCallsSetting(): boolean;
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'diagHandleRevealPath'>;
}

export class UsageAnalysisPanel {
	/** Incremented per created analysis panel so logs can distinguish a stale panel from the live one. */
	private _analysisPanelSeq = 0;
	private analysisWebviewReady = false;
	readonly analysisMessageReplay = new WebviewMessageReplay(
		(message) => this.host.panels.analysis?.webview.postMessage(message) ?? false,
		2_000,
		(error) => this.host.warn(`Usage Analysis message delivery failed: ${error}`),
	);
	pendingAnalysisNavigation: { tab: UsageAnalysisTab; anchor?: string; sessionsPreset?: SessionsTabPreset } | undefined;
	/** The CLI's gap ledger for the Billing tab, read in the background; a change re-posts the stats. */
	private readonly creditLedger = new CreditLedgerViewCache(() => this.repostAnalysisStats());

	constructor(private readonly host: UsageAnalysisPanelHost) {}

	/** Sends the open panel the current stats again, so host-only fields that changed (the ledger) show without a recalculation. */
	private repostAnalysisStats(): void {
		const panel = this.host.panels.analysis;
		const stats = this.host.currentUsageAnalysisStats;
		if (panel && stats) { void panel.webview.postMessage({ command: 'updateStats', data: this._buildAnalysisUpdateData(stats) }); }
	}

	async updateAnalysisPanelIfOpen(silent: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<void> {
		if (!this.host.panels.analysis) { return; }
		const analysisStats = await this.host.usageStats.calculateUsageAnalysisStats(false, preloaded, originGeneration);
		if (!this.host.refresher.mayPublishAt(originGeneration)) { return; }
		if (silent) {
			// Reuse the same payload builder as the full-refresh paths (_buildAnalysisUpdateData)
			// so every field the webview renders (correctionReport, repeatedTasks, curationAnalysis, …)
			// stays populated on periodic silent refreshes instead of being dropped and blanking
			// tabs that were already showing data (see the Corrections tab going empty while the
			// insight card still reports accurate counts).
			void this.host.panels.analysis.webview.postMessage({
				command: 'updateStats',
				data: this._buildAnalysisUpdateData(analysisStats),
			});
		} else {
			this.analysisWebviewReady = false;
			this.analysisMessageReplay.markNotReady();
			this.host.panels.analysis.webview.html = this.getUsageAnalysisHtml(this.host.panels.analysis.webview, analysisStats);
		}
	}

	public async showUsageAnalysis(): Promise<void> {
		this.host.log('📊 Opening Usage Analysis dashboard');
		this.host.navigation.recordViewVisit('usage');
		if (this.host.panels.analysis) {
			this.host.log('📊 Revealing existing Usage Analysis panel');
			this.host.panels.analysis.reveal(vscode.ViewColumn.One, false);
			return;
		}
		this.host.panels.analysis = vscode.window.createWebviewPanel(
			'copilotUsageAnalysis', 'AI Usage Analysis',
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{ enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview')] }
		);
		this.analysisWebviewReady = false;
		this.analysisMessageReplay.markNotReady();
		this._analysisPanelSeq++;
		this.host.log(`✅ Usage Analysis dashboard created successfully (panel #${this._analysisPanelSeq})`);
		this.host.panels.analysis.webview.onDidReceiveMessage(async (message) => {
			if (this.host.viewRegression.handleLocalViewRegressionMessage(message)) { return; }
			if (await this.host.dispatchSharedCommand(message)) { return; }
			await this.handleAnalysisMessage(message);
		});
		// A truthy lastUsageAnalysisStats is not enough: a build already running when
		// clearCache() fires finishes afterwards and repopulates it with pre-clear data,
		// stamped with the generation the clear just superseded. currentUsageAnalysisStats
		// rejects that stamp so this falls back to loading fresh data instead of rendering it.
		const usageForOpen = this.host.currentUsageAnalysisStats;
		this.host.panels.analysis.webview.html = this.getUsageAnalysisHtml(this.host.panels.analysis.webview, usageForOpen ?? null);
		if (!usageForOpen) { void this.loadAnalysisStatsInBackground(this.host.panels.analysis); }
		this.host.panels.analysis.onDidDispose(() => {
			this.host.log('📊 Usage Analysis dashboard closed');
			this.host.panels.analysis = undefined;
			this.analysisWebviewReady = false;
			this.analysisMessageReplay.markNotReady();
			this.pendingAnalysisNavigation = undefined;
		});
	}

	private async flushPendingAnalysisNavigation(): Promise<void> {
		const panel = this.host.panels.analysis;
		const navigation = this.pendingAnalysisNavigation;
		if (!panel || !this.analysisWebviewReady || !navigation) { return; }
		const delivered = await panel.webview.postMessage({ command: 'switchTab', ...navigation });
		if (delivered && this.pendingAnalysisNavigation === navigation) {
			this.pendingAnalysisNavigation = undefined;
		}
	}

	public async showUsageAnalysisOnTab(tab: UsageAnalysisTab, anchor?: string, sessionsPreset?: SessionsTabPreset): Promise<void> {
		this.pendingAnalysisNavigation = { tab, ...(anchor ? { anchor } : {}), ...(sessionsPreset ? { sessionsPreset } : {}) };
		await this.host.navigation.runOpenerFocused('usage', () => this.showUsageAnalysis());
		await this.flushPendingAnalysisNavigation();
	}

	/**
	 * Opens the Recent Sessions tab filtered to the sessions that nearly filled
	 * their context window over the last 30 days — the actionable drill-down
	 * behind the "Some sessions nearly ran out of context window" insight, whose
	 * counters are computed over that same window.
	 */
	public async showContextPressureSessions(): Promise<void> {
		await this.showUsageAnalysisOnTab('sessions', undefined, { filter: 'nearContextLimit', lookback: 'last30' });
	}

	/**
	 * Opens the Usage Analysis panel and activates the Insights tab. When `insightId` is given —
	 * the toast's "View" action, or the status-bar badge naming its top insight — the webview also
	 * scrolls to and highlights that specific card, instead of dropping the user at the top of a
	 * tab full of look-alike cards and leaving them to find the one they were notified about.
	 */
	public async showUsageAnalysisOnInsightsTab(insightId?: string): Promise<void> {
		await this.showUsageAnalysisOnTab('insights', insightId ? insightCardElementId(insightId) : undefined);
	}

	/** Opens the Usage Analysis panel and activates the Tools & Integrations tab. */
	public async showUsageAnalysisOnToolsTab(anchor?: string): Promise<void> {
		await this.showUsageAnalysisOnTab('tools', anchor);
	}

	/** Opens the Usage Analysis panel and activates the Activity tab. */
	public async showUsageAnalysisOnActivityTab(anchor = 'section-interaction-modes'): Promise<void> {
		await this.showUsageAnalysisOnTab('activity', anchor);
	}

	public async showUsageAnalysisOnHealthTab(): Promise<void> {
		await this.showUsageAnalysisOnTab('health');
	}

	/**
	 * Opens the Usage Analysis panel and activates the Repository PRs tab. The webview's own
	 * tab handler owns the lazy PR-statistics fetch, so this only has to get the tab selected —
	 * whether the panel was closed, still rendering its loading state, or already on another tab.
	 */
	public async showUsageAnalysisOnReposTab(): Promise<void> {
		await this.showUsageAnalysisOnTab('repos');
	}

	public async showUsageAnalysisOnCorrectionsTab(): Promise<void> {
		await this.showUsageAnalysisOnTab('corrections');
	}

	/**
	 * Opens the Corrections tab and, for the repository with the most correction moments in the
	 * last cached report, sends Copilot Chat a prompt asking how to improve that workspace's setup
	 * (instructions files, custom instructions, etc.) grounded in real correction examples. Used by
	 * the "Ask Copilot to Fix This" insight action, which — unlike the per-repo buttons in the
	 * Corrections tab — has no single repo to target on its own.
	 */
	public async askCopilotAboutCorrections(): Promise<void> {
		await this.showUsageAnalysisOnCorrectionsTab();
		const repos = this.host.currentUsageAnalysisStats?.correctionReport?.repos ?? [];
		if (repos.length === 0) { return; }
		const topRepo = repos.reduce((best, repo) =>
			this.host.usageStats.correctionMomentCount(repo.counts) > this.host.usageStats.correctionMomentCount(best.counts) ? repo : best
		);
		const prompt = _buildCorrectionImprovementPrompt(topRepo);
		await vscode.commands.executeCommand('workbench.action.chat.open', { query: prompt, isNewChat: true });
	}

	/** Opens the Usage Analysis panel, pushes the latest background worktree scan findings, and activates the Worktrees tab. */
	public async showUsageAnalysisOnWorktreesTab(): Promise<void> {
		await this.showUsageAnalysisOnTab('worktrees');
		this.host.worktrees.postWorktreeBackgroundResults();
	}

	private async _handleSuppressUnknownTool(toolName: string): Promise<void> {
		this.host.panels.analysis?.webview.postMessage({ command: 'toolSuppressed', toolName });
		const config = vscode.workspace.getConfiguration('aiEngineeringFluency');
		const current = config.get<string[]>('suppressedUnknownTools', []);
		if (!current.includes(toolName)) {
			await config.update('suppressedUnknownTools', [...current, toolName], vscode.ConfigurationTarget.Global);
			this.host.log(`🔇 Suppressed unknown tool: ${toolName}`);
		}
	}

	private _logTraceCuration(message: any): void {
		const stage = typeof message.stage === 'string' ? message.stage : 'unknown';
		let details = '{}';
		if (message.details && typeof message.details === 'object') {
			try { details = JSON.stringify(message.details); } catch { details = '[circular or non-serializable]'; }
		}
		this.host.log(`🧭 [Tool Curation Trace] ${stage} ${details}`);
	}

	/** Every webview-supplied session-file path goes through this before the extension opens it; a refusal is logged only. */
	checkWebviewSessionFile(file: unknown, source: string): Promise<string | undefined> { return checkWebviewSessionFilePath(file, source, { isCachedSessionFile: (p) => this.host.getCachedSessionData(p) !== undefined, listSessionFiles: () => this.host.sessionDiscovery.getCopilotSessionFiles(), log: (m) => this.host.log(m) }); }

	private async _handleOpenSessionFile(message: any): Promise<void> {
		const file = await this.checkWebviewSessionFile(message.file, 'openSessionFile:analysis'); if (!file) { return; }
		const turnNumber = parseWebviewTurnNumber(message.turnNumber);
		await this.host.dispatch('openSessionFile:analysis', async () => {
			try { await this.host.logViewerPanel.showLogViewer(file, turnNumber); }
			catch { vscode.window.showErrorMessage('Could not open log viewer: ' + file); }
		});
	}

	private _getAnalysisMessageHandlers(): Record<string, (message: any) => Promise<void> | void> {
		return {
			refresh: () => this.host.dispatch('refresh:analysis', () => this.refreshAnalysisPanel()),
			openToolFamiliesSettings: () => this.host.dispatch('openToolFamiliesSettings:analysis', () => vscode.commands.executeCommand('workbench.action.openSettings', 'aiEngineeringFluency.toolFamilies')),
			analyseRepository: (message) => this.host.dispatch('analyseRepository', () => this.host.repoHygiene.handleAnalyseRepository(message.workspacePath)),
			analyseAllRepositories: () => this.host.dispatch('analyseAllRepositories', () => this.host.repoHygiene.handleAnalyseAllRepositories()),
			openCopilotChatWithPrompt: (message) => this.host.dispatch('openCopilotChatWithPrompt', () =>
				vscode.commands.executeCommand('workbench.action.chat.open', { query: message.prompt, isNewChat: true })
			),
			// Pre-fills the chat input without submitting, so the user reviews the prompt first.
			draftCopilotChatWithPrompt: (message) => this.host.dispatch('draftCopilotChatWithPrompt', () =>
				typeof message.prompt === 'string'
					? vscode.commands.executeCommand('workbench.action.chat.open', { query: message.prompt, isNewChat: true, isPartialQuery: true, mode: 'agent' })
					: undefined
			),
			draftServerMemoryPromotion: (message) => (typeof message.subject === 'string' && message.subject && typeof message.fingerprint === 'string'
				? this.host.dispatch('draftServerMemoryPromotion', () => this.host.serverMemories.draftServerMemoryPromotion(message.subject, message.fingerprint))
				: undefined),
			openServerMemoryCitation: (message) => (typeof message.path === 'string' && message.path
				? this.host.dispatch('openServerMemoryCitation', () => this.host.serverMemories.openServerMemoryCitation(message.path))
				: undefined),
			...this._copilotDreamingHandlers(),
			suppressUnknownTool: (message) => {
				const toolName = message.toolName as string;
				return toolName ? this._handleSuppressUnknownTool(toolName) : undefined;
			},
			loadRepoPrStats: () => this.host.dispatch('loadRepoPrStats', () => this.host.githubActivity.loadRepoPrStats()),
			loadReadiness: (message) => this.host.dispatch('loadReadiness:analysis', () => this.loadReadinessForUsage(message.requestId, message.force)),
			checkCcrActivity: (message) => {
				const owner = typeof message.owner === 'string' ? message.owner : '';
				const repo = typeof message.repo === 'string' ? message.repo : '';
				const prNumber = typeof message.prNumber === 'number' ? message.prNumber : Number(message.prNumber);
				if (!owner || !repo || !Number.isFinite(prNumber) || prNumber <= 0) { return undefined; }
				return this.host.dispatch(`checkCcrActivity:${owner}/${repo}#${prNumber}`, () => this.host.repoHygiene.handleCheckCcrActivity(owner, repo, prNumber));
			},
			loadAgentSessions: () => this.host.dispatch('loadAgentSessions', () => this.host.githubActivity.loadAgentSessions()),
			refreshGitHubActivity: () => this.host.dispatch('refreshGitHubActivity', () => this.host.githubActivity.refreshGitHubActivity()),
			dismissGitHubConnectionWarning: () => this.host.github.dismissGitHubConnectionWarning(),
			loadRecentSessions: (message) => this.host.dispatch(`loadRecentSessions:${message.period}`, () => this.host.usageStats.loadRecentSessions(message.period as ChartTimeWindow)),
			openSessionFile: (message) => this._handleOpenSessionFile(message),
			searchSessions: (message) => handleWebviewSearchSessions(this.host.searchCommandDeps, message, this.host.panels.analysis),
			usageWebviewReady: async (message) => {
				this.analysisWebviewReady = true;
				const reason = typeof message.reason === 'string' ? message.reason : 'unknown';
				const hasContainers = Boolean(message.hasGitHubActivityContainers);
				const replayed = await this.analysisMessageReplay.markReady();
				this.host.log(`📨 Usage Analysis webview ready (${reason}, containers=${hasContainers}); replayed: ${replayed.length ? replayed.join(', ') : 'nothing buffered'}`);
				await this.flushPendingAnalysisNavigation();
			},
			usageWebviewTrace: (message) => {
				this.host.log(`📨 Usage Analysis webview trace: ${message.stage} ${JSON.stringify(message.details ?? {})}`);
			},
			insightAction: (message) => this.host.dispatch(`insightAction:${message.id ?? ''}`, () => this.host.insights.handleInsightAction(message)),
			traceUsageCuration: (message) => this._logTraceCuration(message),
			saveSessionColumnSettings: (message) => this.host.dispatch('saveSessionColumnSettings', () =>
				this.host.context.globalState.update('usage.sessionColumnSettings', message.settings)
			),
			revealPath: (message) => message.path ? this.host.dispatch('revealPath:analysis', () => this.host.diagnosticsPanel.diagHandleRevealPath(message.path)) : undefined,
			pickWorktreeRoot: () => this.host.dispatch('pickWorktreeRoot:analysis', () => this.host.worktrees.diagHandlePickWorktreeRoot()),
			scanWorktrees: (message) => this.host.dispatch('scanWorktrees:analysis', () => this.host.worktrees.diagHandleScanWorktrees(message)),
			cancelWorktreeScan: () => this.host.dispatch('cancelWorktreeScan:analysis', () => this.host.worktrees.diagHandleCancelWorktreeScan()),
			deleteWorktree: (message) => this.host.dispatch('deleteWorktree:analysis', () => this.host.worktrees.diagHandleDeleteWorktree(message)),
			openWorktreeInEditor: (message) => this.host.dispatch('openWorktreeInEditor:analysis', () => this.host.worktrees.diagHandleOpenWorktreeInEditor(message)),
			cleanupPushedWorktrees: (message) => this.host.dispatch('cleanupPushedWorktrees:analysis', () => this.host.worktrees.diagHandleCleanupPushedWorktrees(message)),
			cancelCleanupPushedWorktrees: () => this.host.dispatch('cancelCleanupPushedWorktrees:analysis', () => this.host.worktrees.diagHandleCancelCleanupPushedWorktrees()),
			// The webview posts this when navigator.clipboard rejects (no permission,
			// no focus). Without a handler the copy button just silently stays on
			// "Copy" and the user has no idea the path never reached the clipboard.
			copyFailed: async (message) => {
				const failedPath = typeof message.path === 'string' ? message.path : '';
				this.host.log(`📋 Clipboard write failed from the Usage Analysis webview${failedPath ? ` for ${failedPath}` : ''}`);
				const choice = await vscode.window.showWarningMessage(
					l10n.t('usage.copyFailed'),
					...(failedPath ? [l10n.t('usage.copyFailed.retry')] : [])
				);
				if (choice) { await vscode.env.clipboard.writeText(failedPath); }
			},
		};
	}

	/** The Copilot Dreaming section's buttons: a check runs only on a click. */
	private _copilotDreamingHandlers(): Record<string, (message: { scope?: unknown }) => Promise<void> | void> {
		return {
			checkCopilotDreaming: ({ scope }) => (isDreamingCheckScope(scope)
				? this.host.dispatch(`checkCopilotDreaming:${scope}`, () => this.host.copilotDreaming.check(scope))
				: undefined),
			loadCopilotDreaming: () => this.host.dispatch('loadCopilotDreaming', () => this.host.copilotDreaming.loadLast()),
		};
	}

	/** Describes the analysis panel's identity/visibility so delivery logs can be told apart from "posted into the void". */
	_describeAnalysisPanel(): string {
		const panel = this.host.panels.analysis;
		if (!panel) { return 'panel=none'; }
		return `panel=#${this._analysisPanelSeq} visible=${panel.visible} active=${panel.active} htmlLen=${panel.webview.html.length}`;
	}

	private async handleAnalysisMessage(message: any): Promise<void> {
		// Optimization backlog section: preview (dry run) and apply. All planning and
		// writing stay in the shared module via backend/optimizationBacklog.ts; these two
		// commands are handled here rather than in the handler map to keep that method
		// under the max-lines-per-function ceiling.
		if (message?.command === 'backlogPreview' || message?.command === 'backlogApply') {
			await this.host.dispatch(`${String(message.command)}:analysis`, () => handleBacklogMessage(this.optimizationBacklogHostDeps(), message));
			return;
		}
		const handler = this._getAnalysisMessageHandlers()[message.command];
		if (!handler) {
			// Silently dropping unknown commands hides real wiring bugs (a webview posting a
			// command nobody registered looks exactly like a webview posting nothing at all).
			this.host.log(`📨 Usage Analysis: no handler for webview command '${String(message?.command ?? '(none)')}'`);
			return;
		}
		await handler(message);
	}

	_buildAnalysisUpdateData(analysisStats: UsageAnalysisStats): object {
		return {
			...this.buildUsageAnalysisViewData(analysisStats, analysisStats.locale ?? Intl.DateTimeFormat().resolvedOptions().locale),
			// A cold-opened panel gets `window.__INITIAL_USAGE__ = null` when there are no cached
			// stats yet (_buildUsageAnalysisInitialData returns 'null'), so the webview's
			// initial-payload localization step is skipped entirely. Without this the whole view —
			// tab groups, band headings, context-pressure rows — falls back to English on a
			// non-English VS Code until the panel is reopened with stats already cached.
			...this.host.getWebviewLocaleFields(),
			...this.usageAnalysisExtensionOnlyFields(),
			statsLoading: this.host.statsLoading.active,
		};
	}

	/** The shared Usage Analysis payload (src/usageAnalysisViewBuilder.ts) with this host's settings. */
	private buildUsageAnalysisViewData(stats: UsageAnalysisStats, locale: string): ReturnType<typeof _buildUsageAnalysisViewData> {
		return _buildUsageAnalysisViewData(stats, {
			locale,
			backendConfigured: this.host.dashboardPanel.isBackendConfigured(),
			readinessAvailable: true,
			currentWorkspacePaths: vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [],
			hideAutomaticToolCalls: this.host.getHideAutomaticToolCallsSetting(),
			use24HourTime: this.host.getUse24HourTimeSetting(),
			suppressedUnknownTools: vscode.workspace.getConfiguration('aiEngineeringFluency').get<string[]>('suppressedUnknownTools', []),
			toolFamilies: getToolFamilies(),
			insights: this.host.insights.insightEvaluationState(),
		});
	}

	/** Usage Analysis fields only the extension has: its API quota, budgets and server memories. */
	private usageAnalysisExtensionOnlyFields(): object {
		return {
			// The extension host can serve cross-session search; hosts without an index
			// (desktop/JetBrains/VS sidecars) omit this and the webview hides the search box.
			searchSupported: true,
			serverMemoriesAnalysis: this.host.serverMemories.buildServerMemoriesView(),
			optimizationBacklog: buildOptimizationBacklogPayload(this.optimizationBacklogHostDeps()),
			copilotApiBalance: this._buildCopilotApiBalance(),
			accountBudgets: this.host.github._accountBudgets,
			monthBillingGroupCosts: this.host.currentDetailedStats?.month.billingGroupCosts ?? null,
			monthCloudAgentCostUsd: this.host.currentDetailedStats?.month.cloudAgentCostUsd ?? null,
			creditLedger: this.creditLedger.current(),
		};
	}

	/**
	 * The host dependencies of the Optimization backlog section (backend/optimizationBacklog.ts).
	 * `promote-memory` items only enter the list when the server-memories switch is on — the
	 * same opt-in the CLI requires `--server` for — and prompt-derived content stays redacted
	 * in previews unless `optimizationBacklog.includePromptContent` is enabled.
	 */
	private optimizationBacklogHostDeps(): OptimizationBacklogHostDeps {
		return {
			getWorkspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
			getUsageStats: () => this.host.currentUsageAnalysisStats,
			getServerMemoriesAnalysis: () => (this.host.serverMemories.getServerMemoriesEnabledSetting() ? this.host.serverMemories._serverMemoriesAnalysis ?? undefined : undefined),
			includePromptContent: () => readUserLevelSetting<boolean>(vscode.workspace.getConfiguration('aiEngineeringFluency'), 'optimizationBacklog.includePromptContent', false),
			postMessage: (message) => { void this.host.panels.analysis?.webview.postMessage(message); },
			log: (message) => this.host.log(message),
			refreshAnalysis: () => { void this.refreshAnalysisPanel(); },
		};
	}

	/**
	 * Returns a snapshot of the Copilot API quota balance for the usage view.
	 * budgetUsd: monthly entitlement in USD (entitlement / 100).
	 * budgetAiCredits: monthly entitlement in AI Credits (budgetUsd * 100).
	 * remainingAiCredits: raw quota_remaining from the API (AI Credits).
	 * usedAiCredits: budgetAiCredits - remainingAiCredits.
	 * Returns null when no entitlement data is available.
	 */
	_buildCopilotApiBalance(): { budgetUsd: number; budgetAiCredits: number; remainingAiCredits: number; usedAiCredits: number; pctAvailable: number } | null {
		return computeApiBalance(this.host.github._copilotQuotaEntitlements.premium_interactions, this.host.github._copilotQuotaEntitlements.premium_interactions_remaining);
	}

	/** Usage stats from the cached sessions the instant paint used, while the first scan is still running. */
	async provisionalUsageStats(): Promise<UsageAnalysisStats | undefined> {
		const held = this.host.statsLoading.heldFor(this.host._cacheGeneration);
		if (!held || this.host.currentUsageAnalysisStats) { return this.host.currentUsageAnalysisStats; }
		const stats = await this.host.usageStats.calculateUsageAnalysisStats(true, held, this.host._cacheGeneration);
		// Good enough to show meanwhile, not to keep: a later view must not read it as the full result.
		void this.host.statsLoading.whenSettled().then(() => { delete this.host._statsGeneration.usage; });
		return stats;
	}

	/**
	 * Shows the Usage Analysis panel those stats, marked as still loading. Returns false when there
	 * are none to show, or the scan has published meanwhile: the caller then loads as before.
	 * When it returns true, the scan that is still running publishes its own stats to the panel.
	 */
	private async postProvisionalUsageStats(panel: vscode.WebviewPanel, originGeneration: number): Promise<boolean> {
		const provisional = await this.provisionalUsageStats();
		if (!provisional || !this.host.statsLoading.active || !this.host.refresher.mayPublishAt(originGeneration)) { return false; }
		if (this.host.panels.analysis === panel) { void panel.webview.postMessage({ command: 'updateStats', data: this._buildAnalysisUpdateData(provisional) }); }
		return true;
	}

	private async loadAnalysisStatsInBackground(panel: vscode.WebviewPanel): Promise<void> {
		// Captured before the walk and handed to it, so the generation this result is stamped with
		// and the one gated on below are the same number by construction rather than by timing.
		const startedAtGeneration = this.host._cacheGeneration;
		try {
			this.postUsageLoadingProgress('start');
			if (await this.postProvisionalUsageStats(panel, startedAtGeneration)) { return; }
			const analysisStats = await this.host.usageStats.calculateUsageAnalysisStats(true, undefined, startedAtGeneration);
			if (!this.host.panels.analysis || this.host.panels.analysis !== panel) { return; }
			// Same boundary as the helpers publishRefreshResult() gates: this posts straight to the
			// panel, so the stamp that makes currentUsageAnalysisStats reject the cached result does
			// nothing to stop the result itself reaching the view. A clear landing during the walk
			// would otherwise let this land *after* the clear's replacement refresh and overwrite it.
			// Nothing is stranded by dropping it: that refresh's updateAnalysisPanelIfOpen() posts
			// updateStats to this panel, which leaves the loading state on its own.
			if (!this.host.refresher.mayPublishAt(startedAtGeneration)) { return; }
			this.postUsageLoadingProgress('ready', {
				availableTools: analysisStats.curationAnalysis?.availableTools.length ?? 0,
				unusedTools: analysisStats.curationAnalysis?.unusedTools.length ?? 0,
			});
			void this.host.panels.analysis.webview.postMessage({ command: 'updateStats', data: this._buildAnalysisUpdateData(analysisStats) });
		} catch (err) {
			// Logged unconditionally — the failure is real and worth recording whatever its
			// generation. The two *panel-facing* messages are not: a superseded load failing is
			// no reason to replace the replacement refresh's loading state, or the valid content
			// it already rendered, with an error about a walk whose result was going to be
			// discarded anyway. Same gate as the success path, for the same reason.
			this.host.error(`Failed to load usage analysis stats: ${err}`);
			if (!this.host.refresher.mayPublishAt(startedAtGeneration)) { return; }
			this.postUsageLoadingProgress('error', { error: String(err) });
			if (this.host.panels.analysis && this.host.panels.analysis === panel) {
				void this.host.panels.analysis.webview.postMessage({ command: 'updateStatsError', error: String(err) });
			}
		}
	}

	/**
	 * Posts one loading-progress stage to the Usage Analysis panel.
	 *
	 * `originGeneration` gates the post the same way mayPublishAt() gates a result: a walk that a
	 * clear has superseded must not keep narrating its progress to the live panel. The terminal
	 * `ready`/`error` messages were gated first, but the curation stages come from
	 * computeCurationAnalysis() *inside* the walk — so a superseded walk could still regress the
	 * replacement refresh's loading UI back to its own stale stages and counts until it finished.
	 *
	 * `undefined` means the caller is not part of a generation-owned walk and always posts, the
	 * same convention mayPublishAt() uses.
	 */
	postUsageLoadingProgress(stage: string, details?: Record<string, unknown>, originGeneration?: number): void {
		if (!this.host.panels.analysis) { return; }
		if (!this.host.refresher.mayPublishAt(originGeneration)) { return; }
		void this.host.panels.analysis.webview.postMessage({
			command: 'usageLoadingProgress',
			stage,
			details: details ?? {},
		});
	}

	private async refreshAnalysisPanel(): Promise<void> {
		if (!this.host.panels.analysis) { return; }

		this.host.log('🔄 Refreshing Usage Analysis dashboard');
		// Tell the webview to switch to the loading UI immediately, then discard
		// the cached stats so loadAnalysisStatsInBackground performs a full recalculation.
		void this.host.panels.analysis.webview.postMessage({ command: 'usageRefreshing' });
		this.host.lastUsageAnalysisStats = undefined;
		// An explicit refresh should re-scan memory files too, even if the last scan is
		// still within its TTL: the user is asking for current data, so a stale cache here
		// would silently ignore files added/removed since the last scan.
		this.host.usageStats._memoryFilesAnalysisScannedAt = undefined;
		// An Efficiency build spanning this refresh was built on the stats just discarded, so
		// bump the generation to stop its result being recorded. Deliberately *not* clearing
		// `_lastEfficiencyViewData` as clearCache() does: this leaves the session cache
		// intact, so an Efficiency rebuild will succeed, and dropping the last good payload
		// would only guarantee the failure state on the way there.
		//
		// The generation is global, but this refresh is not: it invalidates usage-analysis
		// state and nothing else. The detailed, daily and full-year caches are carried across the
		// bump so they stay readable. Dropping the detailed one costs this panel's own Copilot
		// Billing Coverage section — _buildAnalysisUpdateData() and the initial payload read
		// monthBillingGroupCosts through currentDetailedStats — and a bare bump silently
		// truncated an open Chart besides. With
		// `currentFullDailyStats` reading stale, _runRefreshCore()'s backfill is still skipped
		// (it skips whenever a chart panel is open), `mergeIntoFullDailyStats()` early-returns,
		// and the chart then re-renders from the 30-day fallback — losing its week, month and
		// all-history ranges after nothing more than a Usage Analysis refresh.
		const detailedWasCurrent = isComputedStatsCurrent(this.host._statsGeneration.detailed, this.host._cacheGeneration);
		const dailyWasCurrent = isComputedStatsCurrent(this.host._statsGeneration.daily, this.host._cacheGeneration);
		const fullDailyWasCurrent = isComputedStatsCurrent(this.host._statsGeneration.fullDaily, this.host._cacheGeneration);
		this.host._cacheGeneration++;
		if (detailedWasCurrent) { this.host._statsGeneration.detailed = this.host._cacheGeneration; }
		if (dailyWasCurrent) { this.host._statsGeneration.daily = this.host._cacheGeneration; }
		if (fullDailyWasCurrent) { this.host._statsGeneration.fullDaily = this.host._cacheGeneration; }
		await this.loadAnalysisStatsInBackground(this.host.panels.analysis);
		// Refresh token stats so the status bar and tooltip stay in sync
		await this.host.refresher.updateTokenStats();
		this.host.log('✅ Usage Analysis dashboard refreshed');
	}

	/**
	 * Run the Dark Factory readiness scan over the repositories in this workspace.
	 *
	 * Filesystem-only plus the pull-request statistics the Usage Analysis view has
	 * already fetched, so opening AI Readiness issues no extra GitHub calls.
	 */
	private runDarkFactoryScan(workspacePaths: readonly string[]): DarkFactoryReport {
		return scanDarkFactoryReadiness({
			workspacePaths,
			prStats: this.host.githubActivity._lastRepoPrStats,
			enterpriseUri: getConfiguredGitHubEnterpriseUri(),
			scheduledTasks: this.host.usageStats._lastScheduledTasks,
		});
	}

	/** Opens the AI Readiness tab in the existing Usage Analysis panel. */
	public async showReadiness(): Promise<void> {
		await this.showUsageAnalysisOnTab('readiness');
	}

	/**
	 * Serve the readiness report, cache-first.
	 *
	 * A cached report is posted immediately so the tab is usable at once; a fresh scan
	 * then runs in the background only when that cache is over a day old, or when the
	 * user asked for one (`force`). With no cache the scan runs straight away.
	 */
	/** Open folders first, then the workspaces with the most sessions, so those survive the scan cap. */
	private darkFactoryCandidatePaths(): string[] {
		const openFolders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);
		const busiest = [...(this.host.usageStats._lastCustomizationMatrix?.workspaces ?? [])]
			.sort((a, b) => b.sessionCount - a.sessionCount)
			.map(row => row.workspacePath);
		return [...openFolders, ...busiest, ...this.host.githubActivity._buildWorkspacePaths()];
	}

	private loadReadinessForUsage(requestId: unknown, force: unknown): void {
		const panel = this.host.panels.analysis;
		if (!panel) { return; }
		if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || requestId < 1) {
			this.host.warn('AI Readiness: received an invalid scan request id');
			return;
		}
		const workspacePaths = this.darkFactoryCandidatePaths();
		const scopeKey = readinessScopeKey(workspacePaths);
		const cached = parseCacheEntry(this.host.context.globalState.get(DARK_FACTORY_CACHE_KEY), scopeKey, this.host.github.githubSession !== undefined);
		const needsScan = force === true || !cached || isReportStale(cached);
		if (cached && force !== true) {
			const report = withSessionCounts(cached, this.host.usageStats._lastCustomizationMatrix?.workspaces);
			void panel.webview.postMessage({ command: 'readinessLoaded', requestId, report, refreshing: needsScan });
		}
		if (!needsScan) { return; }
		// Deferred so the cached report above paints before the synchronous scan blocks the host.
		setTimeout(() => this.scanReadinessAndPost(panel, requestId, workspacePaths, scopeKey), 0);
	}

	private scanReadinessAndPost(panel: vscode.WebviewPanel, requestId: number, workspacePaths: readonly string[], scopeKey: string): void {
		try {
			const report = this.runDarkFactoryScan(workspacePaths);
			Promise.resolve(this.host.context.globalState.update(DARK_FACTORY_CACHE_KEY, { scopeKey, report }))
				.catch(err => this.host.warn(`Dark Factory readiness cache could not be saved: ${err}`));
			if (this.host.panels.analysis === panel) {
				const withCounts = withSessionCounts(report, this.host.usageStats._lastCustomizationMatrix?.workspaces);
				void panel.webview.postMessage({ command: 'readinessLoaded', requestId, report: withCounts, refreshing: false });
			}
		} catch (err) {
			this.host.warn(`Dark Factory readiness scan failed: ${err}`);
			if (this.host.panels.analysis === panel) {
				void panel.webview.postMessage({ command: 'readinessScanFailed', requestId });
			}
		}
	}

  /** Detect the user's locale for number formatting, logging each candidate source. */
  private _detectUsageAnalysisLocale(stats: UsageAnalysisStats | null): string {
    const localeFromEnv =
      process.env.LC_ALL || process.env.LC_NUMERIC || process.env.LANG;
    const vscodeLanguage = vscode.env.language; // e.g., 'en', 'nl', 'de'
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;

    this.host.log(`[Locale Detection] VS Code language: ${vscodeLanguage}`);
    this.host.log(
      `[Locale Detection] Environment locale: ${localeFromEnv || "not set"}`,
    );
    this.host.log(`[Locale Detection] Intl default: ${intlLocale}`);

    const detectedLocale = stats?.locale || localeFromEnv || intlLocale;
    this.host.log(`[Usage Analysis] Extension detected locale: ${detectedLocale}`);
    this.host.log(
      `[Usage Analysis] Test format 1234567.89: ${new Intl.NumberFormat(detectedLocale).format(1234567.89)}`,
    );
    return detectedLocale;
  }

  /** Build the JSON-serialized initial payload injected into the usage analysis webview. */
  private _buildUsageAnalysisInitialData(stats: UsageAnalysisStats | null, detectedLocale: string): string {
    if (!stats) { return 'null'; }
    const sessionColumnSettings = this.host.context.globalState.get('usage.sessionColumnSettings', {});

    return JSON.stringify({
      ...this.buildUsageAnalysisViewData(stats, detectedLocale),
      ...this.usageAnalysisExtensionOnlyFields(),
      statsLoading: this.host.statsLoading.active,
      sessionColumnSettings,
      worktreeScanRoots: this.host.worktrees.buildInitialWorktreeRoots(),
      ...this.host.getWebviewLocaleFields(),
      worktreeBackgroundScan: this.host.context.globalState.get<WorktreeBackgroundScanResult>(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY) ?? null,
    }).replace(/</g, "\\u003c");
  }

  private getUsageAnalysisHtml(
    webview: vscode.Webview,
    stats: UsageAnalysisStats | null,
  ): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.host.extensionUri, "dist", "webview", "usage.js"),
    );

    const detectedLocale = this._detectUsageAnalysisLocale(stats);
    const initialData = this._buildUsageAnalysisInitialData(stats, detectedLocale);

    return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>Usage Analysis</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_USAGE__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce, 'usage')}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
  }
}
