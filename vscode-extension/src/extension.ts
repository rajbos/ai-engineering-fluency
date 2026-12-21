// --- Node.js built-ins & VS Code ---
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as childProcess from 'child_process';

// Localization support (key-based resolver over package.nls*.json — see l10n.ts
// for why vscode.l10n.t() cannot be used directly with key-based strings)
import { t as l10nT, resolvedLocale } from './l10n';
import { buildWebviewLocalization } from './webviewLocalization';
const l10n = { t: l10nT };

// --- JSON data files ---
import tokenEstimatorsData from '../../src/tokenEstimators.json';
import modelPricingData from '../../src/modelPricing.json';
import toolNamesData from '../../src/toolNames.json';
import automaticToolsData from '../../src/automaticTools.json';
import { DEFAULT_TOOL_FAMILIES } from './toolFamilies';
import { createWindsurfHost, createSessionDiscoveryHost } from './srcHostAdapters';
import * as loadingHtml from '../../src/loadingHtml';

// --- Core types ---
import type {
  ModelUsage,
  ModelPricing,
  DetailedStats,
  DailyTokenStats,
  SessionFileCache,
  SessionUsageAnalysis,
  UsageAnalysisStats,
  UsageAnalysisPeriod,
  AgenticTrendPoint,
  SessionFileDetails,
  TokenEstimator,
} from '../../src/types';
import { buildShareCardData } from './shareCardData';
import { buildFluencyScorePayload } from '../../src/teamServer/fluencyScorePayload';






// --- Insights engine ---
import { NotificationBudget } from './notificationBudget';


// --- Ecosystem adapter types & helpers ---
import type { OpenCodeDataAccess } from '../../src/opencode';
import type { CrushDataAccess } from '../../src/crush';
import type { VisualStudioDataAccess } from '../../src/visualstudio';
import type { ContinueDataAccess } from '../../src/continue';
import type { ClaudeCodeDataAccess } from '../../src/claudecode';
import type { ClaudeDesktopDataAccess } from '../../src/claudedesktop';
import type { MistralVibeDataAccess } from '../../src/mistralvibe';
import type { GeminiCliDataAccess } from '../../src/geminicli';
import type { IEcosystemAdapter } from '../../src/ecosystemAdapter';
import type { CopilotCliAdapter } from '../../src/adapters/copilotCliAdapter';
import { WindsurfDataAccess } from '../../src/windsurf';
import { getEcosystemDisplayName } from '../../src/ecosystemAdapter';
import { buildAdapterRegistry, createDataAccessInstances } from '../../src/adapters';
import { CopilotAppDataAccess } from './copilotAppData';
import { ClaudeCodeProjectsAccess } from '../../src/claudeCodeProjects';
import { HermesDataAccess } from '../../src/hermes';
import { getCopilotCliExactUsage, loadCopilotCliOtelIndex, setCopilotCliOtelSnapshotPath, setCopilotCliOtelLogger } from '../../src/copilotCliOtel';
import { createWorkerOtelLookup, type WorkerOtelLookup } from './otelIndexLookup';
import { busy } from './busy';
import { describeStallCause } from '../../src/utils/busyTracker';
import { startEventLoopMonitor, type EventLoopMonitor } from '../../src/utils/eventLoopMonitor';
import {
	analyzeSessionFile as _analyzeSessionFile,
	supplementCacheWithDebugLog as _supplementCacheWithDebugLog,
	quickAnalyzeSessionContent as _quickAnalyzeSessionContent,
	toUsageAnalysisDeps,
	type SessionAnalyzerDeps,
} from './analysis/sessionFileAnalyzer';
import { AnalysisWorkerPool, type AnalysisPriority } from './analysis/analysisWorkerPool';
import { computeAnalysisPoolSize, decideAnalysisPool } from './analysis/poolConfig';
import { runOffHostThread as _runOffHostThread } from './analysis/runOffHostThread';
import { computeSessionFileDetails as _computeSessionFileDetails } from './analysis/sessionDetailsAnalyzer';

// --- Session parsing & token estimation ---
import {
  estimateTokensFromText as _estimateTokensFromText,
  estimateTokensFromJsonlSession as _estimateTokensFromJsonlSession,
  extractPerRequestUsageFromRawLines as _extractPerRequestUsageFromRawLines,
  getModelFromRequest as _getModelFromRequest,
  isJsonlContent as _isJsonlContent,
  isUuidPointerFile as _isUuidPointerFile,
  applyDelta as _applyDelta,
  calculateEstimatedCost as _calculateEstimatedCost,
} from '../../src/tokenEstimation';
import { SessionDiscovery } from '../../src/sessionDiscovery';

// --- Cache ---
import { CacheManager } from './cacheManager';
import { getMachineLockDir } from '../../src/machineParseLock';
import { isFullCacheHit, isDetailsOnlyPlaceholder, resolveFullResultAgainstCurrent } from './detailsOnlyCache';
import { sweepStaleWalTempFiles } from '../../src/utils/sqliteWal';
import { HookManager } from './hookManager';

// --- Usage analysis ---
import {
  type UsageAnalysisDeps,
} from '../../src/usageAnalysis';
import { createEmptyTaskClassificationResult } from '../../src/taskClassification';

// --- Efficiency analysis ---
import {
  type EfficiencySessionInput,
} from '../../src/efficiencyAnalysis';


// --- Maturity & fluency scoring ---
import {
  calculateMaturityScores as _calculateMaturityScores,
  STATS_REFRESH_INTERVAL_MS,
} from '../../src/maturityScoring';

// --- Workspace helpers ---
import {
  getModeType as _getModeType,
  getEditorTypeFromPath as _getEditorTypeFromPath,
  getEditorNameFromRoot as _getEditorNameFromRoot,
  getRepoDisplayName as _getRepoDisplayName,
  detectEditorSource as _detectEditorSource,
} from '../../src/workspaceHelpers';
import { getRepositoryUrl as _getRepositoryUrl } from './repositoryUrl';



// --- Task classification ---
import { countDelegationToolCalls } from '../../src/taskClassification';



// --- View regression ---
// --- Backend & UI ---
import { createExtensionApi, type AiFluencyExtensionApi, type ExtensionPointButton } from './extensionPoints';
import { SessionSearchService } from './backend/sessionSearchService';
import { type SessionSearchCommandDeps } from './backend/sessionSearchCommands';
import { deferWhileApplyingSettings } from './backend/settingsBatch';
import { BackendFacade } from './backend/facade';

// --- Utilities ---
import { getNonce, buildCspMeta } from './utils/webviewUtils';
import { toLocalDayKey } from '../../src/utils/dayKeys';
import { StatsLoadingState } from './statsLoadingState';
import { registerBadgeSetup, type BadgeSnapshot } from './badge/registerBadgeSetup';
import { registerUsageHistoryCommands } from './usageHistoryCommands';
import {
	type FeatureViewId,
} from './whatsNew/catalog';
import { checkWebviewConfigFilePath, checkWebviewConfigFilePaths, parseViewTabVisit } from './webviewMessageGuards';
import { migrateSecretsIfNeeded, migrateSettingsIfNeeded } from './legacyMigration';
import { readUserLevelSetting } from './userLevelSettings';
import {
	type EfficiencySessionSource,
	type SessionFilePreload,
	type ComputedStatsKey,
	isComputedStatsCurrent,
} from './refreshPolicy';
import { webviewDocumentLanguage } from './webviewDocumentLanguage';
import { disposeOpenPanels, postToOpenPanels, type PanelSlots } from './panels/panelSlots';
import type { PanelHost } from './panels/panelHost';
import { checkForLegacyExtensionConflict } from './commands/legacyExtensionConflict';
import { setupBackend } from './commands/backendSetup';
import { registerViewCommands } from './commands/viewCommands';
import { registerDiagnosticAndAuthCommands } from './commands/diagnosticAndAuthCommands';
import { registerCopilotDreamsProbeCommand } from './commands/copilotDreamsProbe';
import { CopilotDreamingService } from './services/copilotDreamingService';
import { LocalViewRegressionRunner } from './services/localViewRegressionRunner';
import { ServerMemoriesService } from './services/serverMemoriesService';
import { GitHubAccountService } from './services/githubAccountService';
import { CreditLedgerCollector } from './services/creditLedgerCollector';
import { GitHubActivityService } from './services/githubActivityService';
import { WorktreeService } from './services/worktreeService';
import { ViewNavigator } from './services/viewNavigator';
import { InsightsService } from './services/insightsService';
import { StatusBarPresenter } from './services/statusBarPresenter';
import { RepoHygieneService } from './services/repoHygieneService';
import { StartupNotices } from './services/startupNotices';
import { EnvironmentalPanel } from './panels/environmentalPanel';
import { DetailsPanel } from './panels/detailsPanel';
import { ChartPanel } from './panels/chartPanel';
import { LogViewerPanel } from './panels/logViewerPanel';
import { MaturityPanel } from './panels/maturityPanel';
import { FluencyLevelViewerPanel } from './panels/fluencyLevelViewerPanel';
import { EfficiencyPanel } from './panels/efficiencyPanel';
import { DashboardPanel } from './panels/dashboardPanel';
import { UsageAnalysisPanel } from './panels/usageAnalysisPanel';
import { DiagnosticReportBuilder } from './services/diagnosticReportBuilder';
import { DiagnosticsPanel } from './panels/diagnosticsPanel';
import { SessionLogReader } from './services/sessionLogReader';
import { UsageStatsService } from './services/usageStatsService';
import { PeriodStatsService } from './services/periodStatsService';
import { StatsRefresher } from './services/statsRefresher';

class CopilotTokenTracker implements vscode.Disposable, PanelHost {
	// Cache version - increment this when making changes that require cache invalidation.
	// v81: Copilot CLI session.shutdown modelMetrics are cumulative across resume, so the latest
	// shutdown now replaces earlier ones instead of being summed (and dailyActualTokens gets each
	// shutdown's delta); cached entries for resumed sessions carry double/triple counted tokens and cost.
	// v79: Copilot CLI exact cost (copilotNanoAiu) is the latest session.usage_checkpoint/shutdown
	// totalNanoAiu instead of a sum over shutdowns (it is cumulative, so resumed sessions were
	// counted more than once); an mtime/size hit would keep the summed value until the file changed.
	// v78: per-tool outcome maps (toolCalls.completedByTool/failuresByTool/latencyByTool,
	// mcpTools.completedByServer/failuresByServer/latencyByServer) are now recorded from Copilot
	// CLI/JetBrains tool.execution_start/complete pairs and Claude Code tool_use/tool_result pairs;
	// an mtime/size hit skips re-analysis, so existing entries would never gain the fields.
	// v77: Copilot CLI MCP calls (tool.execution_start tagged with data.mcpServerName) now land in
	// usageAnalysis.mcpTools instead of toolCalls (and no longer get output-token estimates);
	// getSessionFileDataCached() serves the persisted usageAnalysis on an mtime/size hit, so without
	// this bump unchanged CLI sessions would keep the old counts until their file changed.
	// v75: legacy details-only placeholders (tokens 0, empty usage analysis, real mtime/size) were
	// written unmarked by updateCacheWithSessionDetails() and cannot be told apart from full entries,
	// so the whole generation is discarded; new placeholders carry `detailsOnly`.
	// Earlier: Rebuild Mistral Vibe model usage so it carries cachedReadTokens: getSessionFileDataCached()
	// returns an mtime/size hit without re-running getModelUsage(), so without this bump existing
	// entries would keep billing the whole prompt at the full input rate until their file changed.
	// v74: Distribute the debug-log exact Copilot cost (nano-AIU) over each session's dailyRollups:
	// aggregatePeriodStats reads exact cost from rollups only, so existing entries would keep
	// showing an estimate in Today/month/30-day totals until their file changed.
	// v76: Add per-session autonomyUsage (autopilot/auto vs supervised) to usageAnalysis: cache hits
	// skip re-analysis, so existing entries would lack the metric until their file changed.
	// v80: Resolve each session's git remote during analysis (adapter metadata, else content
	// references) so workspace grouping has it on a cold cache; existing entries lack it.
	// v82: Task attribution falls back to the tool heuristic when the analysis' classification is
	// the empty placeholder, and the per-day rollups use the same resolved attribution (#2316):
	// cache hits skip re-analysis, so existing entries would keep "Conversation" until they changed.
	// v83: Deletion-only sessions keep their lines of code (sessionLocFromUsageAnalysis, #2316):
	// existing entries dropped them, so Chart/Efficiency would undercount until the file changed.
	// v84: Add per-session agentUsage (custom agents the user selected, by name) to usageAnalysis:
	// cache hits skip re-analysis, so existing entries would lack it until their file changed.
	// v86: Claude Code sessions from the VS Code extension (entrypoint claude-vscode) are labelled
	// 'Claude Code (VS Code)' instead of 'Claude Code' (#2479): cache hits skip re-analysis, so existing
	// entries would keep the old editor key until their file changed.
	// v87: Copilot app sessions that selected `auto` and were routed by Copilot Fusion are attributed
	// to `hydrafusion` (Copilot Fusion) instead of `auto`: existing entries keep `auto` until re-parsed.
	// v88: OpenCode/Kilo token accounting uses per-call tokens.total with cache reads inside inputTokens
	// (#2774), and Claude mode counts only count human turns (#2775): cached entries keep the old figures.
	// v89: "lines changed" distinguishes not measured (absent) from measured zero (stored as 0), and the
	// Claude / Mistral / OpenCode / Kilo adapters now measure it: existing entries would keep the old
	// zeros-for-everything lines until re-parsed.
	// v90 (#2815): Copilot CLI apply_patch edits count toward lines changed.
	// v91: MCP calls are keyed on one friendly name per server; cached entries keep the split names.
	// v92: Visual Studio sessions report their solution folder as workspace, so they resolve a
	// repository: cached entries would keep no repository until their file changed.
	// v93: Copilot CLI sessions count their automatic context compactions (session.compaction_complete);
	// cached entries would show none until re-parsed.
	// v94: Copilot CLI sessions with session.usage_record events place each day's tokens, model usage
	// and exact cost by the calls made that day instead of spreading the session total by turn count;
	// cached entries keep the turn-weighted dailyRollups until re-parsed.
	// v95: Claude sessions record the briefs they start other sessions and subagents with
	// (spawnedSessionPromptKeys), so Skill Suggestions leaves those started sessions out;
	// cached entries have none until re-parsed.
	// v96: Mistral Vibe desktop (unified-store) sessions count their cumulative tokenUsage instead of
	// contextUsage (the current context-window fill); cached entries under-report until re-parsed.
	// v98: Claude Code sessions place each day's tokens, models and turns by their dated assistant
	// calls and human turns (getDailyUsage) instead of scaling the session by each day's token share.
	// v99: Antigravity transcripts that record model and token counts use them instead of text
	// estimates, and subagent sessions count their parent's messages as interactions.
	// v100: usage-record rollups keep the session's exact cost when no turn has a timestamp, spread
	// undated turns by token share, split per-model cache tokens by their own days, and fall back to
	// the day's share when the winning total's model mix differs from the records'.
	// v101: Mistral Vibe desktop coordinator sessions (and the sessions they start) are split by day,
	// and Vibe sessions count their context compactions; cached entries would keep one day and none.
	private static readonly CACHE_VERSION = 101;

	/** The open panel of each view. */
	readonly panels: PanelSlots = {};
	/** Cross-session search index (issue #2808); built lazily on the first search. 100% local. */
	private _sessionSearch?: SessionSearchService;
	private get sessionSearch(): SessionSearchService {
		return this._sessionSearch ??= new SessionSearchService({
			storageDir: this.context.globalStorageUri.fsPath,
			getSessionFiles: () => this.sessionDiscovery.getCopilotSessionFiles(),
			ecosystems: () => this.ecosystems,
			statFile: (file) => this.statSessionFile(file),
			getLastActivity: async (file) => {
				const eco = this.findEcosystem(file);
				return eco?.getLastActivity ? eco.getLastActivity(file).catch(() => null) : null;
			},
			detectEditor: (file) => _detectEditorSource(file, (p) => this.findEcosystem(p)?.id === 'opencode'),
			log: (msg) => this.log(msg),
		});
	}
	/** Host deps for the search webview commands, kept out of this file by the max-lines pin. */
	get searchCommandDeps(): SessionSearchCommandDeps {
		return {
			search: (q) => this.sessionSearch.search(q),
			error: (m, e) => this.error(m, e),
			showError: (m) => { void vscode.window.showErrorMessage(m); },
			dispatch: (k, fn) => this.dispatch(k, fn),
			checkSessionFile: (f, s) => this.usageAnalysisPanel.checkWebviewSessionFile(f, s),
			openLogViewer: (f, t) => this.logViewerPanel.showLogViewer(f, t),
			logViewerPanel: () => this.panels.logViewer,
		};
	}
	public openCode!: OpenCodeDataAccess;
	public crush!: CrushDataAccess;
	public visualStudio!: VisualStudioDataAccess;
	private continue_!: ContinueDataAccess;
	claudeCode!: ClaudeCodeDataAccess;
	claudeDesktop!: ClaudeDesktopDataAccess;
	mistralVibe!: MistralVibeDataAccess;
	private geminiCli!: GeminiCliDataAccess;
	public windsurf!: WindsurfDataAccess;
	hermes!: HermesDataAccess;
	public ecosystems!: IEcosystemAdapter[];
	cacheManager!: CacheManager;
	hookManager!: HookManager;
	readonly copilotAppData = new CopilotAppDataAccess();
	/** Claude Code projects: Claude desktop sessions that started side sessions (src/claudeCodeProjects.ts). */
	readonly claudeCodeProjects = new ClaudeCodeProjectsAccess();

	private get usageAnalysisDeps(): UsageAnalysisDeps {
		return toUsageAnalysisDeps(this.analyzerDeps);
	}

	/** Everything the session-analysis pipeline needs, for the in-process path (the worker builds its own). */
	private get analyzerDeps(): SessionAnalyzerDeps {
		return { warn: (m: string) => this.warn(m), tokenEstimators: this.tokenEstimators, modelPricing: this.modelPricing, toolNameMap: this.toolNameMap, ecosystems: this.ecosystems, windsurf: this.windsurf };
	}

	/**
	 * Worker threads that do the CPU-heavy session parsing off this host's event loop (see
	 * src/analysis/). Undefined when the bundled worker is missing or explicitly disabled, in
	 * which case everything runs in-process exactly as before.
	 */
	private analysisPool: AnalysisWorkerPool | undefined;
	private otelLookup: WorkerOtelLookup | undefined;
	public sessionDiscovery!: SessionDiscovery;
	readonly extensionUri: vscode.Uri;
	readonly context: vscode.ExtensionContext;
	/** Shared once-a-day budget for unsolicited notifications; see notificationBudget.ts. */
	readonly notifyBudget: NotificationBudget;
	_devBranch: string | undefined;
	/** Dev-mode-only path for debugCrashLog(); undefined disables it entirely (never set outside Development mode). */
	private _crashDebugLogPath: string | undefined;


	/**
	 * Resolve the workspace folder full path from a session file path.
	 * Looks for a `workspaceStorage/<id>/` segment and reads `workspace.json` or `meta.json`.
	 * Synchronous by design to keep the analysis flow simple and cached.
	 */
	// Helper: read a workspaceStorage JSON file and extract a candidate folder path from configured keys

	/**
	 * Extract workspace ID from a session file path, if it's workspace-scoped.
	 * Returns the workspace ID or undefined if not a workspace-scoped session.
	 */


	/**
	 * Convert a simple glob pattern to a RegExp.
	 * Supports: ** (match multiple path segments), * (match within a segment), ?.
	 */

	/**
	 * Resolve an exact relative path in a workspace.
	 * When `caseInsensitive` is true, path segments are matched case-insensitively.
	 */

	/**
	 * Scan a workspace folder for customization files according to `customizationPatterns.json`.
	 */
	/** Buttons registered by companion extensions via the extension points API. */
	private readonly _extensionPointButtons = new Map<string, { config: ExtensionPointButton; handler: () => void | Promise<void> }>();

	_disposed = false;
	private updateInterval: NodeJS.Timeout | undefined;
	private _eventLoopMonitor: EventLoopMonitor | undefined;
	/** Memoized per-session efficiency inputs; cleared wherever the daily/usage stat caches are. */
	lastEfficiencySessionInputs: EfficiencySessionInput[] | undefined;
	/**
	 * The parsed session files `lastEfficiencySessionInputs` was derived from, kept so a refresh can
	 * splice its own (shorter) window into the sample instead of discarding it. Only meaningful while
	 * `currentEfficiencySessionInputs` is defined; see spliceEfficiencySessionSources().
	 */
	efficiencySessionSources: EfficiencySessionSource[] = [];
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	_cacheGeneration = 0;
	/**
	 * Per-cache generation stamps: for each computed-stat cache, the `_cacheGeneration` that was
	 * in effect when the computation now holding it *began*. Read through
	 * `isComputedStatsCurrent()` before reusing a cache, so a build that was already running
	 * when the caches were cleared cannot have its pre-clear result read back as current.
	 */
	_statsGeneration: Partial<Record<ComputedStatsKey, number>> = {};

	/**
	 * The computed-stat caches, readable only while they are still current.
	 *
	 * Every consumer goes through these rather than touching the `last*` fields, so the
	 * generation check cannot be half-applied: a stamp that no longer matches reads as
	 * `undefined`, which every caller already handles because these caches start empty and are
	 * emptied again by `clearCache()`. Reading a raw field would silently opt that caller out,
	 * so `efficiencyBuildGuards.test.ts` asserts the fields appear nowhere but their writes and
	 * these accessors.
	 */
	get currentDetailedStats(): DetailedStats | undefined {
		return isComputedStatsCurrent(this._statsGeneration.detailed, this._cacheGeneration) ? this.lastDetailedStats : undefined;
	}
	get currentDailyStats(): DailyTokenStats[] | undefined {
		return isComputedStatsCurrent(this._statsGeneration.daily, this._cacheGeneration) ? this.lastDailyStats : undefined;
	}
	get currentFullDailyStats(): DailyTokenStats[] | undefined {
		return isComputedStatsCurrent(this._statsGeneration.fullDaily, this._cacheGeneration) ? this.lastFullDailyStats : undefined;
	}
	get currentUsageAnalysisStats(): UsageAnalysisStats | undefined {
		return isComputedStatsCurrent(this._statsGeneration.usage, this._cacheGeneration) ? this.lastUsageAnalysisStats : undefined;
	}
	get currentEfficiencySessionInputs(): EfficiencySessionInput[] | undefined {
		return isComputedStatsCurrent(this._statsGeneration.sessionInputs, this._cacheGeneration) ? this.lastEfficiencySessionInputs : undefined;
	}
	outputChannel!: vscode.OutputChannel;
	lastDetailedStats: DetailedStats | undefined;
	lastDailyStats: DailyTokenStats[] | undefined;
	/** Full-year daily stats (up to 365 days) for the chart Week/Month period views. */
	lastFullDailyStats: DailyTokenStats[] | undefined;
	lastUsageAnalysisStats: UsageAnalysisStats | undefined;
	/** Config/skill files the Usage view links to; the only files openFile may open (WV-02). Kept across cache resets. */
	discoveredConfigFiles: ReadonlySet<string> = new Set();
	/** Cached last detailed stats for tooltip rebuilding. */
	_lastDetailedStats: DetailedStats | undefined;
	private tokenEstimators: Record<string, TokenEstimator> = tokenEstimatorsData.estimators;
	_cacheHits = 0; // Counter for cache hits during usage analysis
	_cacheMisses = 0; // Counter for cache misses during usage analysis
	// Short-term cache to avoid rescanning filesystem during rapid successive calls (e.g., diagnostics load)

	// Cached sql.js SQL module (lazy initialized)

	// In-flight command tracker — prevents concurrent execution of the same webview command
	private readonly _inFlightCommands = new Set<string>();

	/**
	 * Panels currently showing getLoadingHtml() while waiting on this exact same
	 * updateTokenStats()/_runRefreshCore() run — Details and Environmental, the two views
	 * that directly await it before rendering. sendLoadingPanelMessage() broadcasts to all of
	 * them, since they are all watching the same operation (see that method's own doc comment
	 * on why the same broadcast must NOT reach a panel waiting on a different operation, like
	 * Efficiency's own build or the Log Viewer/Maturity's independent loads).
	 */
	readonly _refreshLoadingPanels = new Set<vscode.WebviewPanel>();

	// Editor list captured during the last (or current) log analysis, used to render the loading tooltip SVG
	_loadingEditors: { icon: string; name: string }[] = [];

	// Model pricing data - loaded from modelPricing.json
	// Reference: OpenAI API Pricing (https://openai.com/api/pricing/) - Retrieved December 2025
	// Reference: Anthropic Claude Pricing (https://www.anthropic.com/pricing) - Standard rates
	// Note: GitHub Copilot uses these models but pricing may differ from direct API usage
	// These are reference prices for cost estimation purposes only
	modelPricing: { [key: string]: ModelPricing } = modelPricingData.pricing as { [key: string]: ModelPricing };
	// Promise that resolves when the initial cache load from disk completes, INCLUDING the
	// OpenCode DB probe chained after it (queueMissingOpenCodeDbSessionsFromCache(), which does
	// its own SQLite I/O). Callers that need the full startup sequence (the real refresh) await
	// this one.
	_cacheLoadPromise: Promise<void> | undefined;
	// Promise that resolves as soon as the on-disk cache *file* itself has been read — before the
	// OpenCode DB probe chained onto _cacheLoadPromise runs. renderInstantStatsFromCache() awaits
	// this one instead of _cacheLoadPromise, so it never blocks on OpenCode's SQLite I/O and stays
	// a true no-filesystem-scan first paint.
	_cacheFileLoadPromise: Promise<void> | undefined;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading = new StatsLoadingState<SessionFilePreload>(() => [this.panels.details, this.panels.environmental, this.panels.analysis, this.panels.maturity, this.panels.chart]);

	// Tool name mapping - loaded from toolNames.json for friendly display names
	toolNameMap: { [key: string]: string } = toolNamesData as { [key: string]: string };
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: LocalViewRegressionRunner = new LocalViewRegressionRunner(this);
	/** Copilot's server-side memories of the workspace's repository. */
	readonly serverMemories: ServerMemoriesService = new ServerMemoriesService(this);
	/** The Copilot Dreaming section of Usage Analysis; checks only on a click. */
	readonly copilotDreaming: CopilotDreamingService = new CopilotDreamingService(this);
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: GitHubAccountService = new GitHubAccountService(this);
	/** Repository PR statistics and cloud agent sessions, with their on-disk snapshots. */
	readonly githubActivity: GitHubActivityService = new GitHubActivityService(this);
	/** Finds, sizes and cleans up git worktrees for the Diagnostics view. */
	readonly worktrees: WorktreeService = new WorktreeService(this);
	/** Opens views, and the tab or section a deep link asks for; also tracks What's New. */
	readonly navigation: ViewNavigator = new ViewNavigator(this);
	/** Evaluates the usage insights and surfaces new ones. */
	readonly insights: InsightsService = new InsightsService(this);
	/** The status bar items and their tooltip. */
	readonly statusBar: StatusBarPresenter = new StatusBarPresenter(this);
	/** Copilot-assisted repository hygiene analysis. */
	readonly repoHygiene: RepoHygieneService = new RepoHygieneService(this);
	/** Onboarding and one-time news banners. */
	readonly startupNotices: StartupNotices = new StartupNotices(this);
	/** The Environmental Impact view. */
	readonly environmentalPanel: EnvironmentalPanel = new EnvironmentalPanel(this);
	/** The Details view. */
	readonly detailsPanel: DetailsPanel = new DetailsPanel(this);
	/** The Chart view. */
	readonly chartPanel: ChartPanel = new ChartPanel(this);
	/** The Session Log Viewer. */
	readonly logViewerPanel: LogViewerPanel = new LogViewerPanel(this);
	/** The Fluency Score view. */
	readonly maturityPanel: MaturityPanel = new MaturityPanel(this);
	/** The Fluency Level Viewer. */
	readonly fluencyLevelViewerPanel: FluencyLevelViewerPanel = new FluencyLevelViewerPanel(this);
	/** The AI Efficiency Trends view. */
	readonly efficiencyPanel: EfficiencyPanel = new EfficiencyPanel(this);
	/** The Team Dashboard view. */
	readonly dashboardPanel: DashboardPanel = new DashboardPanel(this);
	/** The Usage Analysis view. */
	readonly usageAnalysisPanel: UsageAnalysisPanel = new UsageAnalysisPanel(this);
	/** The plain-text diagnostic report. */
	readonly diagnosticReport: DiagnosticReportBuilder = new DiagnosticReportBuilder(this);
	/** The Diagnostics view. */
	readonly diagnosticsPanel: DiagnosticsPanel = new DiagnosticsPanel(this);
	/** Reads one session file into the turns the Log Viewer shows. */
	readonly sessionLog: SessionLogReader = new SessionLogReader(this);
	/** Computes what the Usage Analysis view shows. */
	readonly usageStats: UsageStatsService = new UsageStatsService(this);
	/** Token, cost and activity totals per period and per day. */
	readonly periodStats: PeriodStatsService = new PeriodStatsService(this);
	/** Runs the periodic stats refresh and publishes its result to the open views. */
	readonly refresher: StatsRefresher = new StatsRefresher(this);

	// Backend facade instance for accessing table storage data
	public backend: BackendFacade | undefined;

	// Helper method to get repository URL from package.json
	getRepositoryUrl(): string {
		return _getRepositoryUrl();
	}

	/**
	 * Determine the editor type from a session file path
	 * Returns: 'VS Code', 'VS Code Insiders', 'VSCodium', 'Cursor', 'Copilot CLI', or 'Unknown'
	 */
	/**
	 * Detect the actual mode type from inputState.mode object.
	 * Returns 'ask', 'agent', 'plan', or 'customAgent'.
	 */
	getModeType(mode: any): 'ask' | 'agent' | 'plan' | 'customAgent' {
		return _getModeType(mode);
	}

	/**
	 * Extract custom agent name from a file:// URI pointing to a .agent.md file.
	 * Returns the filename without the .agent.md extension.
	 */
	public getEditorTypeFromPath(filePath: string): string {
		return this._resolveEditorLabel(filePath) ??
			_getEditorTypeFromPath(filePath, (p) => this.findEcosystem(p)?.id === 'opencode');
	}

	/**
	 * Resolves a session-specific editor label from the adapter that handles OR
	 * discovered the file. Returns undefined when no adapter provides a specific label.
	 * This covers both:
	 *  - handled files (adapter.handles() = true): uses getDisplayName()
	 *  - discovered-only files (events.jsonl): uses getDisplayNameForDiscoveredPath()
	 */
	private _resolveEditorLabel(filePath: string): string | undefined {
		const eco = this.findEcosystem(filePath);
		if (eco) {
			const specificName = getEcosystemDisplayName(eco, filePath);
			if (specificName !== eco.displayName) { return specificName; }
			return undefined;
		}
		// File not handled by any adapter — check if any discoverable adapter knows it
		for (const adapter of this.ecosystems) {
			const label = adapter.getDisplayNameForDiscoveredPath?.(filePath);
			if (label !== undefined) { return label; }
		}
		return undefined;
	}

	/** Returns the first adapter that claims this session file, or null for Copilot Chat sessions. */
	findEcosystem(sessionFile: string): IEcosystemAdapter | null {
		const known = this._ecosystemByPath.get(sessionFile);
		if (known !== undefined) { return known; }
		const found = this.ecosystems.find(e => e.handles(sessionFile)) ?? null;
		if (this._ecosystemByPath.size >= 50_000) { this._ecosystemByPath.clear(); }
		this._ecosystemByPath.set(sessionFile, found);
		return found;
	}

	/**
	 * Which adapter owns a session path. Asked several times per file by every view (labels, details, stats), and
	 * each ask walks all ~22 adapters' path checks on the host thread, so with thousands of files and several views
	 * open at once that alone was a sizeable share of the host's stalls. Which adapter handles a path does not
	 * change during a session, so it is remembered.
	 */
	private readonly _ecosystemByPath = new Map<string, IEcosystemAdapter | null>();

	/**
	 * Stat a session file, handling virtual paths for both OpenCode and Crush.
	 * Must be used instead of fs.promises.stat() directly.
	 */
	public async statSessionFile(sessionFile: string): Promise<import('fs').Stats> {
		const eco = this.findEcosystem(sessionFile);
		if (eco) { return eco.stat(sessionFile); }
		if (this.windsurf.isWindsurfSessionFile(sessionFile)) {
			const session = await this.windsurf.resolveSession(sessionFile);
			if (session) {
				const baseStats = await fs.promises.stat(__filename);
				Object.defineProperty(baseStats, 'mtime', { value: new Date(session.modified), writable: false });
				Object.defineProperty(baseStats, 'size', { value: session.size, writable: false });
				return baseStats;
			}
			return fs.promises.stat(__filename);
		}
		return fs.promises.stat(sessionFile);
	}

	/**
	 * Run async tasks over session files with bounded concurrency (default: 10).
	 * Prevents I/O saturation when processing hundreds of session files in parallel.
	 */
	async runWithConcurrency<R>(
		files: string[],
		fn: (file: string, index: number) => Promise<R>,
		limit = 10
	): Promise<(R | undefined)[]> {
		if (files.length === 0) { return []; }
		const results: (R | undefined)[] = new Array(files.length);
		let idx = 0;
		const workers = Array.from({ length: Math.min(limit, files.length) }, async () => {
			while (idx < files.length) {
				const i = idx++;
				try { results[i] = await fn(files[i], i); } catch { results[i] = undefined; }
			}
		});
		await Promise.all(workers);
		return results;
	}

	sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	/**
	 * Determine a friendly editor name from an editor root path (folder name)
	 * e.g. 'C:\...\AppData\Roaming\Code' -> 'VS Code'
	 */
	private getEditorNameFromRoot(rootPath: string): string {
		return _getEditorNameFromRoot(rootPath);
	}

	/**
	 * Extract a friendly display name from a repository URL.
	 * Supports HTTPS, SSH, and git:// URLs.
	 * @param repoUrl The full repository URL
	 * @returns A shortened display name like "owner/repo"
	 */
	private getRepoDisplayName(repoUrl: string): string {
		return _getRepoDisplayName(repoUrl);
	}

	// Logging methods
	public log(message: string): void {
		if (this._disposed) { return; }
		const timestamp = new Date().toLocaleTimeString();
		this.outputChannel.appendLine(`[${timestamp}] ${message}`);
	}

	public warn(message: string): void {
		if (this._disposed) { return; }
		const timestamp = new Date().toLocaleTimeString();
		this.outputChannel.appendLine(`[${timestamp}] WARNING: ${message}`);
	}

	error(message: string, error?: any): void {
		if (this._disposed) { return; }
		const timestamp = new Date().toLocaleTimeString();
		this.outputChannel.appendLine(`[${timestamp}] ERROR: ${message}`);
		if (error) {
			this.outputChannel.appendLine(`[${timestamp}] ${error}`);
		}
	}

	/**
	 * Dispatch a webview command with in-flight deduplication and error handling.
	 * If a command with the same key is already executing, the new call is silently dropped.
	 * Use panel-prefixed keys for panel-specific commands (e.g. 'refresh:details') and plain
	 * command names for shared navigation commands (e.g. 'showDetails').
	 */
	async dispatch(commandKey: string, handler: () => unknown): Promise<void> {
		if (this._inFlightCommands.has(commandKey)) {
			this.log(`⏳ Command '${commandKey}' already in flight, skipping`);
			return;
		}
		this._inFlightCommands.add(commandKey);
		try {
			await busy.track(`command ${commandKey}`, handler);
		} catch (error) {
			this.error(`Webview command '${commandKey}' failed`, error);
			vscode.window.showErrorMessage(`Operation failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this._inFlightCommands.delete(commandKey);
		}
	}

	public registerExtensionPointButton(button: ExtensionPointButton, handler: () => void | Promise<void>): { dispose(): void } {
		this._extensionPointButtons.set(button.id, { config: button, handler });
		this.broadcastExtensionPointButtons();
		return {
			dispose: () => {
				this._extensionPointButtons.delete(button.id);
				this.broadcastExtensionPointButtons();
			},
		};
	}

	private extensionPointButtonsScript(nonce: string): string {
		const data = [...this._extensionPointButtons.values()].map(e => ({ id: e.config.id, label: e.config.label }));
		return `<script nonce="${nonce}">window.__EXTENSION_POINT_BUTTONS__ = ${JSON.stringify(data)};</script>`;
	}

	/**
	 * Pushes the current extension-point button list to every open webview panel so a button
	 * registered — or disposed — by a companion extension after a panel's HTML was already
	 * generated still shows up (or disappears) live. The inline `window.__EXTENSION_POINT_BUTTONS__`
	 * bootstrap only ever captures a snapshot taken at HTML-generation time, so panels that were
	 * already open need this message-based follow-up. See `wireExtensionPointButtons` in
	 * `src/webview/shared/extensionPoints.ts`, which reconciles its button row idempotently.
	 */
	private broadcastExtensionPointButtons(): void {
		const data = [...this._extensionPointButtons.values()].map(e => ({ id: e.config.id, label: e.config.label }));
		postToOpenPanels(this.panels, { command: 'extensionPointButtonsUpdated', buttons: data }, ['logViewer']);
	}

	private async handleExtensionPointAction(buttonId: string): Promise<boolean> {
		const entry = this._extensionPointButtons.get(buttonId);
		if (!entry) { return false; }
		await this.dispatch(`extensionPoint:${buttonId}`, () => entry.handler());
		return true;
	}

	/**
	 * Dispatch a shared navigation command that is common across all webview panels.
	 * Returns true if the command was recognised and dispatched, false if it is panel-specific.
	 */
	async dispatchSharedCommand(message: { command: string; [key: string]: any }): Promise<boolean> {
		if (message.command === 'openToolPicker') {
			this.log(`📨 dispatchSharedCommand received: ${message.command}`);
		}
		if (message.command === 'extensionPointAction' && typeof message.buttonId === 'string') {
			return this.handleExtensionPointAction(message.buttonId);
		}
		const handlers: Record<string, () => unknown> = {
			// Plain opens go through openView so they also cancel any deep link still
			// pending for that view (see openViewSurface).
			showDetails:            () => this.navigation.openView('details'),
			showChart:              () => this.navigation.openView('chart'),
			showUsageAnalysis:      () => this.navigation.openView('usage'),
			// Distinct from showUsageAnalysis: that handler deliberately ignores payload
			// properties, so a tab can only be requested through its own command.
			showUsageAnalysisRepoPrs: () => this.usageAnalysisPanel.showUsageAnalysisOnReposTab(),
			showDiagnostics:        () => this.navigation.openView('diagnostics'),
			showMaturity:           () => this.navigation.openView('maturity'),
			showReadiness:          () => this.usageAnalysisPanel.showReadiness(),
			showDashboard:          () => this.navigation.openView('dashboard'),
			showEnvironmental:      () => this.navigation.openView('environmental'),
			showEfficiency:         () => this.navigation.openView('efficiency'),
			showWrapped:            () => vscode.commands.executeCommand('aiEngineeringFluency.showWrapped'),
			showFluencyLevelViewer: () => this.navigation.openView('fluency-level-viewer'),
			showWhatsNew:           () => this.navigation.showWhatsNew(),
			queryStatsLoading:      () => this.statsLoading.broadcast(),
			// Panels report their own tab switches so the what's-new announcer can tell
			// which subviews the user has already found. Fire-and-forget by design: the
			// webview must never wait on bookkeeping to render a tab.
			viewTabOpened:          () => {
				const visit = parseViewTabVisit(message.view, message.tab);
				if (visit) { this.navigation.recordViewVisit(visit.view, visit.tab); }
			},
			// Navigation is started, not awaited: dispatch() drops a command whose key is
			// still in flight, so awaiting a slow cold open (e.g. Details loading its data)
			// would silently swallow the user's next pick. A newer navigation supersedes an
			// older one by itself (surfaceNavGeneration, the reveal queue's request ids).
			openWhatsNewFeature:    () => {
				if (typeof message.featureId === 'string' && message.featureId) {
					this.navigation.startNavigation(`What's New feature "${message.featureId}"`, () => this.navigation.openWhatsNewFeature(message.featureId));
				}
			},
			openViewIndexEntry:     () => {
				if (typeof message.entryId === 'string' && message.entryId) {
					this.navigation.startNavigation(`View index entry "${message.entryId}"`, () => this.navigation.openViewIndexEntry(message.entryId));
				}
			},
			// A panel's script is now listening: hand it any navigation that was
			// requested while the panel was still being created.
			surfaceNavReady:        () => {
				if (typeof message.view === 'string') { this.navigation.flushPendingSurfaceReveal(message.view as FeatureViewId); }
			},
			// The webview acted on a revealSurface request: nothing is left to replay.
			surfaceRevealHandled:   () => {
				if (typeof message.view === 'string') {
					this.navigation.surfaceReveals.handled(message.view as FeatureViewId, typeof message.requestId === 'number' ? message.requestId : undefined);
				}
			},
			openFile:               () => {
				const filePath = checkWebviewConfigFilePath(message.path, this.discoveredConfigFiles, 'openFile', m => this.log(m));
				if (filePath) { void vscode.window.showTextDocument(vscode.Uri.file(filePath)); }
			},
			openToolPicker:         async () => this._handleOpenToolPickerCommand(),
			openFileFromList:       async () => {
				const stringPaths = checkWebviewConfigFilePaths(message.paths, this.discoveredConfigFiles, 'openFileFromList', m => this.log(m));
				if (stringPaths.length === 0) { return; }
				if (stringPaths.length === 1) { await vscode.window.showTextDocument(vscode.Uri.file(stringPaths[0])); return; }
				const items = stringPaths.map(p => ({ label: path.basename(path.dirname(p)) + '/' + path.basename(p), description: p, fsPath: p }));
				const picked = await vscode.window.showQuickPick(items, { title: 'Open MCP config file', placeHolder: 'Select which config file to open' });
				if (picked) { await vscode.window.showTextDocument(vscode.Uri.file(picked.fsPath)); }
			},
			searchMcpExtensions:    () => vscode.commands.executeCommand('workbench.extensions.search', '@tag:mcp'),
			'workbench.extensions.action.showExtensions': () =>
				vscode.commands.executeCommand('workbench.extensions.action.showExtensions'),
			openAgentPlugins:       () => {
				// Open the Extensions view filtered to agent plugins. When a plugin name
				// is provided the query becomes "@agentPlugins <name>" so the user lands
				// directly on the relevant plugin rather than the whole installed list.
				const pluginName = typeof message.pluginName === 'string' && message.pluginName ? message.pluginName : '';
				const query = pluginName ? `@agentPlugins ${pluginName}` : '@agentPlugins';
				return vscode.commands.executeCommand('workbench.extensions.search', query);
			},
			manageExtension:        async () => {
				// Open the Extensions view details pane for a specific extension.
				// VS Code can't tell us whether the user disabled the extension's tools in the chat
				// tool picker (no public API), so the only honest action we can offer for
				// extension-contributed MCP servers is "go look at / uninstall the extension".
				const extensionId = typeof message.extensionId === 'string' ? message.extensionId : '';
				if (!extensionId) { return; }
				try {
					await vscode.commands.executeCommand('extension.open', extensionId);
				} catch (err) {
					this.log(`manageExtension: extension.open failed for ${extensionId}: ${err instanceof Error ? err.message : String(err)}`);
					// Fallback: search the marketplace view for the extension ID
					await vscode.commands.executeCommand('workbench.extensions.search', `@id:${extensionId}`);
				}
			},
		};
		const handler = handlers[message.command];
		if (!handler) {
			// Forward fully-qualified extension commands (e.g. from insight card buttons)
			if (message.command.startsWith('aiEngineeringFluency.')) {
				await vscode.commands.executeCommand(message.command);
				return true;
			}
			return false;
		}
		await this.dispatch(message.command, handler);
		return true;
	}

	private async _handleOpenToolPickerCommand(): Promise<void> {
		this.log('🔧 openToolPicker: handler invoked');
		const allCommands = await vscode.commands.getCommands(true);
		const configureToolsId = 'workbench.action.chat.configureTools';
		const hasConfigure = allCommands.includes(configureToolsId);
		this.log(`🔧 openToolPicker: '${configureToolsId}' registered = ${hasConfigure}`);
		if (!hasConfigure) {
			this.log('🔧 openToolPicker: command not registered, opening chat panel + notifying user');
			await vscode.commands.executeCommand('workbench.action.chat.open');
			void vscode.window.showInformationMessage(
				'To manage tools, click the Tools (⚙) button in the GitHub Copilot Chat input area.'
			);
			return;
		}
		// ConfigureToolsAction requires: (1) chat in Agent mode, (2) a focused chat widget.
		try {
			this.log('🔧 openToolPicker: opening chat in agent mode');
			await vscode.commands.executeCommand('workbench.action.chat.open', { mode: 'agent' });
		} catch (err) {
			this.log(`🔧 openToolPicker: chat.open failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		try {
			this.log(`🔧 openToolPicker: executing '${configureToolsId}'`);
			await vscode.commands.executeCommand(configureToolsId);
			this.log('🔧 openToolPicker: command executed successfully');
		} catch (err) {
			this.log(`🔧 openToolPicker: command failed: ${err instanceof Error ? err.message : String(err)}`);
			void vscode.window.showErrorMessage(
				`Could not open tool picker: ${err instanceof Error ? err.message : String(err)}`
			);
		}
	}

	/** The inline scripts every view's document starts with; `probeViewId` adds the view-regression probe. */
	getSharedPanelScripts(nonce: string, probeViewId?: string): string {
		return [
			this.getJsonConfigScript(nonce),
			this.extensionPointButtonsScript(nonce),
			...(probeViewId ? [this.viewRegression.getLocalViewRegressionProbeScript(probeViewId, nonce)] : []),
		].join('\n\t\t\t');
	}

	/**
	 * Returns a <script> block that injects the JSON config files as window globals,
	 * so the webview bundles no longer need to bundle them inline.
	 * All views receive all four globals; the small extra payload is negligible.
	 */
	private getJsonConfigScript(nonce: string): string {
		const estimators = JSON.stringify(tokenEstimatorsData).replace(/</g, '\\u003c');
		const pricing    = JSON.stringify(modelPricingData).replace(/</g, '\\u003c');
		const tools      = JSON.stringify(toolNamesData).replace(/</g, '\\u003c');
		const autoTools  = JSON.stringify(automaticToolsData).replace(/</g, '\\u003c');
		return `<script nonce="${nonce}">` +
			`window.__TOKEN_ESTIMATORS__=${estimators};` +
			`window.__MODEL_PRICING__=${pricing};` +
			`window.__TOOL_NAMES__=${tools};` +
			`window.__AUTOMATIC_TOOLS__=${autoTools};` +
			`</script>`;
	}

	// Cache management methods
	/**
	 * Checks if the cache is valid for a file by comparing mtime and size.
	 * If the cache entry is missing size (old format), treat as invalid so it will be upgraded.
	 */

	getCachedSessionData(filePath: string): SessionFileCache | undefined {
		return this.cacheManager.getCachedSessionData(filePath);
	}

	/**
	 * Sets the cache entry for a session file, including file size.
	 */
	private setCachedSessionData(filePath: string, data: SessionFileCache, fileSize?: number): void {
		return this.cacheManager.setCachedSessionData(filePath, data, fileSize);
	}


	/**
	 * Generate a cache identifier based on VS Code extension mode.
	 * VS Code editions (stable vs insiders) already have separate globalState storage,
	 * so we only need to distinguish between production and development (debug) mode.
	 * In development mode, each VS Code window gets a unique cache identifier using
	 * the session ID, preventing the Extension Development Host from sharing/fighting
	 * with the main dev window's cache.
	 */

	/**
	 * Get the path for the cache lock file.
	 * Uses globalStorageUri which is already scoped per VS Code edition.
	 */

	/**
	 * Acquire an exclusive file lock for cache writes.
	 * Uses atomic file creation (O_EXCL / CREATE_NEW) to prevent concurrent writes
	 * across multiple VS Code windows of the same edition.
	 * Returns true if lock acquired, false if another instance holds it.
	 */

	/**
	 * Release the cache lock file, but only if we own it.
	 */

	// Persistent cache storage methods

	/**
	 * One-time migration: remove old per-session cache keys that were created by
	 * earlier versions of the extension (keys containing sessionId or timestamp).
	 * Also removes the legacy unscoped keys ('sessionFileCache', 'sessionFileCacheVersion').
	 */

	async trySaveCacheToStorage(): Promise<boolean> {
		return this.cacheManager.trySaveCacheToStorage();
	}

	public async clearCache(): Promise<void> {
		try {
			// Show the output channel so users can see what's happening
			this.outputChannel.show(true);
			this.log('Clearing session file cache...');

			// Wait out a pre-existing refresh (a timer or an earlier manual Refresh, never this
			// call's own — that one is started below, after clearing) that is still mid-
			// _preloadSessionFiles(): its foreground workers call setCachedSessionData() directly
			// for every file that hasn't hit the deferred-parse timeout yet, and
			// awaitAllDeferredParses() only knows about parses already registered as deferred — a
			// worker still on its first, ordinary (non-deferred) pass over a file is invisible to
			// it. Settling this promise doesn't require the run to actually finish quickly: its own
			// isRefreshSuperseded() check (against the generation this clear is about to bump) makes
			// it discard its results without publishing once it notices, exactly as a caller of
			// updateTokenStats() arriving after a clear already waits it out (see that method's own
			// "waiting it out before refreshing" branch).
			//
			// Looped rather than a single pass: awaitAllDeferredParses() below can await real,
			// I/O-bound parses, which yields to the event loop for real time — long enough for an
			// unrelated timer-triggered refresh to start and populate _updateTokenStatsInFlight with
			// a run this call never captured. Re-checking after every pass closes that window; the
			// loop only exits once one full pass finds nothing left to wait for.
			while (this.refresher._updateTokenStatsInFlight || this.refresher._deferredSessionPreloadPromises.size > 0 || this.refresher._pendingFullYearBackfills.size > 0) {
				const preClearRefresh = this.refresher._updateTokenStatsInFlight;
				if (preClearRefresh) {
					await preClearRefresh.catch(() => undefined);
				}

				// Every full-year chart backfill currently running (see _pendingFullYearBackfills'
				// own doc comment for its two call sites) is invisible to the wait above — one is
				// dispatched fire-and-forget only after its refresh's own promise already resolved,
				// and the other runs on a separate foreground call chain entirely. Without this, any
				// of them could still be reparsing older session files and calling
				// setCachedSessionData() well after the wait above returns, repopulating the cache
				// this command is about to empty. Snapshotted before awaiting: a backfill that
				// finishes deletes itself from the live set mid-loop, and a new one can start while
				// we wait — the outer while-loop's re-check catches that.
				const pendingBackfills = [...this.refresher._pendingFullYearBackfills];
				await Promise.all(pendingBackfills.map(backfill => backfill.catch(() => undefined)));

				// Wait out any deferred (backgrounded) parse still finishing from a refresh that
				// already returned — without this, its setCachedSessionData() call could land after
				// the synchronous clear below and silently repopulate the cache this command just
				// emptied. Run after the wait above: that run's own workers can defer new parses to
				// the background while this call was waiting on it, and those need to be covered too.
				// Safe to await before the invalidation block: the generation hasn't bumped yet, so a
				// build reading the cache during this wait sees the pre-clear generation it would
				// have seen anyway, not the "new generation, stale data" combination the comment
				// below guards.
				await this.refresher.awaitAllDeferredParses();
			}

			const cacheSize = this.cacheManager.cache.size;
			this.cacheManager.clearAllCachedData();

			// Everything invalidating happens before the next await. Bumping the generation
			// alone was not enough: a build starting during the await would capture the *new*
			// generation, read the computed caches that had not been cleared yet, and so pass
			// the check with pre-clear data. Clearing the caches here closes that window —
			// after the await there is nothing left for such a build to read.
			//
			// The writes are a separate problem, and the generation bump below is what answers
			// them: calculateDailyStats() and calculateUsageAnalysisStats() assign
			// lastFullDailyStats and lastUsageAnalysisStats when they finish, so a build already
			// in flight repopulates them from pre-clear data after this runs. Nothing here can
			// unwind those assignments, so instead each cache carries the generation its
			// computation *started* in (_statsGeneration), and every reuse goes through
			// isComputedStatsCurrent(). Such a write lands stamped with the generation this
			// bump just superseded, and the next read recomputes rather than serving it.
			this.lastDetailedStats = undefined;
			this.lastDailyStats = undefined;
			this.lastFullDailyStats = undefined;
			this.lastUsageAnalysisStats = undefined;
			this.dashboardPanel.lastDashboardData = undefined;
			this.lastEfficiencySessionInputs = undefined;
			this.efficiencyPanel._lastEfficiencyViewData = undefined;
			this.usageStats._memoryFilesAnalysisScannedAt = undefined;
			this._cacheGeneration++;

			// Delete the on-disk snapshot so it isn't reloaded after restart. deleteSharedSnapshot()
			// itself now serializes on the shared cache lock before deleting, so a writer already
			// mid-flight when clearAllCachedData() ran above — this window's own checkpoint or
			// persistRefreshResult() save, or another window's entirely — cannot land its rename
			// after this delete and resurrect the data this clear is removing. See that method's
			// doc comment for why the lock, not just the in-memory clear generation, is required.
			//
			// Its return value distinguishes a fully durable clear (both the on-disk snapshot delete
			// and the epoch marker write actually landed) from one that only cleared this window's
			// own memory: this window's own cache is empty either way, but only the former is visible
			// to a peer window at all — see deleteSharedSnapshot()'s doc comment for both failure
			// branches this can mean.
			const durablyCleared = await this.cacheManager.deleteSharedSnapshot();

			// The GitHub-activity caches (Repository PRs, Cloud Agent tasks) are separate files
			// with their own policy, so deleting the session snapshot does not touch them. Clear
			// Cache is expected to clear everything — but never to sign the user out.
			await this.githubActivity.clearGitHubActivityCaches();

			// Reset diagnostics loaded flag so the diagnostics view will reload files
			this.diagnosticsPanel.diagnosticsHasLoadedFiles = false;
			this.diagnosticsPanel.diagnosticsCachedFiles = [];
			this.diagnosticsPanel.ttftScanCache.clear();

			if (durablyCleared) {
				this.log(`Cache cleared successfully. Removed ${cacheSize} entries.`);
				vscode.window.showInformationMessage('Cache cleared successfully. Reloading statistics...');
			} else {
				// Deliberately generic: durablyCleared is false for either failure branch inside
				// deleteSharedSnapshot() (the epoch write itself failing, or the snapshot delete
				// failing before the epoch is even touched), and this message must not claim to know
				// which one happened.
				this.warn(`Cache cleared locally (removed ${cacheSize} entries), but could not durably record the clear for other open windows.`);
				vscode.window.showWarningMessage(l10n.t('cacheClear.epochNotPersistedWarning'));
			}

			// Trigger a refresh after clearing the cache
			this.log('Reloading token statistics...');
			await this.refresher.updateTokenStats();
			this.log('Token statistics reloaded successfully.');

			// The Efficiency panel is not part of that refresh — _runRefreshCore() publishes to the
			// details, chart, analysis and environmental panels, not this one — and showEfficiency()
			// returns early for an already-open panel. Without this, an open Efficiency view keeps
			// showing pre-clear numbers indefinitely until the user clicks Refresh. Detached
			// deliberately: the rebuild is a full walk, and the panel puts up its own loading screen
			// with live progress while it runs, so there is nothing for clearCache() to wait on.
			if (this.panels.efficiency) {
				this.log('⚡ Rebuilding the open Efficiency view after the clear...');
				this.efficiencyPanel.requestEfficiencyRebuild();
			}
		} catch (error) {
			this.error('Error clearing cache:', error);
			vscode.window.showErrorMessage('Failed to clear cache: ' + error);
		}
	}

	constructor(extensionUri: vscode.Uri, context: vscode.ExtensionContext) {
		this.extensionUri = extensionUri;
		this.context = context;
		this.notifyBudget = new NotificationBudget(context.globalStorageUri.fsPath, (m) => this.warn(m));
		this.initializeAdapters(extensionUri, context);
		this.analysisPool = this.createAnalysisPool(extensionUri);
		this.initializeOutputChannel(context);
		const cacheFileLoad = this.cacheManager.loadCacheFromStorage();
		this._cacheFileLoadPromise = cacheFileLoad.finally(() => {
			this._cacheFileLoadPromise = undefined;
		});
		this._cacheLoadPromise = cacheFileLoad.then(async () => {
			await this.refresher.queueMissingOpenCodeDbSessionsFromCache();
		}).finally(() => {
			this._cacheLoadPromise = undefined;
		});
		// Best-effort housekeeping: reclaim cache/lock files orphaned by previous
		// Extension Development Host sessions. Never blocks activation.
		void this.cacheManager.cleanupStaleDevCacheFiles().catch((e) => this.warn(`Stale dev cache cleanup failed: ${e}`));
		// Best-effort housekeeping: reclaim WAL-merge temp files stranded by earlier extension
		// versions (see #2033) or an interrupted merge. Never blocks activation.
		void sweepStaleWalTempFiles().catch((e) => this.warn(`Stale WAL temp file sweep failed: ${e}`));
		this.github._sessionRestorePromise = this.github.restoreGitHubSession();
		// Best-effort housekeeping: drop GitHub-activity caches belonging to accounts/hosts this
		// install no longer uses, so an install that has seen several identities stays bounded.
		// Runs after the session restore is kicked off — it waits on it, so the active scope it
		// protects is the account actually signed in, not the "not signed in yet" one.
		void this.githubActivity._evictInactiveGitHubActivityScopes().catch((e) => this.warn(`GitHub activity scope eviction failed: ${e}`));
		this.github.setupGitHubAuthListener(context);
		this.sessionDiscovery.checkCopilotExtension();
		this.statusBar.initializeStatusBar();
		this.setupConfigurationListener(context);
		this.startCreditLedgerCollector(context);
		this.insights.loadInsightState();
		this.navigation._whatsNewReady = this.navigation.loadWhatsNewState();
		this.scheduleInitialUpdate();
		this.updateInterval = setInterval(() => {
			this.refresher.updateTokenStats(true, true);
		}, STATS_REFRESH_INTERVAL_MS);
		// A webview click can only be delivered between event-loop ticks, so a long synchronous
		// stretch on this thread is what the user feels as "navigation is blocked". Surface it.
		this._eventLoopMonitor = startEventLoopMonitor({
			onStall: (r) => this.warn(`Extension host event loop stalled: worst tick ${r.maxMs}ms (p99 ${r.p99Ms}ms) in the last ${r.windowMs}ms — webview clicks were delayed by that long. ${describeStallCause(busy, r, Date.now())}`),
		});
	}

	private createAnalysisPool(extensionUri: vscode.Uri): AnalysisWorkerPool | undefined {
		// Runs from the constructor, before the output channel exists, so anything worth saying is
		// logged once construction has finished instead of here.
		const logAfterConstruction = (message: string): void => { void Promise.resolve().then(() => this.log(message)); };
		const workerPath = path.join(extensionUri.fsPath, 'dist', 'analysisWorker.js');
		const decision = decideAnalysisPool({ disableEnv: process.env.AI_FLUENCY_DISABLE_ANALYSIS_WORKER, bundleExists: fs.existsSync(workerPath) });
		if (!decision.use) {
			logAfterConstruction(decision.reason === 'disabled'
				? 'Analysis worker disabled via AI_FLUENCY_DISABLE_ANALYSIS_WORKER; parsing runs on the extension host.'
				: `Analysis worker bundle not found at ${workerPath}; parsing runs on the extension host.`);
			return undefined;
		}
		const size = computeAnalysisPoolSize(os.cpus().length);
		return new AnalysisWorkerPool({
			workerPath,
			extensionPath: extensionUri.fsPath,
			size,
			log: (m) => this.log(m),
			warn: (m) => this.warn(m),
			// One OTel index (this process's) serves every worker; see copilotCliOtel.ts. The session-store lookup stays in the workers.
			// A question asked while the index is still being built fails at once; the sessions it failed for are refreshed
			// when the index announces it is ready (otelIndexLookup.ts), instead of each one waiting on the build.
			resolveOtelUsage: (sessionFile) => (this.otelLookup ??= createWorkerOtelLookup(3_000, () => void this.refreshAfterOtelIndexReady())).resolve(sessionFile),
		});
	}

	/** The OTel index finished building after some sessions had to be skipped for want of it: parse those now. */
	private async refreshAfterOtelIndexReady(): Promise<void> {
		if (this._disposed) { return; }
		this.log('The OTel index is ready; refreshing the sessions that were waiting for it');
		await this.refresher._updateTokenStatsInFlight?.catch(() => undefined); // that run may itself have missed the index
		await this.refresher.updateTokenStats(true).catch(() => undefined);
	}

	/** Runs `viaWorker` on a worker thread, or `inProcess` when none is usable (rules in analysis/runOffHostThread.ts). */
	runOffHostThread<T>(viaWorker: (pool: AnalysisWorkerPool) => Promise<T>, inProcess: () => Promise<T>): Promise<T> {
		return _runOffHostThread({ pool: this.analysisPool, isDisposed: () => this._disposed, warn: (m) => this.warn(m) }, viaWorker, inProcess);
	}

	private initializeAdapters(extensionUri: vscode.Uri, context: vscode.ExtensionContext): void {
		const dataAccess = createDataAccessInstances(extensionUri);
		this.openCode = dataAccess.openCode;
		this.crush = dataAccess.crush;
		this.continue_ = dataAccess.continue_;
		this.visualStudio = dataAccess.visualStudio;
		this.claudeCode = dataAccess.claudeCode;
		this.claudeDesktop = dataAccess.claudeDesktop;
		this.mistralVibe = dataAccess.mistralVibe;
		this.geminiCli = dataAccess.geminiCli;
		this.windsurf = new WindsurfDataAccess(extensionUri, (m) => this.log(m), createWindsurfHost());
		this.hermes = dataAccess.hermes;
		this.ecosystems = buildAdapterRegistry({
			...dataAccess,
			estimateTokens: (t, m) => this.estimateTokensFromText(t, m),
			isMcpTool: (t) => this.usageStats.isMcpTool(t),
			extractMcpServerName: (t) => this.usageStats.extractMcpServerName(t),
		});
		this.cacheManager = new CacheManager(context, {
			log: (m: string) => this.log(m), editorTypeOf: (p: string) => this.getEditorTypeFromPath(p),
			warn: (m: string) => this.warn(m),
			error: (m: string) => this.error(m),
			// Mirrors clearCache()'s own local-clear invalidation, minus the two steps that are
			// clearCache()-specific rather than cache-state invalidation: clearAllCachedData() (the
			// CacheManager whose own detection this is reacting to already dropped its session cache)
			// and deleteSharedSnapshot()/the success-or-warning message (this window isn't the one
			// that cleared, so there's nothing here for it to delete or announce). Everything else
			// clearCache() does to make sure THIS window stops serving pre-clear data applies equally
			// to a peer-detected clear:
			// - The derived-stat caches: CacheManager has no visibility into this class's separate,
			//   generation-stamped caches, so without this a view like showDetails() could keep
			//   rendering statistics computed before the peer's clear even though the underlying
			//   session cache was correctly dropped.
			// - The diagnostics caches: same shape of staleness, for the diagnostics view's own
			//   loaded-files tracking and model-usage handlers.
			// - The open Efficiency panel: unlike the other panels (which get republished by the next
			//   periodic refresh once the generation bump above forces a recompute), showEfficiency()
			//   returns immediately for an already-open panel and the regular refresh never publishes
			//   to it — nothing else would ever push it a rebuild.
			onPeerClearDetected: () => {
				this.lastDetailedStats = undefined;
				this.lastDailyStats = undefined;
				this.lastFullDailyStats = undefined;
				this.lastUsageAnalysisStats = undefined;
				this.dashboardPanel.lastDashboardData = undefined;
				this.lastEfficiencySessionInputs = undefined;
				this.efficiencyPanel._lastEfficiencyViewData = undefined;
				this.usageStats._memoryFilesAnalysisScannedAt = undefined;
				this._cacheGeneration++;

				this.diagnosticsPanel.diagnosticsHasLoadedFiles = false;
				this.diagnosticsPanel.diagnosticsCachedFiles = [];
				this.diagnosticsPanel.ttftScanCache.clear();

				if (this.panels.efficiency) {
					this.log('⚡ Rebuilding the open Efficiency view after a peer window\'s clear...');
					this.efficiencyPanel.requestEfficiencyRebuild();
				}

				// Resetting diagnosticsHasLoadedFiles alone only affects the *next* request a webview
				// happens to send — it does not itself make one happen. An already-open panel's next
				// modelUsageResult request would just see the reset flag and reply with
				// stillLoading: true forever, with nothing having scheduled a real load to eventually
				// flip it back. Proactively kicking off the same background load
				// showDiagnosticReport() already triggers whenever the panel is revealed closes that
				// gap, mirroring the Efficiency panel's own explicit rebuild above.
				if (this.panels.diagnostics) {
					this.log('🔍 Reloading the open Diagnostic Report after a peer window\'s clear...');
					this.diagnosticsPanel.loadDiagnosticDataInBackground(this.panels.diagnostics);
				}
			},
			machineLockDir: getMachineLockDir(),
		}, CopilotTokenTracker.CACHE_VERSION);
		this.hookManager = new HookManager(context.globalState, (msg) => this.log(msg));
		void this.hookManager.migrateConfig();
		this.sessionDiscovery = new SessionDiscovery({
			log: (m) => this.log(m),
			warn: (m) => this.warn(m),
			error: (m, e) => this.error(m, e),
			ecosystems: this.ecosystems,
			windsurf: this.windsurf,
			sampleDataDirectoryOverride: () => this.viewRegression.localRegressionSampleDataDir,
			...createSessionDiscoveryHost(),
		});
	}

	private initializeOutputChannel(context: vscode.ExtensionContext): void {
		if (context.extensionMode === vscode.ExtensionMode.Development) {
			try {
				this._devBranch = childProcess.execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
					cwd: context.extensionUri.fsPath, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
				}).trim();
			} catch { /* Ignore git errors in dev mode */ }
			this.initializeCrashDebugLog(context);
		}
		this.outputChannel = vscode.window.createOutputChannel(l10n.t('outputChannelName'));
		context.subscriptions.push(this.outputChannel);
		this.log('Constructor called');
		const version = context.extension.packageJSON?.version ?? 'unknown';
		const mode = context.extensionMode === vscode.ExtensionMode.Development ? 'Development'
			: context.extensionMode === vscode.ExtensionMode.Test ? 'Test' : 'Production';
		let startupInfo = l10n.t('startupInfo', version, mode, CopilotTokenTracker.CACHE_VERSION);
		if (context.extensionMode === vscode.ExtensionMode.Development) {
			try {
				const sha = childProcess.execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
					cwd: context.extensionUri.fsPath, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
				}).trim();
				startupInfo += ` branch=${this._devBranch ?? 'unknown'} sha=${sha}`;
			} catch { /* git unavailable */ }
		}
		this.log(startupInfo);
	}

	/**
	 * Sets up debugCrashLog()'s target file and truncates it for this session. Dev
	 * mode only, called once from initializeOutputChannel(). Left unset (debugCrashLog
	 * becomes a no-op) if this fails, e.g. globalStorage isn't writable yet.
	 */
	private initializeCrashDebugLog(context: vscode.ExtensionContext): void {
		const logPath = path.join(context.globalStorageUri.fsPath, 'crash-debug.log');
		try {
			fs.mkdirSync(path.dirname(logPath), { recursive: true });
			fs.writeFileSync(logPath, `=== session ${vscode.env.sessionId} started ${new Date().toISOString()} ===\n`);
			this._crashDebugLogPath = logPath;
		} catch { /* best-effort — debugCrashLog stays a no-op */ }
	}

	/**
	 * Synchronous, crash-safe logging for the session-file scan loop. Unlike this.log()
	 * (the OutputChannel, which buffers in the renderer and can be lost entirely if the
	 * extension host process dies before it flushes), this hits disk immediately via a
	 * blocking write — so the last few lines survive even a hard native crash. Dev mode
	 * only (debugCrashLogPath is never set otherwise): the synchronous I/O cost per call
	 * is not acceptable for real users, only for diagnosing a crash during development.
	 */
	debugCrashLog(msg: string): void {
		if (!this._crashDebugLogPath) { return; }
		try { fs.appendFileSync(this._crashDebugLogPath, `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
	}

	/** Daily AI Credit gap ledger collection; see services/creditLedgerCollector.ts. */
	private startCreditLedgerCollector(context: vscode.ExtensionContext): void {
		const collector = new CreditLedgerCollector({
			log: (m: string) => this.log(m),
			githubSessionToken: () => this.github.githubSession?.accessToken,
			cachedSessions: () => this.cacheManager.cache.values(),
		});
		collector.start();
		context.subscriptions.push(collector);
	}

	private setupConfigurationListener(context: vscode.ExtensionContext): void {
		// The repository-memory cache is keyed by the workspace's repository and checkout root.
		// Adding, removing or reordering folders (or granting trust) can change which repository
		// that is, so drop the cached analysis rather than keep showing the previous one.
		context.subscriptions.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.serverMemories.invalidateServerMemoriesCache()),
			vscode.workspace.onDidGrantWorkspaceTrust(() => this.serverMemories.invalidateServerMemoriesCache()),
		);
		context.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('aiEngineeringFluency.display')) { this.refreshOpenPanelsForSettingChange(); }
				// Budget/alert settings change the status bar text, color and tooltip (issue #2804)
				if (e.affectsConfiguration('aiEngineeringFluency.budget') || e.affectsConfiguration('aiEngineeringFluency.alerts')) { this.refreshOpenPanelsForSettingChange(); }
				// Repointing the Enterprise host changes *which identity's* data the activity caches
				// describe, exactly as switching accounts does — but it arrives as a setting change,
				// not an auth event, and the auth listener filters out events from the old provider
				// once the provider ID changes. Without this, an open Usage Analysis panel keeps
				// showing the previous host's private repository and task rows until it is reloaded:
				// the scope helper only redirects later *reads*.
				if (e.affectsConfiguration('github-enterprise.uri')) {
					void this.githubActivity._queueGitHubIdentityTransition(
						() => this.githubActivity._discardInMemoryGitHubActivity('the GitHub Enterprise host changed'),
					);
				}
				// Without this the opt-out only takes effect on the next periodic refresh, so a
				// user who switches it off keeps looking at the card they just disabled.
				if (e.affectsConfiguration('aiEngineeringFluency.serverMemories')) { this.serverMemories.invalidateServerMemoriesCache(); }
				if (e.affectsConfiguration('aiEngineeringFluency.backend')) {
					// A multi-key save defers this until its last write, so no sync ever runs
					// against a half-applied configuration (see settingsBatch.ts).
					const onBackendSettingsChanged = () => this.onBackendSettingsChanged();
					if (!deferWhileApplyingSettings(onBackendSettingsChanged)) { onBackendSettingsChanged(); }
				}
			})
		);
	}

	/** Restarts the sync timer and forces a sync after backend settings changed. */
	private onBackendSettingsChanged(): void {
		this.refresher.startBackendSyncAfterInitialAnalysis();
		const backend = this.backend;
		if (backend && typeof backend.syncToBackendStore === 'function') {
			void (async () => {
				try {
					await backend.syncToBackendStore(true);
					if (this.panels.diagnostics) { this.diagnosticsPanel.loadDiagnosticDataInBackground(this.panels.diagnostics); }
				} catch (err: unknown) {
					this.warn('Backend sync after settings change failed: ' + err);
				}
			})();
		}
		if (this.panels.diagnostics) { this.diagnosticsPanel.loadDiagnosticDataInBackground(this.panels.diagnostics); }
	}

	private scheduleInitialUpdate(): void {
		this.log('🚀 Starting token usage analysis...');
		// Paint real numbers from the on-disk cache immediately, before the real
		// discover→parse pass (below) even starts. No filesystem discovery, no
		// fs.stat, no parsing — just the cache already loaded into memory — so a
		// cold boot shows a real status bar within a second or two instead of
		// blank/zero for however long the full scan takes. See issue #2018 fix #2.
		void busy.track('first paint from the cache', () => this.refresher.renderInstantStatsFromCache());
		// Use a longer delay (3 s) so that:
		// 1. VS Code and other extensions finish their own startup work first.
		// 2. On macOS, the TCC privacy framework has time to resolve any first-time
		//    folder-access permissions before our synchronous filesystem scan begins.
		//    Without this delay the sync fs calls block the shared extension-host
		//    event loop and make VS Code appear frozen.
		// Previously a "wait for Copilot ready" gate provided a similar natural delay;
		// this explicit wait restores that behaviour for users who do not have Copilot.
		setTimeout(async () => {
			try {
				await this.refresher.updateTokenStats();
				this.refresher.startBackendSyncAfterInitialAnalysis();
				await this.startupNotices.checkAndShowOnboarding();
				await this.startupNotices.showFluencyScoreNewsBanner();
				await this.startupNotices.showEfficiencyTabNewsBanner();
				await this.startupNotices.showUnknownMcpToolsBanner();
				await this.navigation.showWhatsNewNotification();
			} catch (error) {
				this.error('Error in initial update:', error);
			}
		}, 3000);
	}

	/**
	 * Mirrors SessionDiscovery.tryGetSampleDataFiles()'s effective-sample-dir check — precedence,
	 * empty-string handling, AND the directory (not just existence) gate:
	 *
	 * - Precedence: `sampleDataDirectoryOverride?.() ?? configured`. The override function
	 *   (`() => this.localRegressionSampleDataDir`) is always defined once constructed, so `??`
	 *   only ever falls through to the config setting while the override itself has never been
	 *   set (`undefined`) — NOT whenever it happens to be falsy. runLocalViewRegression() sets it
	 *   to `''` (not undefined) while it deliberately tries real discovery first; treating `''` as
	 *   "no override, fall back to config" (a plain truthy check) disagrees with that and would
	 *   wrongly suppress the cache-only paint/seeding during that phase whenever the user also
	 *   happens to have a `sampleDataDirectory` setting configured for something else.
	 * - tryGetSampleDataFiles() returns `undefined` (falls back to real adapter discovery) for a
	 *   configured-but-missing/stale directory, or one whose `readdir()` fails (e.g. it names a
	 *   file, not a directory) — an existence-only check disagrees with both and would wrongly
	 *   suppress the cache-only instant paint/seeding on an otherwise normal warm boot.
	 *
	 * In sample mode SessionDiscovery bypasses every adapter and returns only the fixture's files
	 * — callers that read the real on-disk cache directly must not mix real user sessions into
	 * what is meant to be a clean, deterministic fixture run.
	 */
	isSampleDataModeActive(): boolean {
		const overrideValue = this.viewRegression.localRegressionSampleDataDir;
		const sampleDir = overrideValue !== undefined ? overrideValue : readUserLevelSetting<string | undefined>(vscode.workspace.getConfiguration('aiEngineeringFluency'), 'sampleDataDirectory', undefined);
		if (!sampleDir || sampleDir.trim().length === 0) { return false; }
		try {
			return fs.statSync(sampleDir.trim()).isDirectory();
		} catch {
			return false;
		}
	}

	/**
	 * Send a loading-screen message to every panel waiting on this same
	 * updateTokenStats()/_runRefreshCore() run.
	 *
	 * Deliberately narrow to `_refreshLoadingPanels`, not every open loading screen: the
	 * script renders each message over the whole screen — subtitle, file counters, parse
	 * checklist and editor pills, not just the bar — so broadcasting to a panel waiting on a
	 * *different* operation would show that operation's counts and labels as if they were its
	 * own. `_refreshLoadingPanels` only ever holds panels (Details, Environmental) that awaited
	 * this exact call chain, so broadcasting to all of them is safe. Every other loading screen
	 * (Efficiency's own build, Log Viewer/Maturity's independent loads) sends to itself instead;
	 * see `efficiencyLoadingSink()`.
	 */
	sendLoadingPanelMessage(msg: object): void {
		for (const panel of this._refreshLoadingPanels) {
			void panel.webview.postMessage(msg);
		}
	}

	async computeAndUploadFluencyScore(silent: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<void> {
		const freshMaturityData = (!silent || this.panels.maturity)
			? await busy.track('fluency scoring', () => this.calculateMaturityScores(false, preloaded, originGeneration))
			: undefined;
		if (!this.refresher.mayPublishAt(originGeneration)) { return; }
		if (this.panels.maturity && !silent && freshMaturityData) {
			this.panels.maturity.webview.html = this.maturityPanel.getMaturityHtml(this.panels.maturity.webview, { ...freshMaturityData, shareCard: buildShareCardData(this.currentDetailedStats) });
		}
		if (!this.backend) { return; }
		const settings = this.backend.getSettings();
		// Skip the score computation when the service would refuse the upload anyway.
		if (!settings.sharingServerEnabled || !settings.sharingServerEndpointUrl || settings.sharingProfile === 'off') { return; }
		const maturityData = await (freshMaturityData ?? this.calculateMaturityScores(false, preloaded, originGeneration));
		const scorePayload = buildFluencyScorePayload(maturityData);
		// Gated on the way in, not ordered on the way out: this upload is detached, so two of them
		// can still land out of order and leave the server holding the older score. Making that
		// safe needs the server to reject an older version, which is not this PR's to change.
		if (!this.refresher.mayPublishAt(originGeneration)) { return; }
		void (async () => {
			try { await this.backend!.uploadFluencyScoreToSharingServer(settings, scorePayload); }
			catch (err: unknown) { this.warn(`Failed to upload fluency score to sharing server: ${err}`); }
		})();
	}

	private formatDateKey(date: Date): string {
		return toLocalDayKey(date);
	}

	/**
	 * Formats a token count using K/M suffixes for compact display (e.g. 1,500 → 1.5K, 1,200,000 → 1.2M).
	 * Falls back to full locale number when the compact numbers setting is disabled.
	 */
	formatCompact(value: number): string {
		if (!this.getCompactNumbersSetting()) {
			return value.toLocaleString();
		}
		return new Intl.NumberFormat(undefined, {
			notation: 'compact',
			maximumFractionDigits: 1
		}).format(value);
	}

	getCompactNumbersSetting(): boolean {
		return vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('display.compactNumbers', true);
	}

	/**
	 * The localization dictionary every webview panel receives in its payload.
	 *
	 * Delegates to {@link buildWebviewLocalization}, which the desktop, JetBrains
	 * and Visual Studio hosts call too — they ship the same bundles and each has
	 * to supply this itself. This used to be a 147-entry literal here plus six
	 * helper methods that existed only to keep it under `max-lines-per-function`.
	 * See docs/adr/LOCALIZATION-ARCHITECTURE.md (S2).
	 */
	getWebviewLocalization(): Record<string, string> {
		return {
			...buildWebviewLocalization(l10nT),
			// Kept for the JetBrains and Visual Studio hosts, which receive the
			// dictionary as a prebuilt JSON sidecar and so have nowhere else to put
			// the language. The `language` field below always wins where it exists.
			'__language__': resolvedLocale(vscode.env.language),
		};
	}

	/**
	 * The locale-related fields every webview payload carries.
	 *
	 * Two, not one, because they answer different questions: `language` decides
	 * *which strings*, `locale` decides *how numbers and dates are written*. A
	 * German developer on an English VS Code wants `1.234,56` with English UI,
	 * so collapsing them would be a regression. See
	 * docs/adr/LOCALIZATION-ARCHITECTURE.md (S4).
	 *
	 * `language` is the resolved locale, not the raw display language, so English
	 * text is never labelled `lang="fr"` on a locale we ship no bundle for.
	 */
	getWebviewLocaleFields(): { localization: Record<string, string>; language: string } {
		return {
			localization: this.getWebviewLocalization(),
			language: resolvedLocale(vscode.env.language),
		};
	}

	getUse24HourTimeSetting(): boolean {
		return vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('display.use24HourTime', true);
	}

	getHideAutomaticToolCallsSetting(): boolean {
		return vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('display.hideAutomaticToolCalls', true);
	}

	refreshOpenPanelsForSettingChange(): void {
		const stats = this.currentDetailedStats;
		if (!stats) { return; }
		// Refresh status bar text and background color (respects new display settings)
		this.statusBar.setStatusBarText(this.statusBar.buildStatusBarText(stats));
		if (this.statsLoading.active) { this.statusBar.showStatusBarSpinner(); }
		this.statusBar.updateStatusBarBackgroundColor(stats);
		this.statusBar.statusBarItem.tooltip = this.statusBar.buildTooltipMarkdown(stats);
		if (this.panels.details) {
			this.panels.details.webview.html = this.detailsPanel.getDetailsHtml(this.panels.details.webview, stats);
		}
		if (this.panels.environmental) {
			this.panels.environmental.webview.html = this.environmentalPanel.getEnvironmentalHtml(this.panels.environmental.webview, stats);
		}
		if (this.panels.chart && (this.currentFullDailyStats || this.currentDailyStats)) {
			this.panels.chart.webview.html = this.chartPanel.getChartHtml(this.panels.chart.webview, this.currentFullDailyStats ?? this.currentDailyStats!);
		}
		const usageForPanel = this.currentUsageAnalysisStats;
		if (this.panels.analysis && usageForPanel) {
			void this.panels.analysis.webview.postMessage({ command: 'updateStats', data: this.usageAnalysisPanel._buildAnalysisUpdateData(usageForPanel) });
		}
	}

	async openMcpJson(): Promise<void> {
		const fs = require('fs') as typeof import('fs');
		const path = require('path') as typeof import('path');
		const os = require('os') as typeof import('os');

		// Collect all candidate paths (workspace + user-level), keeping only those that exist.
		const folderPaths = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
		const candidates: { label: string; fsPath: string }[] = [];

		const workspaceCandidates = folderPaths.flatMap(folder => [
			{ label: '.vscode/mcp.json', fsPath: path.join(folder, '.vscode', 'mcp.json') },
			{ label: '.mcp.json (repo root)', fsPath: path.join(folder, '.mcp.json') },
			{ label: '.vs/mcp.json', fsPath: path.join(folder, '.vs', 'mcp.json') },
			{ label: '.cursor/mcp.json', fsPath: path.join(folder, '.cursor', 'mcp.json') },
		]);
		const home = process.env.USERPROFILE ?? process.env.HOME ?? os.homedir();
		const userCandidate = { label: `~/.mcp.json (user-global)`, fsPath: path.join(home, '.mcp.json') };

		for (const c of [...workspaceCandidates, userCandidate]) {
			if (fs.existsSync(c.fsPath)) {
				candidates.push(c);
			}
		}

		if (candidates.length === 0) {
			// No files exist — offer to create one
			const target = folderPaths.length > 0
				? path.join(folderPaths[0], '.vscode', 'mcp.json')
				: path.join(home, '.mcp.json');
			const choice = await vscode.window.showInformationMessage(
				`No mcp.json files found. Create ${target}?`,
				'Create', 'Cancel',
			);
			if (choice !== 'Create') { return; }
			const dir = path.dirname(target);
			if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
			fs.writeFileSync(target, JSON.stringify({ servers: {} }, null, 2));
			await vscode.window.showTextDocument(vscode.Uri.file(target));
			return;
		}

		if (candidates.length === 1) {
			await vscode.window.showTextDocument(vscode.Uri.file(candidates[0].fsPath));
			return;
		}

		// Multiple files — show a quick pick
		const items: (vscode.QuickPickItem & { fsPath: string })[] = candidates.map(c => ({
			label: c.label,
			description: c.fsPath,
			fsPath: c.fsPath,
		}));
		const picked = await vscode.window.showQuickPick(items, {
			title: 'Open MCP config file',
			placeHolder: 'Select which mcp.json to open',
		});
		if (picked) {
			await vscode.window.showTextDocument(vscode.Uri.file(picked.fsPath));
		}
	}

	/**
	 * Analyze contentReferences from session log data to track specific file attachments.
	 * Looks for kind: "reference" entries and tracks by kind, path patterns.
	 * Also increments specific category counters like refs.file when appropriate.
	 */

	/**
	 * Analyze variableData to track prompt file attachments and other variable-based context.
	 * This captures automatic attachments like copilot-instructions.md via variable system.
	 */

































	// Cached versions of session file reading methods
	/**
	 * `priority: 'high'` is for a view the user is waiting on (Wrapped): its parses go ahead of the
	 * background scans' queued ones in the worker pool, see AnalysisPriority.
	 */
	public async getSessionFileDataCached(sessionFilePath: string, mtime: number, fileSize: number, priority: AnalysisPriority = 'normal'): Promise<SessionFileCache> {
		const cached = this.getCachedSessionData(sessionFilePath);
		if (isFullCacheHit(cached, mtime, fileSize)) {
			if (cached.debugLogInputTokens === undefined && !cached.debugLogChecked) {
				const supplemented = await this.supplementCachedSessionWithDebugLog(cached, sessionFilePath, fileSize, priority);
				if (supplemented) { return supplemented; }
			}
			this._cacheHits++;
			return cached;
		}

		this._cacheMisses++;
		// The pool shares a parse already under way for this file version (another view's walk) instead of queueing a second one.
		const sessionData = await this.analyzeSessionFileOffHostThread(sessionFilePath, mtime, fileSize, cached, priority);
		// Re-read: a concurrent details parse may have written a placeholder while we analyzed.
		const toStore = resolveFullResultAgainstCurrent(sessionData, this.getCachedSessionData(sessionFilePath));
		this.setCachedSessionData(sessionFilePath, toStore, fileSize);
		return toStore;
	}

	/**
	 * Parses a session file into a fresh cache entry. Windsurf's virtual sessions come from a
	 * host-only gRPC client, so they stay in-process; everything else goes to a worker thread.
	 */
	/**
	 * What this window's discovery learned about a Copilot CLI session (Scout / desktop app). The workers never run
	 * discovery, so it travels with the request; see CopilotCliSessionKind.
	 */
	private copilotCliKindsFor(sessionFile: string): Array<'scout' | 'app' | 'jetbrains'> {
		const adapter = this.ecosystems.find((eco) => eco.id === 'copilotcli') as CopilotCliAdapter | undefined;
		return adapter?.getSessionKinds?.(sessionFile) ?? [];
	}

	private analyzeSessionFileOffHostThread(sessionFilePath: string, mtime: number, fileSize: number, previous: SessionFileCache | undefined, priority: AnalysisPriority = 'normal'): Promise<SessionFileCache> {
		const inProcess = () => _analyzeSessionFile(this.analyzerDeps, sessionFilePath, mtime, fileSize, previous);
		if (this.windsurf.isWindsurfSessionFile(sessionFilePath)) { return inProcess(); }
		const kinds = this.copilotCliKindsFor(sessionFilePath);
		return this.runOffHostThread((pool) => pool.analyze(sessionFilePath, mtime, fileSize, previous?.repository, kinds, priority), inProcess);
	}

	private async supplementCachedSessionWithDebugLog(cached: SessionFileCache, sessionFilePath: string, fileSize: number, priority: AnalysisPriority = 'normal'): Promise<SessionFileCache | null> {
		const supplemented = await this.runOffHostThread((pool) => pool.supplement(cached, sessionFilePath, priority), () => _supplementCacheWithDebugLog(cached, sessionFilePath));
		if (!supplemented) {
			// No usable debug log: remember that so the lookup is not repeated for this entry.
			this.setCachedSessionData(sessionFilePath, { ...cached, debugLogChecked: true as const }, fileSize);
			this._cacheHits++;
			return null;
		}
		this.setCachedSessionData(sessionFilePath, supplemented, fileSize);
		this._cacheHits++;
		return supplemented;
	}

	/** Interaction count + token estimate for content the caller already read; parsed off the host thread. */
	quickAnalyzeSessionContent(sessionFile: string, content: string, mtimeMs: number, size: number) {
		return this.runOffHostThread(
			(pool) => pool.quickAnalyze(sessionFile, content, mtimeMs, size),
			() => _quickAnalyzeSessionContent(this.analyzerDeps, sessionFile, content),
		);
	}

	async getUsageAnalysisFromSessionCached(sessionFile: string, mtime: number, fileSize: number): Promise<SessionUsageAnalysis> {
		const sessionData = await this.getSessionFileDataCached(sessionFile, mtime, fileSize);
		const analysis = sessionData.usageAnalysis || this.usageStats.buildDefaultSessionAnalysis();

		// Ensure modelSwitching field exists for backward compatibility with old cache
		if (!analysis.modelSwitching) {
			analysis.modelSwitching = {
				uniqueModels: [],
				modelCount: 0,
				switchCount: 0,
				autoSessions: 0,
				foundryWindowsSessions: 0,
				unknownProviderSessions: 0,
				selectedModelExtensions: [],
				unknownProviderModels: [],
				tiers: { standard: [], premium: [], unknown: [] },
				hasMixedTiers: false,
				standardRequests: 0,
				premiumRequests: 0,
				unknownRequests: 0,
				totalRequests: 0,
				costBuckets: { low: [], medium: [], high: [], unknown: [] },
				hasMixedCosts: false,
				lowCostRequests: 0,
				mediumCostRequests: 0,
				highCostRequests: 0
			};
		} else {
			analysis.modelSwitching.costBuckets ??= { low: [], medium: [], high: [], unknown: [] };
			analysis.modelSwitching.hasMixedCosts ??= false;
			analysis.modelSwitching.lowCostRequests ??= 0;
			analysis.modelSwitching.mediumCostRequests ??= 0;
			analysis.modelSwitching.highCostRequests ??= 0;
			analysis.modelSwitching.autoSessions ??= 0;
			analysis.modelSwitching.foundryWindowsSessions ??= 0;
			analysis.modelSwitching.unknownProviderSessions ??= 0;
			analysis.modelSwitching.selectedModelExtensions ??= [];
			analysis.modelSwitching.unknownProviderModels ??= [];
		}
		if (!analysis.taskClassification) { analysis.taskClassification = createEmptyTaskClassificationResult(); }

		return analysis;
	}

	/**
	 * Add editor root and name information to session file details.
	 * Enriches the details object with editorRoot and editorName properties.
	 * When an adapter provides a session-specific name (e.g. "MS Scout (Copilot CLI)"
	 * instead of "Copilot CLI"), editorSource is also updated so diagnostics tiles
	 * and chart views group Scout sessions separately.
	 */
	enrichDetailsWithEditorInfo(sessionFile: string, details: SessionFileDetails): void {
		const eco = this.findEcosystem(sessionFile);
		if (eco) {
			details.editorRoot = eco.getEditorRoot(sessionFile);
			const specificName = getEcosystemDisplayName(eco, sessionFile);
			details.editorName = specificName;
			// When the adapter returns a more specific name than its static displayName,
			// propagate it to editorSource so tiles and charts group correctly.
			if (specificName !== eco.displayName) {
				details.editorSource = specificName;
			}
			return;
		}
		// File not handled by any adapter — check if a discoverable adapter labels it
		// (e.g. events.jsonl files discovered by CopilotCliAdapter for Scout sessions).
		const discoveredLabel = this._resolveEditorLabel(sessionFile);
		if (discoveredLabel) {
			details.editorName = discoveredLabel;
			details.editorSource = discoveredLabel;
			return;
		}
		if (this.windsurf.isWindsurfSessionFile(sessionFile)) {
			details.editorName = this.windsurf.getFamilyEditorName(sessionFile);
			return;
		}
		try {
			const parts = sessionFile.split(/[/\\]/);
			const userIdx = parts.findIndex(p => p.toLowerCase() === 'user');
			if (userIdx > 0) {
				details.editorRoot = parts.slice(0, userIdx).join(require('path').sep);
			} else {
				details.editorRoot = require('path').dirname(sessionFile);
			}
			details.editorName = this.getEditorNameFromRoot(details.editorRoot || '');
		} catch (e) {
			details.editorRoot = require('path').dirname(sessionFile);
			details.editorName = this.getEditorNameFromRoot(details.editorRoot || '');
		}
	}

	/**
	 * Reconstruct SessionFileDetails from cached data without reading the file.
	 * Returns undefined if cache is not valid or doesn't have all required data.
	 */
	async getSessionFileDetailsFromCache(sessionFile: string, stat: fs.Stats): Promise<SessionFileDetails | undefined> {
		const cached = this.getCachedSessionData(sessionFile);

		// Validate cache against file stats
		if (!cached || cached.mtime !== stat.mtime.getTime() || cached.size !== stat.size) {
			return undefined;
		}

		// Check if cache has the required fields (for backward compatibility with old cache)
		if (!cached.usageAnalysis?.contextReferences || typeof cached.interactions !== 'number' || cached.interactions < 0) {
			return undefined;
		}

		// Cache entries written before repository extraction was attempted need one full
		// re-parse to backfill the field. Key this off `repositoryResolved`, NOT off
		// `repository === undefined` — the latter is also the correct, permanent value for
		// sessions that genuinely have no resolvable repository, and treating it as "needs
		// reparse" forced a full re-parse (including costly JSONL delta reconstruction and
		// ecosystem adapter calls) on every single Diagnostics reload, forever, for any
		// repo-less .jsonl session.
		if (sessionFile.endsWith('.jsonl') && !cached.repositoryResolved) {
			return undefined;
		}

		// Use the cached lastInteraction from session content directly.
		// Do NOT fall back to file mtime here: mtime is updated whenever VS Code writes the
		// session file (e.g. finalising a session just after midnight), which would shift
		// yesterday's sessions into "today". Only use mtime when no content timestamp exists.
		const lastInteraction: string | null = cached.lastInteraction || stat.mtime.toISOString();

		// Reconstruct SessionFileDetails from cache.
		// Prefer actualTokens (real API count) when available; fall back to estimated tokens.
		const details: SessionFileDetails = {
			file: sessionFile,
			size: cached.size || stat.size,
			modified: stat.mtime.toISOString(),
			interactions: cached.interactions,
			tokens: cached.actualTokens || cached.tokens || 0,
			contextReferences: cached.usageAnalysis.contextReferences,
			firstInteraction: cached.firstInteraction || null,
			lastInteraction: lastInteraction,
			editorSource: this.detectEditorSource(sessionFile),
			title: cached.title,
			repository: cached.repository,
			workspacePath: cached.workspaceFolderPath,
			subAgentCalls: cached.subAgentCalls,
			...(cached.modelUsage && Object.keys(cached.modelUsage).length > 0 ? { modelUsage: cached.modelUsage } : {}),
		};

		// Add editor root and name
		this.enrichDetailsWithEditorInfo(sessionFile, details);

		return details;
	}

	/**
	 * Update or create cache entry with session file details.
	 * Merges new detail fields with existing cached data if available.
	 * @param tokenResult - Fresh token data from eco.getTokens(); when provided, takes
	 *   precedence over any cached token values so eco-session diagnostics always show
	 *   the correct (actual-API) count rather than a stale or zero value.
	 * @param modelUsage - Fresh per-model usage data (from eco.getModelUsage() or the
	 *   shared getModelUsageFromSession()); when provided, takes precedence over any
	 *   cached value. Without this, per-model attribution silently stayed empty forever
	 *   for any session never separately touched by the Usage/Charts analysis pipeline
	 *   (the only other code path that computes it) — this is what caused the Model
	 *   Usage diagnostics tab to show data for only a handful of editors.
	 */
	/** Resolve the sub-agent call count for a cache update: fresh count from just-parsed details, else the previously cached value. */
	private resolveSubAgentCallsForCacheUpdate(details: SessionFileDetails, existingCache: SessionFileCache | undefined): number {
		return details.toolCalls ? countDelegationToolCalls(details.toolCalls.byTool) : (existingCache?.subAgentCalls ?? 0);
	}

	private async updateCacheWithSessionDetails(
		sessionFile: string,
		stat: fs.Stats,
		details: SessionFileDetails,
		tokenResult?: { tokens: number; thinkingTokens: number; actualTokens: number },
		modelUsage?: ModelUsage
	): Promise<void> {
		// Only inherit from an entry that still matches the file: a stale full entry would otherwise
		// be re-stamped with the new mtime/size (unmarked) and then served as a fresh hit.
		const cachedEntry = this.getCachedSessionData(sessionFile);
		const existingCache = cachedEntry && cachedEntry.mtime === stat.mtime.getTime() && cachedEntry.size === stat.size ? cachedEntry : undefined;
		const resolved = this.resolveTokensForCacheUpdate(tokenResult, existingCache);
		details.tokens = resolved.actualTokens || resolved.tokens || 0;
		const resolvedModelUsage = modelUsage && Object.keys(modelUsage).length > 0 ? modelUsage : (existingCache?.modelUsage || {});
		if (Object.keys(resolvedModelUsage).length > 0) { details.modelUsage = resolvedModelUsage; }
		// Prefer a fresh count from the just-parsed details; otherwise keep the cached value.
		const subAgentCalls = this.resolveSubAgentCallsForCacheUpdate(details, existingCache);
		if (subAgentCalls > 0) { details.subAgentCalls = subAgentCalls; }

		const cacheEntry: SessionFileCache = {
			tokens: resolved.tokens,
			interactions: details.interactions,
			modelUsage: resolvedModelUsage,
			mtime: stat.mtime.getTime(),
			size: stat.size,
			// Placeholder (default usage analysis) when no existing full entry backs this one, even with a token result; keeps
			// getSessionFileDataCached() from serving it as a hit. See detailsOnlyCache.ts.
			...(isDetailsOnlyPlaceholder(existingCache) ? { detailsOnly: true as const } : {}),
			actualTokens: resolved.actualTokens,
			thinkingTokens: resolved.thinkingTokens,
			...(resolved.cacheReadTokens ? { cacheReadTokens: resolved.cacheReadTokens } : {}),
			dailyRollups: existingCache?.dailyRollups,
			...this.preserveExistingDebugLogFields(existingCache),
			...this.preserveExistingLocFields(existingCache),
			usageAnalysis: existingCache?.usageAnalysis || this.buildDefaultUsageAnalysis(),
			taskCategory: existingCache?.taskCategory,
			taskCategoryShares: existingCache?.taskCategoryShares,
			firstInteraction: details.firstInteraction,
			lastInteraction: details.lastInteraction,
			title: details.title,
			repository: details.repository,
			// This function only runs after a full parse, which always attempts repository
			// extraction — so `repository` above is the definitive result (possibly undefined
			// because none was found), not "not yet checked". See SessionFileCache.repositoryResolved.
			repositoryResolved: true,
			workspaceFolderPath: this.resolveCachedWorkspacePath(details, existingCache),
			...(subAgentCalls > 0 ? { subAgentCalls } : {}),
		};

		cacheEntry.usageAnalysis!.contextReferences = details.contextReferences;
		this.setCachedSessionData(sessionFile, cacheEntry, stat.size);
	}

	/** Resolve the session's local workspace path for caching, preferring fresh details over the cached value. */
	private resolveCachedWorkspacePath(details: SessionFileDetails, existingCache: SessionFileCache | undefined): string | undefined {
		return details.workspacePath ?? existingCache?.workspaceFolderPath;
	}

	private resolveTokensForCacheUpdate(tokenResult: { tokens: number; thinkingTokens: number; actualTokens: number } | undefined, existingCache: SessionFileCache | undefined): { tokens: number; actualTokens: number | undefined; thinkingTokens: number | undefined; cacheReadTokens: number | undefined } {
		return {
			actualTokens: tokenResult?.actualTokens ?? existingCache?.actualTokens,
			tokens: tokenResult?.tokens ?? existingCache?.tokens ?? 0,
			thinkingTokens: tokenResult?.thinkingTokens ?? existingCache?.thinkingTokens,
			cacheReadTokens: (tokenResult as any)?.cacheReadTokens ?? existingCache?.cacheReadTokens,
		};
	}

	private preserveExistingDebugLogFields(existingCache: SessionFileCache | undefined): Partial<SessionFileCache> {
		return {
			...(existingCache?.modelTurns !== undefined ? { modelTurns: existingCache.modelTurns } : {}),
			...(existingCache?.debugLogInputTokens !== undefined ? { debugLogInputTokens: existingCache.debugLogInputTokens } : {}),
			...(existingCache?.debugLogOutputTokens !== undefined ? { debugLogOutputTokens: existingCache.debugLogOutputTokens } : {}),
			...(existingCache?.debugLogChecked ? { debugLogChecked: true as const } : {}),
		};
	}

	private preserveExistingLocFields(existingCache: SessionFileCache | undefined): Partial<SessionFileCache> {
		return {
			...(existingCache?.linesAdded !== undefined ? { linesAdded: existingCache.linesAdded } : {}),
			...(existingCache?.linesRemoved !== undefined ? { linesRemoved: existingCache.linesRemoved } : {}),
			...(existingCache?.languageUsage !== undefined ? { languageUsage: existingCache.languageUsage } : {}),
		};
	}

	private buildDefaultUsageAnalysis(): SessionUsageAnalysis {
		return {
			toolCalls: { total: 0, byTool: {} },
			modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
			contextReferences: {
				file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0,
				workspace: 0, terminal: 0, vscode: 0,
				terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0,
				outputPanel: 0, problemsPanel: 0, pullRequest: 0,
				byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {}
			},
			mcpTools: { total: 0, byServer: {}, byTool: {} },
			taskClassification: createEmptyTaskClassificationResult(),
			modelSwitching: { uniqueModels: [], modelCount: 0, switchCount: 0, autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0, selectedModelExtensions: [], unknownProviderModels: [], tiers: { standard: [], premium: [], unknown: [] }, hasMixedTiers: false, standardRequests: 0, premiumRequests: 0, unknownRequests: 0, totalRequests: 0, costBuckets: { low: [], medium: [], high: [], unknown: [] }, hasMixedCosts: false, lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0 }
		};
	}

	/**
	 * Get detailed session file information for diagnostics view.
	 * Analyzes session files to extract interactions, context references, and timestamps.
	 * Uses cached data when available to avoid re-reading files.
	 */
	async getSessionFileDetails(sessionFile: string, existingStat?: fs.Stats): Promise<SessionFileDetails> {
		const stat = existingStat ?? await this.statSessionFile(sessionFile);

		const cachedDetails = await this.getSessionFileDetailsFromCache(sessionFile, stat);
		if (cachedDetails) {
			this._cacheHits++;
			return cachedDetails;
		}

		this._cacheMisses++;

		const details: SessionFileDetails = {
			file: sessionFile, size: stat.size, modified: stat.mtime.toISOString(), interactions: 0,
			contextReferences: { file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0, terminalLastCommand: 0, terminalSelection: 0, clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0, byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {} },
			firstInteraction: null, lastInteraction: null, editorSource: this.detectEditorSource(sessionFile)
		};

		this.enrichDetailsWithEditorInfo(sessionFile, details);

		// Windsurf virtual sessions — resolve via API or .pb file metadata. That client is
		// host-only, so they are the one kind of session that cannot be parsed on a worker.
		if (!this.findEcosystem(sessionFile) && this.windsurf.isWindsurfSessionFile(sessionFile)) {
			return this.processWindsurfSessionDetails(sessionFile, stat, details);
		}

		// Reading and parsing the file is the expensive part, so it runs off the host thread; only
		// the cache write (which owns host state) happens here.
		const result = await this.runOffHostThread(
			(pool) => pool.computeDetails(sessionFile, stat.mtime.getTime(), stat.size, details, this.copilotCliKindsFor(sessionFile)),
			() => _computeSessionFileDetails(this.analyzerDeps, sessionFile, stat, details),
		);
		if (result.cacheUpdate) {
			await this.updateCacheWithSessionDetails(sessionFile, stat, result.details, result.cacheUpdate.tokenResult, result.cacheUpdate.modelUsage);
		}
		return result.details;
	}

	private async processWindsurfSessionDetails(sessionFile: string, stat: fs.Stats, details: SessionFileDetails): Promise<SessionFileDetails> {
		const session = await this.windsurf.resolveSession(sessionFile);
		if (session) {
			details.title = session.title;
			details.interactions = session.interactions;
			// editorSource/editorName come from the resolved session, which already
			// attributes to Windsurf or Devin correctly (see WindsurfDataAccess.resolveSession).
			details.editorSource = session.editorSource;
			details.editorName = session.editorName;
			details.firstInteraction = session.firstInteraction ?? stat.mtime.toISOString();
			details.lastInteraction = session.lastInteraction ?? stat.mtime.toISOString();
		}
		await this.updateCacheWithSessionDetails(sessionFile, stat, details);
		return details;
	}













	/**
	 * Detect which editor the session file belongs to based on its path.
	 * When an adapter provides a more specific per-session name (e.g. "MS Scout (Copilot CLI)"),
	 * that name is returned instead of the generic path-derived one.
	 */
	detectEditorSource(filePath: string): string {
		return this._resolveEditorLabel(filePath) ??
			_detectEditorSource(filePath, (p) => this.findEcosystem(p)?.id === 'opencode');
	}

	public calculateEstimatedCost(modelUsage: ModelUsage, pricingSource: 'provider' | 'copilot' = 'provider'): number {
		return _calculateEstimatedCost(modelUsage, this.modelPricing, pricingSource);
	}














	private estimateTokensFromJsonlSession(fileContent: string, exactUsage?: Awaited<ReturnType<typeof getCopilotCliExactUsage>>): { tokens: number; thinkingTokens: number; actualTokens: number; cacheReadTokens: number; copilotNanoAiu: number; truncationCount?: number; messagesRemovedByTruncation?: number; compactionCount?: number; maxRequestInputTokens?: number; contextTier?: string } {
		return _estimateTokensFromJsonlSession(fileContent, exactUsage);
	}

	extractPerRequestUsageFromRawLines(lines: string[]): Map<number, { promptTokens: number; outputTokens: number }> {
		return _extractPerRequestUsageFromRawLines(lines);
	}








	public getModelFromRequest(request: any): string {
		return _getModelFromRequest(request, this.modelPricing);
	}

	isJsonlContent(content: string): boolean {
		return _isJsonlContent(content);
	}

	isUuidPointerFile(content: string): boolean {
		return _isUuidPointerFile(content);
	}

	private applyDelta(state: any, delta: any): any {
		return _applyDelta(state, delta);
	}


	public estimateTokensFromText(text: string, model: string = 'gpt-4'): number {
		return _estimateTokensFromText(text, model, this.tokenEstimators);
	}

	/**
	 * Failure state for a panel that was showing the loading screen when updateTokenStats()
	 * returned no data. _runUpdateTokenStats() already caught the error and reported it via the
	 * status bar, but nothing else tells an open panel — without this, a panel left registered in
	 * _refreshLoadingPanels through the whole compute phase would otherwise be stuck showing a
	 * frozen "Building Activity Index" screen forever, since nothing will ever replace it.
	 * Reuses existing l10n strings rather than adding new ones purely for this fallback.
	 */
	getRefreshFailedHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			<title>${l10n.t('aiEngineeringFluency')}</title>
		</head>
		<body style="font-family:var(--vscode-font-family);padding:24px;color:var(--vscode-foreground);">
			<h2 style="margin:0 0 8px;">${l10n.t('statusBar.errorTooltip')}</h2>
			<button id="retry" style="padding:6px 14px;cursor:pointer;border:none;border-radius:2px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);">${l10n.t('efficiency.error.retry')}</button>
			<script nonce="${nonce}">
				const vscodeApi = acquireVsCodeApi();
				document.getElementById('retry').addEventListener('click', () => vscodeApi.postMessage({ command: 'retryRefresh' }));
			</script>
		</body>
		</html>`;
	}

	/**
	 * Resolves every panel still registered in _refreshLoadingPanels with the failure state,
	 * for a refresh that genuinely threw (see this method's call site in _runUpdateTokenStats()).
	 *
	 * A panel can be sitting in this set for one of two reasons: its own showDetails()/
	 * showEnvironmental() call is still awaiting this exact run, or an earlier run that produced
	 * it was superseded and deliberately left the panel registered for *this* replacement to
	 * resolve (see isRefreshSuperseded() call sites in showDetails()/showEnvironmental()) —
	 * either way, this run failing outright means nothing else is coming to rescue it.
	 */
	resolveStuckLoadingPanelsAsFailed(): void {
		try {
			for (const panel of this._refreshLoadingPanels) {
				try {
					panel.webview.html = this.getRefreshFailedHtml(panel.webview);
				} catch (err) {
					this.error('❌ Failed to resolve stuck loading panel with failure HTML', err);
				}
				if (this.panels.details === panel) { this.detailsPanel._detailsPanelIsLoading = false; }
			}
		} finally {
			this._refreshLoadingPanels.clear();
		}
	}

	// ── Maturity / Fluency Score ───────────────────────────────────────

	/**
	 * Calculate maturity scores across 6 categories using last 30 days of usage data.
	 * Each category is scored 1-4 based on threshold rules.
	 * Overall stage = median of the 6 category scores.
	 * @param useCache If true, use cached usage stats. If false, force recalculation.
	 */
	async calculateMaturityScores(useCache = true, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<{
		overallStage: number;
		overallLabel: string;
		categories: { category: string; icon: string; stage: number; evidence: string[]; tips: string[] }[];
		period: UsageAnalysisPeriod;
		lastUpdated: string;
		agenticTrend?: AgenticTrendPoint[];
	}> {
		return _calculateMaturityScores(this.usageStats._lastCustomizationMatrix, (useCache) => this.usageStats.calculateUsageAnalysisStats(useCache, preloaded, originGeneration), useCache, this.github._copilotPlanResolved?.isMCPEnabled);
	}

	/** The fluency score and per-day totals the badge payload is built from. */
	public async getBadgeSnapshot(): Promise<BadgeSnapshot> {
		if (!this.currentFullDailyStats && !this.currentDailyStats) { await this.refresher.updateTokenStats(true); }
		return { maturity: await this.calculateMaturityScores(true), dailyStats: this.currentFullDailyStats ?? this.currentDailyStats ?? [] };
	}

  /**
   * The shared loading screen — the one document that deliberately still declares `lang="en"`.
   *
   * `lang` names the predominant language of a document's content, and this body is
   * loadingHtml.getLoadingHtmlBody(), which emits hardcoded English throughout: "Analyzing Your
   * AI Activity", "Building Activity Index", the four step labels, the chips. Only the `<title>`
   * and the subtitle (replaced at runtime with `loading.efficiency.*`) are localized.
   *
   * Deriving the viewer's locale here would therefore mislabel the *whole page* on a zh-CN
   * install, where declaring `en` mislabels only those two elements — which is the state this
   * document was already in. Twelve documents render localized bodies and do derive it; this one
   * is the exception until its fragment is localized, which is its own change: the fragment is
   * shared with the desktop tray app and has no localization payload to draw on.
   */
  getLoadingHtml(webview: vscode.Webview, startedAtMs: number = Date.now()): string {
    const nonce = getNonce();
    const iconUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'robot-icon.png'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${buildCspMeta(webview, nonce)}
<title>${l10n.t('htmlTitleLoading')}</title>
<style>
${loadingHtml.getLoadingHtmlCssBase()}
${loadingHtml.getLoadingHtmlCssSteps()}
</style>
</head>
${loadingHtml.getLoadingHtmlBody(nonce, iconUri.toString(), startedAtMs)}
</html>`;
  }

  public dispose(): void {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
    }
    this._eventLoopMonitor?.dispose();
    this._eventLoopMonitor = undefined;
    void this.analysisPool?.dispose();
    this.analysisPool = undefined;
    this.otelLookup?.dispose();
    this.otelLookup = undefined;
    // Stop any in-flight background worktree scan from doing further disk I/O once disposed.
    this.worktrees.backgroundWorktreeScanId++;
    this.refresher.stopRefreshHeartbeat();
    if (this.refresher._followerResyncTimer) {
      clearTimeout(this.refresher._followerResyncTimer);
      this.refresher._followerResyncTimer = undefined;
    }
    if (this.refresher._deferredSessionRefreshTimer) {
      clearTimeout(this.refresher._deferredSessionRefreshTimer);
      this.refresher._deferredSessionRefreshTimer = undefined;
    }
    // Release the refresh leader lock if this window held it, so another window can
    // take over promptly instead of waiting for the stale-lock timeout.
    void this.cacheManager.releaseRefreshLock().catch(() => { /* best-effort */ });
    // Save cache to storage before disposing (fire-and-forget async operation)
    // Note: Cache loss during abnormal shutdown is acceptable as it will rebuild on next startup
    // We can't await here since dispose() is synchronous
    //
    // Must skip this save in sample-data mode, same as persistRefreshResult() does before its own
    // trySaveCacheToStorage() call: if the Extension Development Host closes while
    // runLocalViewRegression() is still mid-flight (fixture entries already in cacheManager.cache,
    // but its own finally block hasn't evicted them yet), this unconditional save would otherwise
    // persist fixture data into the developer's real, shared production snapshot.
    if (!this.isSampleDataModeActive()) {
      void (async () => {
        try {
          await this.trySaveCacheToStorage();
        } catch (err) {
          // Output channel will be disposed, so log to console as fallback
          console.error("Error saving cache during disposal:", err);
        }
      })();
    }
    try {
      disposeOpenPanels(this.panels);
    } catch (err) {
      console.error("Error disposing webview panels:", err);
    }
    this.openCode.dispose();
    this.copilotAppData.dispose();
    this.statusBar.statusBarItem.dispose();
    this.statusBar.insightsStatusBarItem.dispose();
    this._disposed = true;
    this.outputChannel.dispose();
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<AiFluencyExtensionApi> {
  // Kick off the Copilot CLI OTel export load immediately, on a worker thread, so the heavy
  // streaming read+parse of the (100+ MB, ever-growing) export file overlaps the rest of
  // activation instead of blocking the first usage analysis. Fire-and-forget: the result is
  // cached inside the module, and every consumer already awaits loadCopilotCliOtelIndex() lazily.
  // The built index is saved next to the other caches, so the next start restores it and reads only what was appended.
  setCopilotCliOtelSnapshotPath(path.join(context.globalStorageUri.fsPath, 'copilot-cli-otel-index.json'));
  // The index starts before the tracker (and its output channel) exists, so early messages wait for it.
  const earlyOtelMessages: string[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the logger closure that reads it is registered
  let otelLogTarget: CopilotTokenTracker | undefined;
  setCopilotCliOtelLogger((message) => { if (otelLogTarget) { otelLogTarget.log(message); } else { earlyOtelMessages.push(message); } });
  void loadCopilotCliOtelIndex().catch(() => { /* off-by-default export; degrades to no data */ });

  // Create the token tracker
  const tokenTracker = new CopilotTokenTracker(context.extensionUri, context);
  otelLogTarget = tokenTracker;
  for (const message of earlyOtelMessages.splice(0)) { tokenTracker.log(message); }

  // Migrate settings from the old copilotTokenTracker namespace to aiEngineeringFluency.
  // Run before any other settings are read so the new keys are populated first.
  await migrateSettingsIfNeeded(context, (m) => tokenTracker.log(m));

  // Pre-fill toolFamilies setting with defaults so users have a starting point for customisation.
  const cfg = vscode.workspace.getConfiguration('aiEngineeringFluency');
  const existingFamilies = cfg.get<unknown[]>('toolFamilies');
  if (!existingFamilies || existingFamilies.length === 0) {
    await cfg.update('toolFamilies', DEFAULT_TOOL_FAMILIES, vscode.ConfigurationTarget.Global);
  }

  // Migrate any stored shared key secrets from the old key name to the new key name.
  await migrateSecretsIfNeeded(context, (m) => tokenTracker.log(m));

  // If the legacy extension is also installed, nudge the user to uninstall it.
  // Fire-and-forget: don't block activation on the user's response.
  void (async () => {
    try {
      await checkForLegacyExtensionConflict(context);
    } catch {
      /* ignore */
    }
  })();

  setupBackend(context, tokenTracker);
  registerViewCommands(context, tokenTracker);
  registerDiagnosticAndAuthCommands(context, tokenTracker);
  registerCopilotDreamsProbeCommand(context, tokenTracker);
  registerBadgeSetup(context, tokenTracker);
  registerUsageHistoryCommands(context, tokenTracker);

  context.subscriptions.push(tokenTracker);

  tokenTracker.log("Extension activation complete");

  return createExtensionApi({
    registerExtensionPointButton: (button, handler) => tokenTracker.registerExtensionPointButton(button, handler),
    showLogViewer: (file, focusedTurnNumber, strict) => tokenTracker.logViewerPanel.showLogViewer(file, focusedTurnNumber, strict),
  });
}

export function deactivate() {
  // Extension cleanup is handled in the CopilotTokenTracker class
}
