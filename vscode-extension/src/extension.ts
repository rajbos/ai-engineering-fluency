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
import builtinCommandDescriptionsData from '../../src/builtinCommandDescriptions.json';
import automaticToolsData from '../../src/automaticTools.json';
import { DEFAULT_TOOL_FAMILIES } from './toolFamilies';
import { getEditorIconByName } from '../../src/editorIcons';
import { createWindsurfHost, createSessionDiscoveryHost } from './srcHostAdapters';
import * as loadingHtml from '../../src/loadingHtml';
import { timedStep, timedStepSync } from './stepTimer';

// --- Core types ---
import type {
  TokenUsageStats,
  ModelUsage,
  ModelEfficiencyUsage,
  ModelPricing,
  PeriodStats,
  DetailedStats,
  DailyTokenStats,
  ChartTimeWindow,
  SessionFileCache,
  CustomizationFileEntry,
  SessionUsageAnalysis,
  ContextReferenceUsage,
  MissedPotentialWorkspace,
  UsageAnalysisStats,
  TodaySessionSummary,
  ClaudeDesktopCoverage,
  WorkspaceCustomizationMatrix,
  UsageAnalysisPeriod,
  AgenticTrendPoint,
  SessionFileDetails,
  ActualUsage,
  ChatTurn,
  SessionLogData,
  TokenEstimator,
  ToolCurationAnalysis,
  CorrectionCounts,
  CorrectionReport,
  CorrectionRepoGroup,
  CorrectionSessionEntry,
  RepeatedTaskReport,
  ScheduledTaskSummary,
  MemoryFilesAnalysis,
} from '../../src/types';
import { buildShareCardData } from './shareCardData';
import { buildFluencyScorePayload } from '../../src/teamServer/fluencyScorePayload';
import {
	ensureContextPressure,
	hasContextSignal,
	mergeDbContextPressure,
	mergeSessionContextPressure,
	sessionCompactionEvents,
	indexSessionsByCliUuid,
	applyDbContextToSession,
	applyDbContextToIndexedSessions,
} from './contextPressure';
import { getTimeWindowStartDate, getTimeWindowStartDayKey } from '../../src/timeWindows';

// --- Correction-moment detection (per-repo report over recent sessions) ---
import {
  createEmptyCorrectionCounts as _createEmptyCorrectionCounts,
  mergeCorrectionCounts as _mergeCorrectionCounts,
  summarizeCorrectionMoments as _summarizeCorrectionMoments,
} from '../../src/correctionDetection';

// --- Repeated-task detection (skill candidates from recurring prompts) ---
import {
  buildRepeatedTaskReport as _buildRepeatedTaskReport,
  repoDisplayName as _repoDisplayName,
} from '../../src/repeatedTasks';

// --- Tool curation ---
import {
  enumerateRuntimeTools as _enumerateRuntimeTools,
  enumerateExtensionMcpServers as _enumerateExtensionMcpServers,
  buildMcpEntriesFromJson as _buildMcpEntriesFromJson,
  buildMcpEntriesFromSettings as _buildMcpEntriesFromSettings,
  discoverSkillEntries as _discoverSkillEntries,
  analyzeToolCuration as _analyzeToolCuration,
  findSkillDescriptionInWorkspaces as _findSkillDescriptionInWorkspaces,
  mergeAvailableToolEntries as _mergeAvailableToolEntries,
} from '../../src/toolCuration';
import { buildWorkspaceCustomization as _buildWorkspaceCustomization, copilotCustomizationTypes as _copilotCustomizationTypes } from '../../src/customizationMatrix';

// --- Copilot memory files (hygiene analysis) ---
import {
  discoverAllMemoryFiles as _discoverAllMemoryFiles,
  analyzeMemoryFiles as _analyzeMemoryFiles,
} from '../../src/copilotMemoryFiles';


// --- Insights engine ---
import type { TaskCategory, TaskCategoryBreakdown } from '../../src/taskClassification';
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
import {
  skillDescriptionsFromStats,
} from '../../src/diagnosticsViewBuilder';
import { buildAdapterRegistry, createDataAccessInstances } from '../../src/adapters';
import { CopilotAppDataAccess, type SessionContextWindow } from './copilotAppData';
import { automationRunName } from '../../src/copilotAutomationRuns';
import { readClaudeScheduledTasks } from '../../src/scheduledTaskSources';
import { HermesDataAccess } from '../../src/hermes';
import { isJetBrainsSessionPath } from '../../src/adapters/adapterPredicates';
import { detectJetBrainsModelHintFromContent } from '../../src/jetbrains';
import { analyzeHydraFusionSession, isCopilotFusionAutoSession, resolveCopilotRouterModel } from '../../src/hydrafusion';
import type { HydraFusionSummary } from '../../src/hydrafusion';
import { getCopilotCliExactUsage, loadCopilotCliOtelIndex, setCopilotCliOtelSnapshotPath, setCopilotCliOtelLogger } from '../../src/copilotCliOtel';
import { createWorkerOtelLookup, type WorkerOtelLookup } from './otelIndexLookup';
import { createWakeupGate, createSemaphore, yieldToEventLoop, TimeoutError as _TimeoutError, withTimeout as _withTimeout, type Semaphore } from './utils/promises';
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
import { ExclusiveRunner } from './analysis/exclusiveRunner';
import { CustomizationScanCache } from './customizationScanCache';
import { runOffHostThread as _runOffHostThread } from './analysis/runOffHostThread';
import { computeSessionFileDetails as _computeSessionFileDetails } from './analysis/sessionDetailsAnalyzer';
import { scanCustomizationFilesForWorkspace as _scanCustomizationFilesForWorkspace } from './analysis/workspaceCustomizationScan';
import { createCopilotCliMultiAgentSource } from './analysis/sessionHierarchy';
import { bucketMultiAgentParentsByDay, collectMultiAgentCandidates, countMultiAgentParents, createMultiAgentSources, type MultiAgentCandidate, type MultiAgentSource } from '../../src/multiAgentSources';

// --- Session parsing & token estimation ---
import {
  estimateTokensFromText as _estimateTokensFromText,
  estimateTokensFromJsonlSession as _estimateTokensFromJsonlSession,
  extractPerRequestUsageFromRawLines as _extractPerRequestUsageFromRawLines,
  getModelFromRequest as _getModelFromRequest,
  isCopilotAutoRequest,
  attachEstimatedTurnCosts,
  isJsonlContent as _isJsonlContent,
  isUuidPointerFile as _isUuidPointerFile,
  applyDelta as _applyDelta,
  calculateEstimatedCost as _calculateEstimatedCost,
  createEmptyContextRefs as _createEmptyContextRefs,
  reconstructJsonlStateAsync as _reconstructJsonlStateAsync,
  extractSubAgentData as _extractSubAgentData,
  buildReasoningEffortTimeline as _buildReasoningEffortTimeline,
  extractResponseItemText as _extractResponseItemText,
} from '../../src/tokenEstimation';
import { SessionDiscovery } from '../../src/sessionDiscovery';

// --- Cache ---
import { CacheManager } from './cacheManager';
import { getMachineLockDir } from '../../src/machineParseLock';
import { isFullCacheHit, isDetailsOnlyPlaceholder, resolveFullResultAgainstCurrent } from './detailsOnlyCache';
import { sweepStaleWalTempFiles } from '../../src/utils/sqliteWal';
import { HookManager } from './hookManager';

import { createEmptyUsageAnalysisPeriod as _createEmptyUsagePeriod } from '../../src/usageAnalysisMerge';
// --- Usage analysis ---
import {
  mergeUsageAnalysis as _mergeUsageAnalysis,
  analyzeContextReferences as _analyzeContextReferences,
  analyzeRequestContext as _analyzeRequestContext,
  mergeSessionSpend as _mergeSessionSpend,
  type UsageAnalysisDeps,
} from '../../src/usageAnalysis';
import { createEmptyTaskClassificationResult } from '../../src/taskClassification';
import {
  accumulateDayAndEditorModelTokens as _accumulateDayAndEditorModelTokens,
  accumulateDayAndEditorModelCounters as _accumulateDayAndEditorModelCounters,
  buildSessionEfficiencyAttribution as _buildSessionEfficiencyAttribution,
} from '../../src/modelEfficiency';
import { calculateEnvironmentalImpact } from '../../src/environmentalImpact';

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
  extractWorkspaceIdFromSessionPath as _extractWorkspaceIdFromSessionPath,
  resolveWorkspaceFolderWithFallback as _resolveWorkspaceFolderWithFallback,
  getModeType as _getModeType,
  getEditorTypeFromPath as _getEditorTypeFromPath,
  getEditorNameFromRoot as _getEditorNameFromRoot,
  getRepoDisplayName as _getRepoDisplayName,
  detectEditorSource as _detectEditorSource,
  primeSessionEditorVariant as _primeSessionEditorVariant,
  withoutEditorVariantReads as _withoutEditorVariantReads,
  resolveSessionWorkspaceName as _resolveSessionWorkspaceName,
  isMcpTool as _isMcpTool,
  extractMcpServerName as _extractMcpServerName,
  normalizePathForDedup as _normalizePathForDedup,
  dedupeByNormalizedKeyKeepGreatest as _dedupeByNormalizedKeyKeepGreatest,
} from '../../src/workspaceHelpers';
import { groupWorkspaces as _groupWorkspaces, mergeGroupCustomizationFiles as _mergeGroupCustomizationFiles, workspaceEntriesWithRemotes as _workspaceEntriesWithRemotes, groupFolders as _groupFolders, stripWindowsLongPathPrefix as _stripWindowsLongPathPrefix, type WorkspaceGroup } from '../../src/workspaceGrouping';
import { prefetchWorkspaceGroupingProbes as _prefetchWorkspaceGroupingProbes } from '../../src/workspaceGroupingProbes';
import { getRepositoryUrl as _getRepositoryUrl } from './repositoryUrl';

// --- Chart building ---
import { getBillingGroup, getPricingSourceForBillingGroup, getPricingSourceForEditor } from '../../src/chartDataBuilder';


// --- Task classification ---
import { countDelegationToolCalls } from '../../src/taskClassification';

// --- Stats helpers ---
import { addModelUsage, addLanguageUsage, computeUtcDateRanges, aggregatePeriodStats, makePeriodAccumulator, computeSessionTotalTokens, computeSessionDurationMs, type SessionAggregateInput } from '../../src/statsHelpers';
import { repositoryKey, addTaskCategoryToDailyEntry as _addTaskCategoryToDailyEntry, recordDaySession, sessionCountingForCache, type SessionCounting } from '../../src/statsHelpers';
import { LAST_30_DAYS, sessionContributesToTotals, sessionCountsAsSession } from '../../src/sessionCounting';

// --- GitHub & agent sessions ---
import { cloudAgentCreditsForMonth, utcMonthKey, withCloudAgentCost } from './cloudAgentCredits';

// --- View regression ---
// --- Backend & UI ---
import { assertViewableSessionTurns, createExtensionApi, type AiFluencyExtensionApi, type ExtensionPointButton } from './extensionPoints';
import { SessionSearchService } from './backend/sessionSearchService';
import { type SessionSearchCommandDeps } from './backend/sessionSearchCommands';
import { deferWhileApplyingSettings } from './backend/settingsBatch';
import { BackendFacade } from './backend/facade';

// --- Utilities ---
import { getNonce, buildCspMeta } from './utils/webviewUtils';
import { toLocalDayKey } from '../../src/utils/dayKeys';
import { buildRecentSessionBuckets as bucketRecentSessions, collectSessionModelIds } from '../../src/recentSessions';
import { StatsLoadingState } from './statsLoadingState';
import { registerBadgeSetup, type BadgeSnapshot } from './badge/registerBadgeSetup';
import { registerUsageHistoryCommands } from './usageHistoryCommands';
import {
	type FeatureViewId,
} from './whatsNew/catalog';
import { toolCallsByEditorToRecord } from './webview/usage/toolEditors';
import { checkWebviewConfigFilePath, checkWebviewConfigFilePaths, collectConfigFilePaths, parseViewTabVisit } from './webviewMessageGuards';
import { spliceSessionSample } from './efficiencySessionSample';
import { migrateSecretsIfNeeded, migrateSettingsIfNeeded } from './legacyMigration';
import { readUserLevelSetting } from './userLevelSettings';
import {
	MEMORY_FILES_SCAN_TTL_MS,
	efficiencySampleCutoffMs,
	type EfficiencySessionSource,
	type SessionFilePreload,
	type ComputedStatsKey,
	isComputedStatsCurrent,
	isMemoryFilesScanFresh,
	type RefreshPublication,
	mergeDailyStatsIntoFullYear,
} from './refreshPolicy';
import { webviewDocumentLanguage } from './webviewDocumentLanguage';
import { disposeOpenPanels, postToOpenPanels, type PanelSlots } from './panels/panelSlots';
import type { PanelHost } from './panels/panelHost';
import { checkForLegacyExtensionConflict } from './commands/legacyExtensionConflict';
import { setupBackend } from './commands/backendSetup';
import { registerViewCommands } from './commands/viewCommands';
import { registerDiagnosticAndAuthCommands } from './commands/diagnosticAndAuthCommands';
import { LocalViewRegressionRunner } from './services/localViewRegressionRunner';
import { ServerMemoriesService } from './services/serverMemoriesService';
import { GitHubAccountService } from './services/githubAccountService';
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

/**
 * Groups per-editor model usage into billing groups (e.g. "GitHub Copilot", "Anthropic").
 * Extracted as a module-level function to keep `computeBillingGroupCosts` complexity low.
 */
function aggregateEditorModelUsageByBillingGroup(editorModelUsage: { [editor: string]: ModelUsage }): Record<string, ModelUsage> {
	const groupModelUsage: Record<string, ModelUsage> = {};
	for (const [editor, modelUsage] of Object.entries(editorModelUsage)) {
		for (const modelId of Object.keys(modelUsage)) {
			const group = getBillingGroup(editor, modelId);
			if (!groupModelUsage[group]) { groupModelUsage[group] = {}; }
			addModelUsage(groupModelUsage[group], { [modelId]: modelUsage[modelId] });
		}
	}
	return groupModelUsage;
}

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
	private static readonly CACHE_VERSION = 91;
	/** Initial stats should not wait indefinitely for one inaccessible or stalled session. */
	private static readonly SESSION_PRELOAD_TIMEOUT_MS = 15_000;
	/**
	 * Size of _deferredParseSemaphore: how many session-file parses (fast or eventually deferred)
	 * may be in flight at once. Deferring a slow parse does not cancel it — it keeps running to
	 * completion — and without a real cap, every worker that hits SESSION_PRELOAD_TIMEOUT_MS
	 * immediately grabs the next file while the slow one keeps consuming CPU, so a scan with
	 * hundreds of slow files accumulates hundreds of concurrent CPU-bound parses competing for
	 * the same single-threaded event loop the webview's postMessage delivery and rendering also
	 * depend on — the likely cause of a loading flow that looks frozen despite work still
	 * happening. Currently matches CONCURRENCY, the worker pool size in _preloadSessionFiles()
	 * (a separate constant there, not structurally linked to this one): with every file — not
	 * just deferred ones — holding a permit for its own duration, a run where every file is fast
	 * never contends for one as long as permits >= worker count, and contention only appears
	 * once files actually start piling up in the background.
	 */
	private static readonly MAX_CONCURRENT_DEFERRED_PARSES = 20;
	/**
	 * Size of _deferredParseReserve: a second, smaller pool a worker falls back to only once it
	 * has waited 3s for a primary permit and gotten nothing — meaning every primary permit is
	 * currently held by a parse showing no sign of ever finishing, not merely a slow one (those
	 * settle well within that window). Acquiring from the reserve has no timeout, so total
	 * concurrent parses stays bounded at MAX_CONCURRENT_DEFERRED_PARSES + this reserve instead of
	 * growing without limit as more workers hit the same stuck wall across successive waves.
	 */
	private static readonly DEFERRED_PARSE_RESERVE_PERMITS = 10;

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
	private claudeCode!: ClaudeCodeDataAccess;
	private claudeDesktop!: ClaudeDesktopDataAccess;
	/** Cached Claude Desktop local-transcript coverage (see computeClaudeDesktopCoverage). */
	private _claudeDesktopCoverage?: { value: ClaudeDesktopCoverage; computedAt: number };
	mistralVibe!: MistralVibeDataAccess;
	private geminiCli!: GeminiCliDataAccess;
	public windsurf!: WindsurfDataAccess;
	private hermes!: HermesDataAccess;
	public ecosystems!: IEcosystemAdapter[];
	cacheManager!: CacheManager;
	hookManager!: HookManager;
	readonly copilotAppData = new CopilotAppDataAccess();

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

	private _disposed = false;
	private updateInterval: NodeJS.Timeout | undefined;
	private _eventLoopMonitor: EventLoopMonitor | undefined;
	/** Memoized per-session efficiency inputs; cleared wherever the daily/usage stat caches are. */
	lastEfficiencySessionInputs: EfficiencySessionInput[] | undefined;
	/**
	 * The parsed session files `lastEfficiencySessionInputs` was derived from, kept so a refresh can
	 * splice its own (shorter) window into the sample instead of discarding it. Only meaningful while
	 * `currentEfficiencySessionInputs` is defined; see spliceEfficiencySessionSources().
	 */
	private efficiencySessionSources: EfficiencySessionSource[] = [];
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
	private discoveredConfigFiles: ReadonlySet<string> = new Set();
	/** Cached result of the last memory-files filesystem scan, reused across recomputes within {@link MEMORY_FILES_SCAN_TTL_MS}. */
	private _memoryFilesAnalysisCache: MemoryFilesAnalysis | null | undefined;
	/**
	 * Wall-clock time (ms) of the last memory-files scan, used to throttle repeated
	 * `readdirSync`/`statSync` walks. Reset to `undefined` by `refreshAnalysisPanel()` and
	 * `clearCache()` so an explicit refresh always re-scans rather than serving a
	 * within-TTL result the user is specifically asking to update.
	 */
	_memoryFilesAnalysisScannedAt: number | undefined;
	/** Cached last detailed stats for tooltip rebuilding. */
	_lastDetailedStats: DetailedStats | undefined;
	private tokenEstimators: Record<string, TokenEstimator> = tokenEstimatorsData.estimators;
	_cacheHits = 0; // Counter for cache hits during usage analysis
	_cacheMisses = 0; // Counter for cache misses during usage analysis
	// Short-term cache to avoid rescanning filesystem during rapid successive calls (e.g., diagnostics load)

	// Cached sql.js SQL module (lazy initialized)

	// In-flight command tracker — prevents concurrent execution of the same webview command
	private readonly _inFlightCommands = new Set<string>();

	// In-flight updateTokenStats promise — coalesces concurrent callers onto the same run
	private _updateTokenStatsInFlight: Promise<DetailedStats | undefined> | undefined;
	/**
	 * persistRefreshResult()'s detached end-of-refresh snapshot save for the leader cycle currently
	 * finishing up, if any. _runUpdateTokenStats() awaits this in its `finally` before releasing the
	 * refresh-leader lock — otherwise the lock (and the leader role with it) could pass to a second
	 * window while this window's own save was still mid-flight, letting that window publish its own
	 * snapshot and then have this window's stale save land after it and be merged back in on top.
	 */
	private _pendingLeaderSnapshotSave: Promise<void> | undefined;
	/**
	 * Every currently-running full-year `calculateDailyStats(365, ...)` call, tracked so
	 * clearCache() can wait all of them out before clearing. There are two call sites: the
	 * one-time, detached backfill `_runRefreshCore()` fires after a leader refresh publishes (see
	 * its own call site), dispatched fire-and-forget *after* the refresh that started it has
	 * already returned — invisible to both `_updateTokenStatsInFlight` and
	 * `_deferredSessionPreloadPromises`; and the foreground full-year walk `collectEfficiencyInputs()`
	 * awaits directly on a cold Efficiency view open. Both reparse every discovered session file
	 * unconditionally, calling getSessionFileDataCached()/setCachedSessionData() the same as any
	 * other parse. A `Set` rather than a single slot: two overlapping calls (e.g. a second leader
	 * refresh's own backfill starting before an earlier one settles) must each be tracked and
	 * awaited, not have the newer one silently overwrite the older one's tracking. See
	 * trackFullYearBackfill().
	 */
	private readonly _pendingFullYearBackfills = new Set<Promise<unknown>>();

	/**
	 * Registers a full-year `calculateDailyStats(365, ...)` call in `_pendingFullYearBackfills` for
	 * the duration of its run and returns the same promise unchanged, so callers can still await it
	 * directly. See that field's doc comment for why every such call must be tracked, not just the
	 * most recently started one.
	 */
	trackFullYearBackfill<T>(backfill: Promise<T>): Promise<T> {
		void busy.track('full-year chart data', () => backfill).catch(() => undefined);
		this._pendingFullYearBackfills.add(backfill);
		backfill.finally(() => { this._pendingFullYearBackfills.delete(backfill); }).catch(() => undefined);
		return backfill;
	}
	/**
	 * The `_cacheGeneration` the in-flight run's results will belong to — registered when the run
	 * starts and narrowed to _runRefreshCore()'s own capture once it gathers its inputs. A caller
	 * on the far side of a clear this number predates must not coalesce onto that run, because the
	 * run will discard its results rather than publish them. See updateTokenStats().
	 */
	private _updateTokenStatsInFlightGeneration: number | undefined;
	/**
	 * The generation of the last refresh that published successfully. A caller that waited out a
	 * superseded run consults it before starting its own: that run can have retagged itself to the
	 * caller's generation in its preamble (see beginRefreshGeneration()) and published valid data,
	 * in which case a second full refresh is pure duplicate work.
	 */
	private _lastPublishedRefreshGeneration: number | undefined;
	// Timed-out preloads continue in the background; skip duplicate work until their cache entries settle.
	private readonly _deferredSessionPreloadFiles = new Set<string>();
	private _deferredSessionPreloadCount = 0;
	/**
	 * The in-flight promise of every deferred (backgrounded) session-file parse, keyed by file
	 * path. clearCache() awaits all of these (a snapshot at the moment it runs) before clearing,
	 * so a parse that is still running from a refresh that already returned cannot call
	 * setCachedSessionData() after the clear and silently repopulate the cache it just emptied.
	 * This only covers parses that already timed out into the background by the time clearCache()
	 * takes its snapshot — a foreground worker still on its ordinary (non-deferred) pass over a
	 * file is not registered here yet, which is why clearCache() also awaits the whole in-flight
	 * refresh (`_updateTokenStatsInFlight`) before reading this map; see clearCache()'s own comment.
	 * Populated/cleared alongside _deferredSessionPreloadFiles in deferSessionPreloadRefresh().
	 */
	private readonly _deferredSessionPreloadPromises = new Map<string, Promise<void>>();
	/**
	 * Bounds how many session-file parses (see MAX_CONCURRENT_DEFERRED_PARSES) may be in flight
	 * across worker() calls in _preloadSessionFiles(), including ones that end up deferred to the
	 * background. A worker acquires a permit before starting a file and releases it either
	 * immediately (the file completed or errored within its own turn) or later, from
	 * deferSessionPreloadRefresh()'s completion handler, once ownership has been handed off to a
	 * deferred parse still running past the worker's turn — see processPreloadQueueFileWithCrashLog.
	 * A single persistent semaphore (not recreated per run) because a deferred parse from a
	 * previous run releasing its permit must still be able to admit a worker parked in the next one.
	 */
	private readonly _deferredParseSemaphore: Semaphore = createSemaphore(CopilotTokenTracker.MAX_CONCURRENT_DEFERRED_PARSES);
	/** See DEFERRED_PARSE_RESERVE_PERMITS — the bounded fallback for when the primary semaphore above is entirely stuck. */
	private readonly _deferredParseReserve: Semaphore = createSemaphore(CopilotTokenTracker.DEFERRED_PARSE_RESERVE_PERMITS);
	private _deferredSessionRefreshTimer: NodeJS.Timeout | undefined;
	_updateTokenStatsStartedAt: number | undefined;

	// --- Multi-window refresh coordination ---
	// When several VS Code/Codium windows are open, only the window that holds the
	// refresh leader lock performs the heavy discover+parse pass and publishes a
	// shared snapshot. Follower windows warm their cache from that snapshot and skip
	// parsing, except for a small budget of newly-changed files so the actively-used
	// window still shows fresh data (the "hybrid" freshness policy).
	private static readonly FOLLOWER_MISS_BUDGET = 25;
	// Bounded retry chain a follower uses to pick up the leader's snapshot when it
	// started before any snapshot existed (cold simultaneous start). Must cover a
	// worst-case cold-boot leader parse: with an empty cache the leader can need
	// several minutes to parse thousands of session files before it publishes.
	// 24 × 15s = 6 minutes of coverage; without this the follower shows partial
	// (near-zero) stats until the 5-minute periodic refresh happens to fire.
	private static readonly FOLLOWER_RESYNC_MAX_RETRIES = 24;
	private static readonly FOLLOWER_RESYNC_DELAY_MS = 15 * 1000;
	private _followerResyncTimer: NodeJS.Timeout | undefined;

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
	// Previous progress percentage used to animate the progress bar smoothly between tooltip updates
	_prevLoadingPercentage = 0;

	// Cache mapping workspaceStorageId -> resolved workspace folder path (or undefined if not resolvable)
	private _workspaceIdToFolderCache: Map<string, string | undefined> = new Map();

	// Cache mapping workspaceFolderPath -> found customization files (avoid re-scanning)
	private _customizationFilesCache: Map<string, CustomizationFileEntry[]> = new Map();
	/** Workspaces whose customization scan has been requested but not yet run (see resolvePendingCustomizationScans). */
	private readonly _pendingCustomizationScans = new Set<string>();
	/** Scans kept between runs; `_customizationFilesCache` only lives for one. */
	private readonly _customizationScans = new CustomizationScanCache();
	/** The sessions `lastUsageAnalysisStats` was computed from, when a refresh supplied them. */
	private _lastAnalyzedSessions: WeakRef<SessionFilePreload[]> | undefined;
	/** Tail of the serialized calculateUsageAnalysisStats runs. */
	private readonly _usageAnalysisRuns = new ExclusiveRunner();

	// Last computed customization matrix for usage analysis (typed)
	_lastCustomizationMatrix?: WorkspaceCustomizationMatrix;
	private _lastMissedPotential?: MissedPotentialWorkspace[];
	// Per-skill, per-editor invocation counts for the last-30-days window.
	// Accumulated per session in aggregateSessionFileIntoStats, reset at the top of each refresh.
	private _skillCallsByEditorAccum: Map<string, Map<string, number>> = new Map();
	// Per-tool, per-editor call counts for the last-30-days window, so the "Report Unknown Tools"
	// issue can say which editor each unknown tool was seen in. Reset at the top of each refresh.
	private _toolCallsByEditorAccum: Map<string, Map<string, number>> = new Map();
	// Distinct workspace folder paths each skill was invoked from (last 30 days), used to
	// backfill descriptions for skills whose repo isn't the one currently open (see
	// findSkillDescriptionInWorkspaces).
	private _skillWorkspacePathsAccum: Map<string, Set<string>> = new Map();
	// Every git remote seen per workspace folder (last 30 days), the strongest grouping signal.
	// All of them are kept: a folder reused for another repository must reach the grouping as
	// conflicting, not as whichever remote the session loop happened to see first.
	private _workspaceRepositoryAccum: Map<string, Set<string>> = new Map();
	// Workspace groups from the last grouping pass, keyed by canonical path (src/workspaceGrouping.ts).
	private _workspaceGroups: Map<string, WorkspaceGroup> = new Map();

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
	private _cacheLoadPromise: Promise<void> | undefined;
	// Promise that resolves as soon as the on-disk cache *file* itself has been read — before the
	// OpenCode DB probe chained onto _cacheLoadPromise runs. renderInstantStatsFromCache() awaits
	// this one instead of _cacheLoadPromise, so it never blocks on OpenCode's SQLite I/O and stays
	// a true no-filesystem-scan first paint.
	private _cacheFileLoadPromise: Promise<void> | undefined;
	/**
	 * Set once a real (discover→parse→verify) refresh has published its results. Guards
	 * renderInstantStatsFromCache(): it runs fire-and-forget, concurrently with the real refresh
	 * that starts 3s later in scheduleInitialUpdate() — normally far faster (pure in-memory
	 * aggregation vs. filesystem discovery+parsing), but with no hard ordering guarantee. Without
	 * this check, an instant paint that happened to take longer than the real refresh could finish
	 * last and silently overwrite verified, freshly discovered stats with older cache-only ones.
	 */
	private _hasCompletedRealRefresh = false;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading = new StatsLoadingState<SessionFilePreload>(() => [this.panels.details, this.panels.environmental, this.panels.analysis, this.panels.maturity, this.panels.chart]);
	/**
	 * OpenCode DB virtual session paths discovered at startup that are missing from the
	 * persisted cache. These paths bypass the mtime cutoff once so new DB sessions are
	 * picked up even when opencode.db's file mtime lags behind per-session updates.
	 */
	private readonly _startupOpenCodeDbMisses = new Set<string>();
	/** Scheduled tasks from the last Usage Analysis refresh, for the AI Readiness findings. */
	_lastScheduledTasks?: ScheduledTaskSummary[];

	// Tool name mapping - loaded from toolNames.json for friendly display names
	toolNameMap: { [key: string]: string } = toolNamesData as { [key: string]: string };
	/** Opens each view over sample data and checks what it renders. */
	readonly viewRegression: LocalViewRegressionRunner = new LocalViewRegressionRunner(this);
	/** Copilot's server-side memories of the workspace's repository. */
	readonly serverMemories: ServerMemoriesService = new ServerMemoriesService(this);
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
	private getModeType(mode: any): 'ask' | 'agent' | 'plan' | 'customAgent' {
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
			while (this._updateTokenStatsInFlight || this._deferredSessionPreloadPromises.size > 0 || this._pendingFullYearBackfills.size > 0) {
				const preClearRefresh = this._updateTokenStatsInFlight;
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
				const pendingBackfills = [...this._pendingFullYearBackfills];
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
				await this.awaitAllDeferredParses();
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
			this._memoryFilesAnalysisScannedAt = undefined;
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
			await this.updateTokenStats();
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
			await this.queueMissingOpenCodeDbSessionsFromCache();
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
		this.insights.loadInsightState();
		this.navigation._whatsNewReady = this.navigation.loadWhatsNewState();
		this.scheduleInitialUpdate();
		this.updateInterval = setInterval(() => {
			this.updateTokenStats(true, true);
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
		await this._updateTokenStatsInFlight?.catch(() => undefined); // that run may itself have missed the index
		await this.updateTokenStats(true).catch(() => undefined);
	}

	/** Runs `viaWorker` on a worker thread, or `inProcess` when none is usable (rules in analysis/runOffHostThread.ts). */
	private runOffHostThread<T>(viaWorker: (pool: AnalysisWorkerPool) => Promise<T>, inProcess: () => Promise<T>): Promise<T> {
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
			isMcpTool: (t) => this.isMcpTool(t),
			extractMcpServerName: (t) => this.extractMcpServerName(t),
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
				this._memoryFilesAnalysisScannedAt = undefined;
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
	private debugCrashLog(msg: string): void {
		if (!this._crashDebugLogPath) { return; }
		try { fs.appendFileSync(this._crashDebugLogPath, `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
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
		this.startBackendSyncAfterInitialAnalysis();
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
		void busy.track('first paint from the cache', () => this.renderInstantStatsFromCache());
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
				await this.updateTokenStats();
				this.startBackendSyncAfterInitialAnalysis();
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
	 * Returns the on-disk cache's entries deduplicated by _normalizePathForDedup() key, keeping
	 * whichever raw-path variant has the newer mtime for a given physical file. The cache
	 * snapshot is keyed by whatever raw path string was recorded at write time — possibly across
	 * different adapter runs/history — so two spelling variants of the same file (differing only
	 * in separator/case, e.g. on Windows) can coexist as separate Map entries;
	 * buildMergedSnapshotEntries() only merges entries that share the exact same key string, so
	 * it never collapses these. The normal discover→parse pass never surfaces this, because
	 * adapters always report one canonical spelling per real scan — only a fresh discovery's own
	 * spelling is ever looked up. Any caller that reads the cache directly instead (the
	 * cache-only instant paint, the cache-seeded preload queue) must dedupe through this, or it
	 * will double-count that file's tokens.
	 */
	private getDeduplicatedCacheEntries(): [string, SessionFileCache][] {
		return _dedupeByNormalizedKeyKeepGreatest(this.cacheManager.cache, data => data.mtime);
	}

	/**
	 * What the instant paint shows: the cache or, right after an update that changed the cache version,
	 * the previous version's results. Without that the first start of an update showed no numbers at all
	 * until every session had been parsed again.
	 */
	private getInstantPaintEntries(): [string, SessionFileCache][] {
		const outdated = this.cacheManager.takeOutdatedEntries();
		return this.cacheManager.cache.size > 0 ? this.getDeduplicatedCacheEntries() : _dedupeByNormalizedKeyKeepGreatest(outdated, data => data.mtime);
	}

	/**
	 * Paints the status bar (and any already-open Details/Chart panels) straight
	 * from the on-disk cache — no filesystem discovery, no fs.stat, no parsing —
	 * so a cold boot shows real numbers within a second or two instead of sitting
	 * blank/zero for the full discover→parse pass. The real pass kicked off right
	 * after this in scheduleInitialUpdate() still runs and overwrites this with
	 * verified, reconciled data; this is a provisional first paint only (see issue
	 * #2018, fix #2: "Render last-known stats from the loaded snapshot before the
	 * parse finishes").
	 */
	/**
	 * Whether renderInstantStatsFromCache() must abandon its cache-only paint after awaiting
	 * _cacheFileLoadPromise: sample mode could have turned on while that await was suspended (e.g.
	 * runLocalViewRegression() started concurrently) — the check at the top of the caller only
	 * reflects the state at the very start of the call, not at the point the cache is actually
	 * read — or the window could have been disposed (dispose() tears down statusBarItem/
	 * detailsPanel/chartPanel synchronously, so resuming into aggregation/UI-publish afterward
	 * would touch disposed VS Code objects).
	 */
	private shouldAbandonInstantPaintAfterCacheLoad(): boolean {
		return this.isSampleDataModeActive() || this._disposed;
	}

	/**
	 * Whether a cache entry is usable for the instant cache-only paint: it has a finite, positive
	 * interaction count (a persisted snapshot is just parsed JSON — an untyped `!== 0` check would
	 * accept a NaN or negative `interactions` value, since neither strictly equals 0, letting it
	 * propagate as a NaN/negative count into the provisional status/chart data), a finite mtime
	 * (a malformed one would make `new Date(...).toISOString()` throw deeper in
	 * renderInstantStatsFromCache(), aborting the entire paint over one bad record instead of just
	 * skipping it), and falls within the same recency window the real refresh bounds `preloaded` to
	 * (`cutoffMs`) — without that last check, this provisional paint could include cache entries the
	 * real refresh's own `preloaded` excludes, showing a higher, more-inclusive number that then
	 * visibly drops once the verified refresh (which never counted those older entries) overwrites
	 * it moments later.
	 */
	private isUsableForInstantPaint(sessionData: SessionFileCache | undefined, cutoffMs: number): sessionData is SessionFileCache {
		return !!sessionData
			// A details-only placeholder carries no real tokens/usage analysis; never paint it as stats.
			&& !sessionData.detailsOnly
			&& Number.isFinite(sessionData.interactions) && sessionData.interactions > 0
			&& Number.isFinite(sessionData.mtime) && sessionData.mtime >= cutoffMs;
	}

	/**
	 * Whether the provisional cache-only paint may still be published.
	 *
	 * The real refresh (kicked off 3s later in scheduleInitialUpdate()) runs concurrently with this
	 * and normally publishes first, but there is no hard ordering guarantee: if it already
	 * committed verified data, never overwrite it with these older, cache-only numbers. Also bail
	 * if the window closed, or sample-data mode turned on (e.g. runLocalViewRegression() started
	 * during this same, potentially slow aggregation) — publishing real cached stats now would
	 * contaminate a regression/screenshot run that expects only its fixture data.
	 *
	 * `_hasCompletedRealRefresh` is no substitute for the generation check: a clearCache() landing
	 * while calculateDetailedStats() was awaiting leaves that flag false — the clear's own refresh
	 * has not published yet — while the status bar, Details and Chart would all be handed pre-clear
	 * data stamped as current.
	 */
	private canPublishInstantPaint(startedAtGeneration: number): boolean {
		if (this._hasCompletedRealRefresh || this._disposed || this.isSampleDataModeActive()) { return false; }
		if (isComputedStatsCurrent(startedAtGeneration, this._cacheGeneration)) { return true; }
		this.log('⚡ Discarding the instant cache-only paint: the caches were cleared while it ran');
		return false;
	}

	private async renderInstantStatsFromCache(): Promise<void> {
		// Captured before any await: what this paints is only as current as the cache it started
		// from, so a clearCache() landing mid-aggregation must leave the stamp behind it.
		const startedAtGeneration = this._cacheGeneration;
		try {
			// Sample-data mode (screenshot/regression fixtures, see runLocalViewRegression()
			// and the aiEngineeringFluency.sampleDataDirectory setting) intentionally bypasses
			// all adapters and shows only the fixture's files. Rendering from the real,
			// unrelated on-disk cache here would paint real user data over (or alongside) the
			// fixture before the real fixture-only pass runs. Skip entirely.
			if (this.isSampleDataModeActive()) { return; }
			// Await only the raw cache-file read, not the OpenCode DB probe chained onto
			// _cacheLoadPromise (queueMissingOpenCodeDbSessionsFromCache() does its own SQLite
			// I/O) — awaiting that would defeat the point of a no-filesystem-scan first paint.
			if (this._cacheFileLoadPromise) {
				try { await this._cacheFileLoadPromise; } catch { /* already logged in loadCacheFromStorage */ }
			}
			if (this.shouldAbandonInstantPaintAfterCacheLoad()) { return; }
			// _cacheFileLoadPromise settling only means loadCacheFromStorage() re-synchronized with
			// the epoch as of ITS OWN completion — a peer clear landing in the gap between that and
			// this line would leave the in-memory cache about to be read below stale, with nothing
			// having bumped _cacheGeneration to make canPublishInstantPaint()'s check further down
			// catch it. This re-checks immediately before that read, the same way every other reader
			// of `cache` (loadSharedSnapshotIfChanged(), writeSharedSnapshot()) already does.
			await this.cacheManager.checkClearEpoch();
			const entries = this.getInstantPaintEntries();
			if (entries.length === 0) { return; }

			// Same window the real refresh bounds `preloaded` to (see _preloadSessionFiles()'s own
			// fileLoadCutoffMs) — without it, this provisional paint could include cache entries the
			// real refresh's preloaded array excludes, so calculateDetailedStats() would show a
			// higher, more-inclusive number here that then visibly drops once the verified refresh
			// (which never counted those older entries) overwrites it moments later.
			const { last30DaysStartMs: instantLast30DaysStartMs, lastMonthStartMs: instantLastMonthStartMs } = computeUtcDateRanges(new Date());
			const instantPaintCutoffMs = Math.min(instantLast30DaysStartMs, instantLastMonthStartMs);

			const preloaded: SessionFilePreload[] = [];
			busy.trackSync('reading cached sessions for the first paint', () => {
				for (const [sessionFile, sessionData] of entries) {
					if (!this.isUsableForInstantPaint(sessionData, instantPaintCutoffMs)) { continue; }
					preloaded.push(this.preloadFromCacheEntry(sessionFile, sessionData));
				}
			});
			if (preloaded.length === 0) { return; }

			const { stats, dailyStats } = await this.calculateDetailedStats(undefined, preloaded, true);
			if (!this.canPublishInstantPaint(startedAtGeneration)) { return; }
			this.recordDetailedStats(stats, startedAtGeneration);
			this.statsLoading.hold(preloaded, startedAtGeneration);
			this.lastDailyStats = dailyStats;
			this._statsGeneration.daily = startedAtGeneration;
			this.mergeIntoFullDailyStats(dailyStats, startedAtGeneration);
			this.statusBar.updateStatusBarAndTooltip(stats);
			// A panel opened before this paint is on the loading screen, which ignores a silent update.
			this.detailsPanel.updateDetailsPanelIfOpen(stats, !this.detailsPanel._detailsPanelIsLoading);
			this.chartPanel.updateChartPanelIfOpen(true);
			this.log(`⚡ Instant first paint from ${preloaded.length} cached session file(s) (provisional — full scan still running)`);
		} catch (error) {
			this.warn(`Instant cache-only render failed, waiting for full scan instead: ${error}`);
		}
	}

	private async queueMissingOpenCodeDbSessionsFromCache(): Promise<void> {
		try {
			const dbSessionIds = await this.openCode.discoverOpenCodeDbSessions();
			if (dbSessionIds.length === 0) { return; }
			const cachedOpenCodeIds = new Set<string>();
			for (const filePath of this.cacheManager.cache.keys()) {
				if (!this.openCode.isOpenCodeDbSession(filePath)) { continue; }
				const sessionId = this.openCode.getOpenCodeSessionId(filePath);
				if (sessionId) { cachedOpenCodeIds.add(sessionId); }
			}
			const dataDir = this.openCode.getOpenCodeDataDir();
			let queued = 0;
			for (const sessionId of dbSessionIds) {
				if (cachedOpenCodeIds.has(sessionId)) { continue; }
				this._startupOpenCodeDbMisses.add(path.join(dataDir, `opencode.db#${sessionId}`));
				queued++;
			}
			if (queued > 0) {
				this.log(`Queued ${queued} uncached OpenCode DB session(s) for startup refresh`);
				this.sessionDiscovery.clearCache();
			}
		} catch (error) {
			this.warn(`OpenCode startup DB check skipped: ${error}`);
		}
	}

	/**
	 * Start backend sync timer after initial token analysis completes.
	 * This avoids resource contention during extension startup.
	 */
	private startBackendSyncAfterInitialAnalysis(): void {
		try {
			const backend = this.backend;
			if (backend && typeof backend.startTimerIfEnabled === 'function') {
				backend.startTimerIfEnabled();
			}
		} catch (error) {
			this.warn('Failed to start backend sync timer: ' + error);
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
	private sendLoadingPanelMessage(msg: object): void {
		for (const panel of this._refreshLoadingPanels) {
			void panel.webview.postMessage(msg);
		}
	}

	/** Forgets the in-flight refresh registration, but only if `run` is still the registered one. */
	private clearInFlightRefresh(run: Promise<DetailedStats | undefined>): void {
		if (this._updateTokenStatsInFlight !== run) { return; }
		this._updateTokenStatsInFlight = undefined;
		this._updateTokenStatsInFlightGeneration = undefined;
	}

	public async updateTokenStats(silent: boolean = false, skipIfBusy = false): Promise<DetailedStats | undefined> {
		// Coalesce concurrent callers onto the same in-flight run to prevent
		// multiple executions from racing to update the status bar simultaneously.
		// Background/timer callers pass skipIfBusy=true to drop the call rather than queue.
		//
		// Coalescing is only sound while the run's results are still publishable. A run that
		// gathered its inputs before a cache clear discards them rather than publishing
		// (_runRefreshCore()), so handing it to a caller on the far side of that clear would leave
		// clearCache() — which awaits this — having refreshed nothing at all. Such a caller waits
		// the superseded run out and starts a fresh one below.
		//
		// Waiting rather than running the two concurrently is deliberate. acquireRefreshLock() is a
		// cross-window file lock this window would still be holding, so an overlapping second run
		// would lose the leader election to the very run it is replacing and parse as a follower —
		// on FOLLOWER_MISS_BUDGET, over the cache the clear just emptied — and the first run's
		// stopRefreshHeartbeat()/releaseRefreshLock() would fire underneath it.
		while (this._updateTokenStatsInFlight) {
			const inFlight = this._updateTokenStatsInFlight;
			if (skipIfBusy) {
				this.log('updateTokenStats already in progress, skipping background refresh');
				return undefined;
			}
			if (this._updateTokenStatsInFlightGeneration === this._cacheGeneration) {
				this.log('updateTokenStats already in progress, coalescing onto existing run');
				return inFlight;
			}
			this.log('updateTokenStats in progress but predates a cache clear; waiting it out before refreshing');
			const settled = await inFlight.catch(() => undefined);
			// Its owner clears the registration in its own finally. Clearing it here too is what
			// stops this loop spinning on a promise that has already settled.
			this.clearInFlightRefresh(inFlight);
			// That run was registered before this caller's generation, but it captures again once
			// past its cache-load/snapshot/lock preamble (beginRefreshGeneration()). A clear landing
			// inside that preamble therefore leaves it publishing valid post-clear data — and
			// starting a second full refresh here would double the work for one clear.
			if (settled !== undefined && this._lastPublishedRefreshGeneration === this._cacheGeneration) {
				this.log('updateTokenStats: the run we waited for already covered this generation; reusing its result');
				return settled;
			}
		}

		const startedAt = Date.now();
		this._updateTokenStatsStartedAt = startedAt;
		const run = this._runUpdateTokenStats(silent);
		this._updateTokenStatsInFlight = run;
		this._updateTokenStatsInFlightGeneration = this._cacheGeneration;
		try {
			return await run;
		} finally {
			// Identity-checked: a superseded run settling after the fresh run that replaced it must
			// not deregister the fresh run.
			this.clearInFlightRefresh(run);
			if (this._updateTokenStatsStartedAt === startedAt) {
				this._updateTokenStatsStartedAt = undefined;
			}
		}
	}

	/**
	 * Seeds a preload queue with the on-disk cache's known file paths before adapter
	 * discovery (a full filesystem walk across ~15 adapters) even starts, so the
	 * worker pool begins stat+cache-validating files from tick zero instead of
	 * waiting for the slowest adapter's directory walk to stream its first batch.
	 * This is the "persist the discovery list ... render from it immediately,
	 * re-discover in the background and reconcile" fix from issue #2018: on a warm
	 * cache, most of the ~6500-file backlog is already known.
	 *
	 * Seeded paths are added to `seen` (keyed by _normalizePathForDedup(), the same
	 * normalization SessionDiscovery.addDedupedBatch() uses across adapters — separators and case
	 * can otherwise differ between a cache-recorded key and what a fresh adapter scan reports for
	 * the same physical file, e.g. on Windows) so the caller's discovery-batch handler can dedupe
	 * against them — a file is still only ever processed once; newly-added or previously uncached
	 * files still arrive through normal streaming discovery. A cached path for a file deleted
	 * since the last run simply fails its stat with ENOENT, which
	 * processPreloadQueueFileWithCrashLog already swallows — no different from any other file
	 * that disappears mid-scan today.
	 *
	 * Skipped entirely in sample-data mode (see isSampleDataModeActive()): SessionDiscovery
	 * bypasses every adapter in that mode and returns only the fixture's files, so seeding real
	 * cached sessions here would contaminate a screenshot/regression run with unrelated data.
	 *
	 * A seeded file that still exists but a clean, successful discovery pass no longer recognizes
	 * (an adapter's rules changed, an integration got disabled) is reconciled back out of the
	 * returned `preloaded` array by the caller, `_preloadSessionFiles()`, once the real discovery
	 * result is known — this method only seeds the fast warm path, it doesn't know discovery's
	 * outcome yet.
	 *
	 * Filtered to entries at or after `cutoffMs` — the same recency window `preloaded` itself is
	 * bounded to (~30 days) — not the full, snapshot-capped (20,000-entry) cache. The worker pool's
	 * concurrency is finite and this queue is a simple FIFO with no priority: seeding every cache
	 * entry regardless of age would let a large, long-lived cache's old-but-still-valid backlog
	 * occupy every worker ahead of the files that actually matter for this refresh's stats (today/
	 * last30Days), delaying exactly the fast, relevant results this method exists to speed up. An
	 * excluded older entry isn't lost — it still exists on disk, so normal streaming discovery finds
	 * it and its cache hit resolves just as fast, only later in the queue instead of dominating the
	 * front of it.
	 *
	 * A cached path inside a WSL distro that is not running now (`isStoppedWsl`) is never queued:
	 * the worker's stat would start that distro. Its cached data goes straight into `preloaded`
	 * instead, so its usage stays in the totals while the distro is stopped.
	 *
	 * Returns the number of paths queued (for the caller's totalDiscovered count).
	 */
	private seedPreloadQueueFromCache(queue: string[], seen: Set<string>, cutoffMs: number, isStoppedWsl: (filePath: string) => boolean, preloaded: SessionFilePreload[], editorSet?: Set<string>): number {
		if (this.isSampleDataModeActive()) { return 0; }
		const entries = this.getDeduplicatedCacheEntries().filter(([, data]) => data.mtime >= cutoffMs);
		let queued = 0;
		for (const [filePath, data] of entries) {
			seen.add(_normalizePathForDedup(filePath));
			const editor = editorSet ? _withoutEditorVariantReads(() => this.detectEditorSource(filePath)) : undefined;
			if (editor && editor !== 'Unknown') { editorSet?.add(editor); }
			if (!isStoppedWsl(filePath)) { queue.push(filePath); queued++; }
			else if (!data.detailsOnly) { preloaded.push(this.preloadFromCacheEntry(filePath, data)); }
		}
		return queued;
	}

	/** A preload entry built from cached data alone, without touching the file (the instant paint, a stopped WSL distro). */
	private preloadFromCacheEntry(sessionFile: string, sessionData: SessionFileCache): SessionFilePreload {
		const stat = { size: sessionData.size ?? 0, mtime: new Date(sessionData.mtime) } as unknown as import('fs').Stats;
		const details = this.isSessionDataCountable(sessionFile, sessionData) ? _withoutEditorVariantReads(() => this.buildMinimalPreloadDetails(sessionFile, stat, sessionData)) : undefined;
		return { sessionFile, mtime: sessionData.mtime, fileSize: sessionData.size ?? 0, sessionData, wasCached: true, details };
	}

	/**
	 * A cache-seeded file that still exists on disk but is no longer recognized by ANY current
	 * adapter (e.g. an adapter's matching rules changed, an integration got disabled/uninstalled)
	 * would otherwise keep contributing its stale stats to every refresh forever — unlike an
	 * outright-deleted file, clearExpiredCache() has no way to detect this "un-discovered while
	 * still readable" case. Only trust this run's discovery enough to drop such entries when it
	 * actually completed cleanly (no adapter erroring, and it found *something*) — a
	 * partial/flaky scan must never silently zero out real, still-valid cached sessions just
	 * because one adapter hiccuped.
	 *
	 * Unconfirmed entries are evicted via cacheManager.deleteCachedSessionData() (which tombstones
	 * the path so writeSharedSnapshot()'s merge — which starts from whatever is already on disk —
	 * cannot silently resurrect it on the very next save) rather than filtered out of the returned
	 * array alone — otherwise this run's own `preloaded`/stats are correct, but the *next* boot's
	 * cache-only instant paint (which reads the cache directly, before any discovery has even run)
	 * would still resurrect the same stale entry.
	 *
	 * Every raw cache key that normalizes to an unconfirmed path is evicted — swept directly from
	 * `cacheManager.cache`, not derived from `preloaded`. `preloaded` only holds files that passed
	 * the refresh cutoff and parsed successfully; a cache-seeded entry that was too old for this
	 * cutoff, or whose stat/parse failed this run, never reaches `preloaded` at all but would still
	 * be sitting in the cache — confirming it against `confirmedKeys` directly is the only way to
	 * catch those too, not just the dedup winner a same-file spelling variant happened to produce.
	 *
	 * Must bail out in sample-data mode too, same as seedPreloadQueueFromCache()/
	 * persistRefreshResult(): SessionDiscovery deliberately returns only the fixture directory's
	 * files as `sessionFiles` in that mode, so `confirmedKeys` would contain nothing but fixture
	 * paths — sweeping the whole cache against that would tombstone every real session the user
	 * actually has, not just reconcile fixture-related entries.
	 *
	 * A path inside a WSL distro that is not running now (`isStoppedWsl`) counts as confirmed:
	 * discovery cannot see it while the distro is stopped, and evicting it would both touch the
	 * path (starting the distro) and drop its usage from the totals.
	 */
	private reconcilePreloadedAgainstDiscovery(preloaded: SessionFilePreload[], sessionFiles: string[], isStoppedWsl: (filePath: string) => boolean): SessionFilePreload[] {
		if (this.isSampleDataModeActive() || this.sessionDiscovery.lastDiscoveryHadError || sessionFiles.length === 0) { return preloaded; }
		const confirmedKeys = new Set(sessionFiles.map(f => _normalizePathForDedup(f)));
		const isConfirmed = (filePath: string): boolean => confirmedKeys.has(_normalizePathForDedup(filePath)) || isStoppedWsl(filePath);
		for (const rawPath of Array.from(this.cacheManager.cache.keys())) {
			if (!isConfirmed(rawPath)) { this.cacheManager.evictUndiscoveredSessionData(rawPath); }
		}
		return preloaded.filter(p => isConfirmed(p.sessionFile));
	}

	/**
	 * Discover all session files, stat them, and load (or cache-hit) their parsed data.
	 * Returns a `SessionFilePreload[]` that both calculateDetailedStats and
	 * calculateUsageAnalysisStats can consume, eliminating a second filesystem scan.
	 */
	private async _preloadSessionFiles(
		cutoffMs: number,
		progressCallback?: (completed: number, total: number) => void,
		editorSet?: Set<string>,
		missBudget?: { remaining: number },
		isLeader: boolean = true
	): Promise<{ sessionFiles: string[]; preloaded: SessionFilePreload[] }> {
		// --- Streaming pipeline: overlap discovery with parsing ---
		// Discovery pushes file batches into a shared queue as each adapter completes.
		// Worker pool drains the queue immediately, starting parsing while discovery continues.
		const queue: string[] = [];
		let readIndex = 0;
		let discoveryDone = false;
		let totalDiscovered = 0;
		let preloaded: SessionFilePreload[] = [];
		let processed = 0;
		const CONCURRENCY = 20;
		this._deferredSessionPreloadCount = 0;

		// Event-driven wakeups: workers that find the queue empty park on the gate
		// instead of polling on a timer, avoiding pointless wake-ups while discovery runs.
		const gate = createWakeupGate();

		const analyzeStartMs = Date.now();

		// Seed the queue from the on-disk cache's known file list before discovery
		// starts (see seedPreloadQueueFromCache doc comment for why).
		const seen = new Set<string>();
		// Which cached paths sit in a WSL distro that is not running now: never stat'ed this refresh.
		const isStoppedWsl = await this.cacheManager.createStoppedWslPathFilter();
		const seededCount = busy.trackSync('queueing cached sessions', () => this.seedPreloadQueueFromCache(queue, seen, cutoffMs, isStoppedWsl, preloaded, editorSet));
		totalDiscovered += seededCount;

		// Discovery fills the queue via onBatch callback
		const discoveryPromise = (async () => {
			try {
				return await this.sessionDiscovery.getCopilotSessionFilesStreaming((batch) => busy.trackSync('queueing found sessions', () => {
					if (editorSet) {
						for (const file of batch) {
							const editor = _withoutEditorVariantReads(() => this.detectEditorSource(file));
							if (editor && editor !== 'Unknown') { editorSet.add(editor); }
						}
					}
					// Normalize with the same key SessionDiscovery.addDedupedBatch() uses across
					// adapters (see seedPreloadQueueFromCache doc comment) so a cache-seeded path
					// that differs only in separator/case from a freshly discovered one is still
					// recognized as the same file, not queued (and counted) twice.
					const newFiles = batch.filter(f => !seen.has(_normalizePathForDedup(f)));
					if (newFiles.length === 0) { return; }
					for (const f of newFiles) { seen.add(_normalizePathForDedup(f)); }
					queue.push(...newFiles);
					totalDiscovered += newFiles.length;
					gate.signal();
				}));
			} finally {
				discoveryDone = true;
				gate.signal();
			}
		})();

		// Worker: consumes from queue, parses each file
		const worker = async () => {
			while (true) {
				if (readIndex >= queue.length) {
					if (discoveryDone) { break; }
					// Park until discovery pushes more work or signals completion. The gate
					// registers the waiter synchronously in this same tick, so no batch can
					// slip in unobserved between the emptiness check and parking.
					await gate.wait();
					continue;
				}
				// Reserve this worker's queue item before awaiting anything below: the length check
				// above and this increment must run in the same synchronous tick (no `await` between
				// them), or multiple workers can pass that check against the same stale `readIndex`
				// — a final batch with fewer items than parked workers — and only the first to resume
				// after acquiring a permit claims a real file; the rest each get `queue[readIndex]`
				// past the end (`undefined`), wasting a permit and never processing anything.
				const sessionFile = queue[readIndex++];
				// Backpressure: hold a permit from a MAX_CONCURRENT_DEFERRED_PARSES-sized semaphore
				// for the whole duration of this file's processing — brief for a normal file,
				// however long it takes for one that gets deferred. Deferring doesn't cancel a slow
				// parse; it keeps running in the background, so without this a run with many slow
				// files accumulates unbounded concurrent work. Unlike racing a plain timer against
				// the old WakeupGate-based wait (which woke every parked worker on one release, and
				// left the losing side of the race registered forever — see git history), this is a
				// real reservation: acquire() hands the freed permit to exactly one waiter per
				// release(), and a timed-out acquire() removes its own registration.
				// A file already being parsed by a still-running background parse from an earlier
				// run is a pure no-op here (processPreloadQueueFileWithCrashLog() used to discover
				// this itself, after a permit was already held) — checked before acquiring so this
				// worker never blocks waiting for a permit only to find out there was nothing to do,
				// competing with genuinely slow parses for the exact capacity this semaphore exists
				// to ration. Normalized like every other cross-batch/cross-run comparison of session
				// paths (see seedPreloadQueueFromCache()'s doc comment): the same physical file can
				// be discovered under a different separator/case spelling than the one the earlier
				// run deferred it under, and a raw-string comparison would miss that, starting a
				// duplicate slow parse instead of recognizing the file as already in flight.
				if (this._deferredSessionPreloadFiles.has(_normalizePathForDedup(sessionFile))) {
					this.debugCrashLog(`deferred ${sessionFile}`);
				} else {
					let release: () => void;
					if (await this._deferredParseSemaphore.acquire(3_000)) {
						release = () => this._deferredParseSemaphore.release();
					} else {
						// The 3s timeout won: every primary permit is held by a parse that has shown no
						// sign of ever finishing (merely slow files settle well within a handful of these
						// waits). Falling back to running unreserved here would let total concurrency
						// creep past the cap by a full worker-pool's width on every such wave — the exact
						// drift the primary semaphore exists to prevent (see git history). Instead, wait
						// (uncapped) on a small, separately bounded reserve — see
						// DEFERRED_PARSE_RESERVE_PERMITS — so the worst case is a bigger but still fixed
						// ceiling, not unbounded growth.
						await this._deferredParseReserve.acquire();
						release = () => this._deferredParseReserve.release();
					}
					const wasDeferred = await this.processPreloadQueueFileWithCrashLog(sessionFile, cutoffMs, preloaded, missBudget, release);
					if (!wasDeferred) {
						release();
					}
				}
				processed++;
				// Until discovery is done its count is only what it found so far, which made the percentage
				// jump back and forth; the previous run's file count is the better total.
				if (progressCallback) { progressCallback(processed, discoveryDone ? totalDiscovered : Math.max(totalDiscovered, this.cacheManager.expectedSessionCount)); }
				// Checkpoint cache periodically during long-running preload. Skipped in sample-data
				// mode for the same reason persistRefreshResult() never saves there — a mid-parse
				// checkpoint writes straight to the shared on-disk snapshot too, bypassing that guard.
				// Leader-only, matching persistRefreshResult()'s invariant (see
				// .github/instructions/vscode-extension.instructions.md) that only the leader writes
				// the shared snapshot during a refresh — a follower checkpointing here was writing a
				// deliberately partial (FOLLOWER_MISS_BUDGET-bounded) in-memory cache to the same
				// shared file the leader is concurrently building, on every one of its own first 25
				// files (a follower never resets lastCheckpointTime, so it always starts past the time
				// threshold).
				if (processed % 25 === 0 && isLeader && !this.isSampleDataModeActive()) {
					this.cacheManager.maybeCheckpointCache();
				}
			}
		};

		// Run discovery and workers concurrently
		const [sessionFiles] = await Promise.all([
			discoveryPromise,
			...Array.from({ length: CONCURRENCY }, () => worker()),
		]);

		preloaded = busy.trackSync('comparing cached and found sessions', () => this.reconcilePreloadedAgainstDiscovery(preloaded, sessionFiles, isStoppedWsl));

		// Defer expired-cache cleanup to avoid blocking discovery/workers startup. Scheduled
		// unconditionally (not only on a successful, non-empty scan) so a cached entry for a file
		// that was genuinely deleted still gets pruned even on a run where every adapter otherwise
		// returned nothing — otherwise it would keep sitting in the cache indefinitely, available
		// for a future boot's cache-only instant paint to resurrect.
		void Promise.resolve().then(() => this.cacheManager.clearExpiredCache());

		if (sessionFiles.length === 0) {
			// `sessionFiles` only reflects this run's adapter discovery — it does not include the
			// cache-seeded backlog (see seedPreloadQueueFromCache()). If adapters transiently
			// returned nothing (e.g. every adapter errored) while the cache still holds valid,
			// already-processed entries, `preloaded` can be non-empty here; returning it (instead
			// of hardcoding []) keeps those real, already-computed results instead of discarding
			// them and regressing the instant cache-only paint back to zero stats.
			if (preloaded.length === 0) {
				this.warn('⚠️ No session files found - Have you used GitHub Copilot Chat yet?');
			}
			return { sessionFiles, preloaded };
		}

		this.logPreloadSessionFileSummary(sessionFiles, preloaded, analyzeStartMs);

		return { sessionFiles, preloaded };
	}

	private logPreloadSessionFileSummary(sessionFiles: string[], preloaded: SessionFilePreload[], analyzeStartMs: number): void {
		this.log(`📊 Analyzed ${sessionFiles.length} session file(s)`);
		this.log(`📦 Preloaded ${preloaded.length}/${sessionFiles.length} session file(s) within date range in ${((Date.now() - analyzeStartMs) / 1000).toFixed(1)}s`);
		if (this._deferredSessionPreloadCount > 0) {
			this.warn(`⏳ Deferred ${this._deferredSessionPreloadCount} slow session parse(s) to the background`);
		}
	}

	/**
	 * Wraps processPreloadQueueFile() with crash-safe start/done/error logging
	 * (see debugCrashLog) so a hard native crash mid-scan still leaves a trace of
	 * which file(s) were in flight. A "start" line with no matching "done"/"error"
	 * for the same file means the process died while processing it.
	 *
	 * Callers only reach this once the worker loop has already confirmed `sessionFile` isn't
	 * still being handled by an earlier run's deferred parse — see that loop's own
	 * `_deferredSessionPreloadFiles` check, made before acquiring a permit for exactly this file.
	 *
	 * `release` is the permit worker() acquired for this file (from whichever pool — the primary
	 * semaphore or the reserve, see their declarations), called exactly once total regardless of
	 * outcome: either here-and-now by the caller when this returns `false` (not deferred), or
	 * later by deferSessionPreloadRefresh() once the deferred parse itself finishes, when this
	 * returns `true` and ownership has transferred.
	 */
	private async processPreloadQueueFileWithCrashLog(sessionFile: string, cutoffMs: number, preloaded: SessionFilePreload[], missBudget: { remaining: number } | undefined, release: () => void): Promise<boolean> {
		this.debugCrashLog(`start ${sessionFile}`);
		const processing = this.processPreloadQueueFile(sessionFile, cutoffMs, preloaded, missBudget);
		const operation = `Parsing session "${sessionFile}"`;
		try {
			await _withTimeout(processing, CopilotTokenTracker.SESSION_PRELOAD_TIMEOUT_MS, operation);
			this.debugCrashLog(`done  ${sessionFile}`);
			return false;
		} catch (e) {
			if (e instanceof _TimeoutError) {
				this.debugCrashLog(`deferred ${sessionFile}`);
				this._deferredSessionPreloadCount++;
				this.deferSessionPreloadRefresh(sessionFile, processing, release);
				return true;
			}
			this.debugCrashLog(`error ${sessionFile}: ${e}`);
			return false;
		}
	}

	/**
	 * Keeps a timed-out preload alive without holding the initial statistics pass. Once every
	 * deferred parse has filled its cache entry, a single refresh incorporates those results.
	 */
	private deferSessionPreloadRefresh(sessionFile: string, processing: Promise<void>, release: () => void): void {
		// Normalized key: see the worker loop's matching _deferredSessionPreloadFiles.has() check —
		// the same physical file can be discovered under a different separator/case spelling by a
		// later run, and a raw-string key would make that lookup miss this entry.
		const deferredKey = _normalizePathForDedup(sessionFile);
		this._deferredSessionPreloadFiles.add(deferredKey);
		const settled = processing
			.then(() => this.debugCrashLog(`done(background)  ${sessionFile}`))
			.catch(error => this.debugCrashLog(`error(background) ${sessionFile}: ${error}`))
			.finally(() => {
				this._deferredSessionPreloadFiles.delete(deferredKey);
				this._deferredSessionPreloadPromises.delete(sessionFile);
				// The worker that started this file didn't release its permit because this parse
				// turned out to be deferred (see processPreloadQueueFileWithCrashLog) — release it
				// now that the background work it was held for has actually finished.
				release();
				if (this._deferredSessionPreloadFiles.size === 0) {
					this.scheduleDeferredSessionRefresh();
				}
			});
		this._deferredSessionPreloadPromises.set(sessionFile, settled);
	}

	/**
	 * Resolves once every deferred parse in flight at the moment this is called has settled — a
	 * snapshot of `_deferredSessionPreloadPromises`, not a live wait: a parse that starts fresh
	 * after this snapshot is taken is not included. clearCache() accounts for that itself by
	 * looping this call together with its in-flight-refresh wait until one full pass finds nothing
	 * left outstanding, rather than relying on a single call here to be enough — awaiting real,
	 * I/O-bound parses yields to the event loop for real time, long enough for an unrelated
	 * timer-triggered refresh to start and defer parses of its own in between. Used by clearCache()
	 * so a deferred parse from a refresh that already returned cannot call setCachedSessionData()
	 * after the clear and silently repopulate the cache it just emptied.
	 */
	private async awaitAllDeferredParses(): Promise<void> {
		if (this._deferredSessionPreloadPromises.size === 0) { return; }
		await Promise.all(this._deferredSessionPreloadPromises.values());
	}

	private scheduleDeferredSessionRefresh(): void {
		if (this._deferredSessionRefreshTimer || this._disposed) { return; }
		this._deferredSessionRefreshTimer = setTimeout(() => {
			this._deferredSessionRefreshTimer = undefined;
			if (this._disposed) { return; }
			if (this._updateTokenStatsInFlight) {
				void this._updateTokenStatsInFlight.finally(() => this.scheduleDeferredSessionRefresh());
				return;
			}
			void this.updateTokenStats(true, true);
		}, 0);
		if (typeof this._deferredSessionRefreshTimer.unref === 'function') {
			this._deferredSessionRefreshTimer.unref();
		}
	}

	private async processPreloadQueueFile(sessionFile: string, cutoffMs: number, preloaded: SessionFilePreload[], missBudget?: { remaining: number }): Promise<void> {
		const fileStats = await this.statSessionFile(sessionFile);
		const mtime = fileStats.mtime.getTime();
		const fileSize = fileStats.size;
		const forceStartupOpenCodeLoad = this._startupOpenCodeDbMisses.has(sessionFile);
		if (mtime < cutoffMs && !forceStartupOpenCodeLoad) { return; }
		const cachedData = this.getCachedSessionData(sessionFile);
		const wasCached = isFullCacheHit(cachedData, mtime, fileSize);
		if (forceStartupOpenCodeLoad && wasCached) {
			this._startupOpenCodeDbMisses.delete(sessionFile);
		}
		// Follower mode (missBudget defined): avoid the N-windows-parse-everything
		// stampede. Serve cache hits freely, but only parse a bounded number of
		// cache-miss files; skip the rest until the leader publishes a snapshot.
		if (!wasCached && missBudget && !forceStartupOpenCodeLoad) {
			// Below zero marks that a file was skipped, so the resulting stats are partial.
			if (missBudget.remaining <= 0) { missBudget.remaining = -1; return; }
			missBudget.remaining--;
		}
		const sessionData = await this.getSessionFileDataCached(sessionFile, mtime, fileSize);
		await _primeSessionEditorVariant(sessionFile, mtime); // so the label lookups from here on need no synchronous read
		// Avoid the expensive full getSessionFileDetails parse (which calls _reconstructJsonlStateAsync
		// for delta-based .jsonl files) during the hot preloading loop. Use the detail cache when
		// already populated (e.g. warm run), or fall back to a lightweight stub built from sessionData.
		// The details panel fetches full details on demand; repository is not needed for stats.
		const details = this.isSessionDataCountable(sessionFile, sessionData)
			? ((await this.getSessionFileDetailsFromCache(sessionFile, fileStats)) ?? this.buildMinimalPreloadDetails(sessionFile, fileStats, sessionData))
			: undefined;
		preloaded.push({ sessionFile, mtime, fileSize, sessionData, wasCached, details } as SessionFilePreload);
		if (forceStartupOpenCodeLoad) {
			this._startupOpenCodeDbMisses.delete(sessionFile);
		}
		if (!wasCached) {
			// Yield after CPU-intensive cache-miss work to keep VS Code responsive
			await yieldToEventLoop();
		}
	}

	/** Whether a cached session file feeds the totals: has interactions, or is a sub-agent transcript with tokens (issue #2834). */
	private isSessionDataCountable(sessionFile: string, sessionData: Pick<SessionFileCache, 'tokens' | 'actualTokens' | 'interactions'>): boolean {
		const tokens = (sessionData.actualTokens ?? 0) > 0 ? sessionData.actualTokens! : sessionData.tokens;
		return sessionContributesToTotals({ tokens, interactions: sessionData.interactions, file: sessionFile });
	}

	/**
	 * Build a lightweight SessionFileDetails stub from already-computed sessionData.
	 * Used during preloading to avoid re-parsing files just to extract repository info.
	 * The full parse (including repository) is deferred to the details panel on demand.
	 */
	private buildMinimalPreloadDetails(sessionFile: string, stat: import('fs').Stats, sessionData: SessionFileCache): SessionFileDetails {
		const details: SessionFileDetails = {
			file: sessionFile,
			size: stat.size,
			modified: stat.mtime.toISOString(),
			interactions: sessionData.interactions,
			tokens: sessionData.actualTokens || sessionData.tokens || 0,
			contextReferences: sessionData.usageAnalysis?.contextReferences ?? this.createEmptyContextRefs(),
			firstInteraction: sessionData.firstInteraction ?? null,
			lastInteraction: sessionData.lastInteraction ?? null,
			editorSource: this.detectEditorSource(sessionFile),
			title: sessionData.title,
			repository: sessionData.repository,
			...(sessionData.subAgentCalls ? { subAgentCalls: sessionData.subAgentCalls } : {}),
			...(sessionData.modelUsage && Object.keys(sessionData.modelUsage).length > 0 ? { modelUsage: sessionData.modelUsage } : {}),
		};
		this.enrichDetailsWithEditorInfo(sessionFile, details);
		return details;
	}

	/**
	 * Starts the once-daily worktree scan and the hourly cloud-agent and repository-PRs snapshots,
	 * piggybacking on the refresh-leader election: only the leader may start them, and they run detached.
	 * Called when a refresh has published or failed, since next to it they competed with the first
	 * parse for disk and CPU. A superseded refresh leaves it to the run that replaces it.
	 */
	private startLeaderBackgroundScans(): void {
		void this.worktrees.maybeStartBackgroundWorktreeScan();
		void busy.track('cloud agent snapshot', () => this.githubActivity.maybeRefreshAgentSessions());
		void busy.track('pull request snapshot', () => this.githubActivity.maybeRefreshRepoPrStats());
	}

	private async _runUpdateTokenStats(silent: boolean): Promise<DetailedStats | undefined> {
		// Ensure the initial cache load from disk has completed before parsing.
		if (this._cacheLoadPromise) {
			try { await this._cacheLoadPromise; } catch { /* already logged in loadCacheFromStorage */ }
		}

		// Warm the in-memory cache from any newer snapshot another window published,
		// so most files become cache hits and parsing is skipped.
		try { await this.cacheManager.loadSharedSnapshotIfChanged(); }
		catch (err) { this.warn(`Failed to warm cache from shared snapshot: ${err}`); }

		// Elect a refresh leader. The single window in a lone-window setup always
		// wins, so its behaviour is unchanged. With multiple windows, only the leader
		// performs the heavy parse and publishes the snapshot; followers parse at most
		// a small budget of newly-changed files and reload the leader's snapshot.
		let isLeader = false;
		try { isLeader = await this.cacheManager.acquireRefreshLock(); }
		catch (err) { this.warn(`Failed to acquire refresh lock, proceeding as leader: ${err}`); isLeader = true; }
		await this.beginRefreshTurn(isLeader);

		try {
			return await this._runRefreshCore(silent, isLeader);
		} catch (error) {
			this.error('Error updating token stats:', error);
			if (isLeader) { this.startLeaderBackgroundScans(); }
			this.endProvisionalStats();
			this.statusBar.setStatusBarText(l10n.t('statusBar.tokenError'));
			this.statusBar.statusBarItem.tooltip = l10n.t('statusBar.errorTooltip');
			// A genuine throw here (unlike publishRefreshResult() returning false for a
			// superseded run, which never reaches this catch) means no later refresh is already
			// under way to resolve a panel left waiting on this one — see showDetails()/
			// showEnvironmental()'s isRefreshSuperseded() branch, which deliberately leaves a
			// superseded run's panel registered for exactly such a replacement to publish into.
			// Without this, a panel whose refresh genuinely failed while it was in the "stay on
			// the loading screen, a replacement will handle it" state would never get one.
			this.resolveStuckLoadingPanelsAsFailed();
			return undefined;
		} finally {
			if (isLeader) {
				// Deliberately NOT stopping the heartbeat yet: it renews the refresh-lock's
				// timestamp every 30s so a legitimately long save/checkpoint here isn't mistaken for
				// an abandoned lock by handleExistingLock()'s 5-minute staleness check. Stopping it
				// before these awaits (as this used to) leaves the lock's timestamp frozen for their
				// entire duration — a slow enough snapshot write (a large cache, a slow filesystem)
				// could then let another window break the lock and start its own leader cycle while
				// this window is still mid-save, the exact stale-snapshot race this wait exists to
				// prevent in the first place.
				//
				// Await this cycle's own end-of-refresh snapshot save (if this run reached
				// persistRefreshResult()) before releasing the lock — see
				// _pendingLeaderSnapshotSave's own doc comment for why releasing first is unsafe.
				if (this._pendingLeaderSnapshotSave) {
					await this._pendingLeaderSnapshotSave;
					this._pendingLeaderSnapshotSave = undefined;
				}
				// Also await a still-running *periodic* mid-parse checkpoint (maybeCheckpointCache(),
				// fire-and-forget, holds the same cache lock persistRefreshResult()'s save needs) —
				// otherwise that checkpoint can still be serializing when the refresh-leader lock is
				// released here. A new leader elected in the gap would then lose its own save to that
				// same lock too, leaving the older, partial checkpoint as the on-disk snapshot even
				// though a full refresh (this one or the new leader's) has already completed.
				await this.cacheManager.awaitInFlightCheckpoint();
				this.stopRefreshHeartbeat();
				try { await this.cacheManager.releaseRefreshLock(); }
				catch (err) { this.warn(`Failed to release refresh lock: ${err}`); }
			} else {
				this.stopRefreshHeartbeat();
			}
		}
	}

	/**
	 * No full-year data yet, none being built (currentFullDailyStats stays empty until a walk ends, so on a cold cache
	 * every refresh meanwhile used to start another walk over every session file), and no open Chart building its own.
	 */
	private fullYearBackfillWanted(): boolean {
		return !this.currentFullDailyStats && this._pendingFullYearBackfills.size === 0 && !this.panels.chart;
	}

	/**
	 * Whether this run's discovery can't be trusted to be complete, and the one-time full-year
	 * chart backfill (calculateDailyStats(365, sessionFiles)) must therefore be skipped.
	 *
	 * Two cases: the "sessionFiles came back empty but we still have real cached data" case (see
	 * reconcilePreloadedAgainstDiscovery()), or lastDiscoveryHadError — set whenever any single
	 * adapter throws, even if other adapters still returned a non-empty partial sessionFiles list.
	 * Either way, calculateDailyStats(365, sessionFiles) would compute and store a
	 * truncated/incomplete year and, since an empty *or partial* array is truthy, showChart()'s
	 * `!!this.currentFullDailyStats` / `?? this.currentDailyStats` checks would treat that as complete
	 * data and get stuck instead of falling back to the real 30-day stats or retrying on a later,
	 * successful refresh. A genuine first-ever user with zero session files (sessionFiles and the
	 * cache both empty, no discovery error) is unaffected.
	 *
	 * "We still have real cached data" is judged by the cache itself, not `preloaded` — `preloaded`
	 * only holds entries within `fileLoadCutoffMs` (~30 days), far narrower than this 365-day
	 * backfill. A dormant user with real data older than that window would have an empty `preloaded`
	 * on a transient empty-discovery run too, and still hit the exact bug this guard exists to avoid
	 * if only `preloaded` were checked.
	 */
	private isDiscoveryUntrustworthyForBackfill(sessionFiles: string[], preloaded: SessionFilePreload[]): boolean {
		return this.sessionDiscovery.lastDiscoveryHadError
			|| (sessionFiles.length === 0 && (preloaded.length > 0 || this.cacheManager.cache.size > 0));
	}

	/**
	 * Captures the generation this refresh's inputs belong to.
	 *
	 * Also republishes it as the in-flight run's generation: updateTokenStats() registered its own
	 * capture before the cache load, snapshot warm and leader election this runs after, so a clear
	 * landing in that preamble would otherwise leave a later caller declining to coalesce onto a
	 * run that is in fact going to publish current data — and paying for a second full parse.
	 */
	private beginRefreshGeneration(): number {
		this._updateTokenStatsInFlightGeneration = this._cacheGeneration;
		return this._cacheGeneration;
	}

	/**
	 * Whether a cache clear landed after this refresh gathered its inputs.
	 *
	 * The per-cache stamps make a later *read* of a superseded result recompute, but nothing in
	 * them stops the run that produced it from publishing: updateDetailsPanelIfOpen(),
	 * updateAnalysisPanelIfOpen() and updateEnvironmentalPanelIfOpen() post straight to their
	 * panels, and no second refresh is started behind them. A run that fails this publishes
	 * nothing at all — `_hasCompletedRealRefresh` included, since that flag tells the instant paint
	 * that verified data has already reached the status bar.
	 *
	 * This keys on `_cacheGeneration` itself, not on the per-cache stamps, so a *scoped*
	 * invalidation trips it too: refreshAnalysisPanel() bumps the same global counter while
	 * meaning to invalidate usage-analysis state only, and carries the daily/full-year stamps
	 * across its bump for exactly that reason. A token refresh in flight across one of those is
	 * therefore discarded even though its inputs are fine — never wrong data, but a redundant
	 * parse, since that method's own trailing updateTokenStats() then starts a fresh run.
	 * Narrowing this wants a clear-generation the emptying writers (clearCache(),
	 * runLocalViewRegression()) bump and the scoped ones do not; deliberately not built here.
	 */
	isRefreshSuperseded(startedAtGeneration: number): boolean {
		if (isComputedStatsCurrent(startedAtGeneration, this._cacheGeneration)) { return false; }
		this.log('Refresh superseded by a cache invalidation; discarding its results');
		return true;
	}

	/**
	 * Whether a publication belonging to `originGeneration` may still reach a panel.
	 *
	 * The outer gates in publishRefreshResult() run *between* helpers, which is too late for a
	 * helper that awaits and then publishes on its way back: updateAnalysisPanelIfOpen() posts
	 * after calculateUsageAnalysisStats(), computeAndUploadFluencyScore() renders the Maturity
	 * panel after calculateMaturityScores(), and evaluateAndSurfaceInsights() posts after writing
	 * globalState. A clear landing inside any of those is already on screen by the time the caller
	 * re-checks. So each of them asks this immediately before publishing.
	 *
	 * `undefined` means the caller is not part of a generation-owned refresh (showUsageAnalysis()
	 * and friends), and is always allowed to publish.
	 */
	mayPublishAt(originGeneration: number | undefined): boolean {
		return originGeneration === undefined || isComputedStatsCurrent(originGeneration, this._cacheGeneration);
	}

	/** Publishes a detailed-stats result, stamped with the generation its inputs were gathered in. */
	private recordDetailedStats(stats: DetailedStats, originGeneration: number): void {
		this.lastDetailedStats = stats;
		this._statsGeneration.detailed = originGeneration;
	}

	/**
	 * Publishes one refresh's verified result, abandoning the sequence as soon as a cache clear
	 * supersedes it.
	 *
	 * The generation is re-checked at every async boundary, not only on entry. Between the first
	 * check and the last step this awaits calculateUsageAnalysisStats(), calculateMaturityScores()
	 * and the insight pass — each long enough for a clearCache() to land — and everything after
	 * such a bump (the Environmental panel, the persisted snapshot) would otherwise carry pre-clear
	 * data that the clear waiting on this run is about to recompute anyway. What has already been
	 * posted when a bump lands cannot be unposted, but every cache this writes is stamped with the
	 * superseded generation, so no later read treats any of it as current.
	 *
	 * Returns false once superseded, so the caller reports the run as having published nothing.
	 */
	private async publishRefreshResult(result: RefreshPublication, startedAtGeneration: number): Promise<boolean> {
		const { detailedStats, dailyStats, preloaded, silent, isLeader } = result;
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }
		// Set as soon as the verified result exists, before any of the (some awaited, some
		// network-bound — see computeAndUploadFluencyScore below) publication steps that follow.
		// renderInstantStatsFromCache() (if still in flight) checks this right before committing
		// its own, older cache-only results — it must never see this as false once real data has
		// already started being published, or it can overwrite an already-correct status bar.
		this._hasCompletedRealRefresh = true;
		this.statsLoading.set(result.partial);
		this.lastDailyStats = dailyStats;
		this._statsGeneration.daily = startedAtGeneration;
		// A partial (follower-budget) run did not read its whole window, so it cannot renew the
		// Efficiency sample; the merge then retires it as before.
		const { last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(new Date());
		this.mergeIntoFullDailyStats(dailyStats, startedAtGeneration,
			result.partial ? undefined : { preloaded, discovered: result.discovered, cutoffMs: Math.min(last30DaysStartMs, lastMonthStartMs) });
		// Recorded *before* the panels publish, not after. _buildAnalysisUpdateData() and the
		// initial Usage Analysis payload both read monthBillingGroupCosts through
		// currentDetailedStats, and that accessor reads empty until this stamp lands — so
		// publishing first dropped the AI Billing Coverage section from the very refresh
		// that was holding the figure.
		this.recordDetailedStats(detailedStats, startedAtGeneration);

		this.statusBar.updateStatusBarAndTooltip(detailedStats);
		this.chartPanel.updateChartPanelIfOpen(silent);
		// Everything Details and Environmental show is known by now, so they are published before the
		// steps below: those took minutes on a machine with thousands of sessions (usage analysis and
		// fluency scoring run on every non-silent refresh, whether or not their panels are open), and
		// evaluateAndSurfaceInsights() can wait for the user to answer a toast. Until then both
		// panels sat on the loading screen, or on older numbers, while the status bar was already current.
		this.detailsPanel.updateDetailsPanelIfOpen(detailedStats, silent);
		this.environmentalPanel.updateEnvironmentalPanelIfOpen(detailedStats, silent);

		await this.usageAnalysisPanel.updateAnalysisPanelIfOpen(silent, preloaded, startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }
		await this.computeAndUploadFluencyScore(silent, preloaded, startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }

		// Before the insight pass, which can wait on a toast the user never answers.
		if (isLeader) { this.startLeaderBackgroundScans(); }
		await this.insights.evaluateAndSurfaceInsights(startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }

		this.log(`Updated stats - Today: ${detailedStats.today.tokens}, Last 30 Days: ${detailedStats.last30Days.tokens}`);
		this.persistRefreshResult(isLeader);
		this._lastPublishedRefreshGeneration = startedAtGeneration;
		return true;
	}

	/**
	 * Flushes any dirty cache state left behind by a previous leader cycle before
	 * resetCheckpointCounters() zeroes the counter that is its only record of being unpersisted.
	 *
	 * A leader cycle that throws (see _runUpdateTokenStats's catch) never reaches
	 * persistRefreshResult() — its only other chance to checkpoint is the periodic every-25-files
	 * call in _preloadSessionFiles(), so up to 24 parsed-but-uncheckpointed files can be left
	 * dirty when it fails. Without this, the next cycle's unconditional resetCheckpointCounters()
	 * zeroed that dirty count while the underlying entries were still only in memory: a
	 * cache-hit-only next cycle (nothing new to re-dirty the counter) would then never checkpoint
	 * them again, so a crash before some unrelated future write finally does would lose parses
	 * that had, in fact, already succeeded.
	 *
	 * Only resets once nothing is left dirty. If the flush itself is skipped or fails (e.g. another
	 * window holds the cache lock), the counters are left untouched rather than reset — this cycle's
	 * own threshold-based checkpointing then still owns that debt instead of it being silently
	 * forgotten.
	 */
	private async flushPendingCheckpointBeforeReset(): Promise<void> {
		await this.cacheManager.awaitInFlightCheckpoint();
		if (this.cacheManager.hasUnflushedCheckpointWork()) {
			await this.cacheManager.forceCheckpointCache();
		}
		if (this.cacheManager.hasUnflushedCheckpointWork()) {
			this.log('Pending cache checkpoint from a previous cycle could not be flushed; leaving checkpoint counters intact so this cycle retries it');
			return;
		}
		this.cacheManager.resetCheckpointCounters();
	}

	/** Core discover → parse → compute → render → persist pass for one refresh. */
	private async _runRefreshCore(silent: boolean, isLeader: boolean): Promise<DetailedStats | undefined> {
		this.log(isLeader ? 'Updating token stats (leader)...' : 'Updating token stats (follower)...');
		// Covers the whole cycle below (discovery + preload/parse + stats), not just discovery —
		// see the completion log near this method's return.
		const refreshStartMs = Date.now();
		// Captured before the preload: this run's output belongs to the generation its inputs were
		// gathered in, not the one each later calculation starts in (see calculateUsageAnalysisStats).
		const startedAtGeneration = this.beginRefreshGeneration();

		// Reset checkpoint counters at the start of each refresh cycle — but only once any
		// unpersisted work from a previous cycle (e.g. one that threw before persistRefreshResult()
		// ever ran) has actually reached disk. See flushPendingCheckpointBeforeReset().
		if (isLeader) {
			await this.flushPendingCheckpointBeforeReset();
		}

		const { last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(new Date());
		const fileLoadCutoffMs = Math.min(last30DaysStartMs, lastMonthStartMs);

		this._loadingEditors = [];
		this.sendLoadingPanelMessage({ command: 'loadingStep', step: 'discovering' });
		this.statusBar.showLoadingTooltipForStep('discovering', silent);

		// Streaming pipeline: discovery and parsing run concurrently.
		// Workers start processing files as each adapter batch arrives.
		const discoveredEditorSet = new Set<string>();
		const progressCallback = this.buildProgressCallback(silent, () =>
			[...discoveredEditorSet].map(name => ({ icon: this.getEditorIconForLoader(name), name }))
		);
		const missBudget = isLeader ? undefined : { remaining: CopilotTokenTracker.FOLLOWER_MISS_BUDGET };
		const { sessionFiles, preloaded } = await busy.track('finding and reading sessions', () => this._preloadSessionFiles(fileLoadCutoffMs, progressCallback, discoveredEditorSet, missBudget, isLeader));
		if (!isLeader && preloaded.length < sessionFiles.length) {
			this.log(`Follower with cold cache: stats below are partial (${preloaded.length}/${sessionFiles.length} files within date range parsed within the follower budget). Will resync once the leader publishes its snapshot.`);
		}
		try {
			await this.startupNotices.storeDiscoveredEditorsAndNotify(discoveredEditorSet);
		} catch (error) {
			this.warn(`Failed to update seen-editor state: ${error}`);
		}

		this.sendLoadingPanelMessage({
			command: 'loadingStep', step: 'computing',
			percentage: EfficiencyPanel.REFRESH_STATS_STEP_PCT, label: l10n.t('loading.refresh.calculatingStats'),
		});
		this.statusBar.showLoadingTooltipForStep('computing', silent);

		// No per-file progress from here to the end of the save: keep the leader's locks alive meanwhile.
		const endBusy = this.cacheManager.beginRefreshBusy();
		const { stats: detailedStats, dailyStats } = await this.calculateDetailedStats(undefined, preloaded);
		const published = await this.publishRefreshResult(
			{ detailedStats, dailyStats, preloaded, silent, isLeader, partial: (missBudget?.remaining ?? 0) < 0, discovered: sessionFiles }, startedAtGeneration,
		);
		endBusy();
		if (!published) { return undefined; }

		const refreshElapsedSec = ((Date.now() - refreshStartMs) / 1000).toFixed(1);
		this.log(`⏱️ Full refresh (${isLeader ? 'leader' : 'follower'}) completed in ${refreshElapsedSec}s: ${sessionFiles.length} session file(s) discovered, ${preloaded.length} loaded`);

		// Skip the one-time full-year backfill when this run's discovery can't be trusted to be
		// complete — see isDiscoveryUntrustworthyForBackfill() for why. Leader-only: unlike the
		// regular refresh above, calculateDailyStats() has no missBudget/follower awareness at all —
		// it reparses every discovered session file unconditionally. Running it on every follower
		// window's first refresh would launch a full, unbounded reparse in parallel with the leader's
		// own preload, defeating FOLLOWER_MISS_BUDGET's stampede protection and the very cold-boot
		// cost this PR exists to cut. A follower that skips this still renders correctly: every
		// lastFullDailyStats read elsewhere already falls back to lastDailyStats or computes its own
		// full-year data lazily on demand (e.g. when Chart is opened).
		if (isLeader && this.fullYearBackfillWanted() && !this.isDiscoveryUntrustworthyForBackfill(sessionFiles, preloaded)) {
			// Tracked (not just detached) so clearCache() can wait it out — see
			// _pendingFullYearBackfills' own doc comment.
			this.trackFullYearBackfill(this.calculateDailyStats(365, sessionFiles));
		}

		return detailedStats;
	}

	/**
	 * Persist results after a refresh. Only the leader publishes the shared
	 * snapshot (so a follower's partial cache can never regress it); a follower
	 * instead schedules a bounded resync to pick up the leader's snapshot.
	 *
	 * Never persists during sample-data mode (runLocalViewRegression(), the visual-view-diff
	 * harness): that refresh's cache entries are fixture data, parsed under the SAME 'dev' cache
	 * identity a real debug session uses (getCacheIdentifier() doesn't distinguish sample runs).
	 * Saving them to the shared on-disk snapshot would let them survive past
	 * localRegressionSampleDataDir being restored to '' — the cache-only instant paint and
	 * cache-seeded preload queue (see isSampleDataModeActive()'s doc comment) read that same
	 * snapshot directly on the *next* normal boot and would then display fixture data as real
	 * stats. The regression tool only needs its results in memory (lastDetailedStats etc.) for
	 * that one verification pass, never on disk.
	 */
	private persistRefreshResult(isLeader: boolean): void {
		if (isLeader) {
			if (this.isSampleDataModeActive()) { return; }
			// Tracked (not just detached) so _runUpdateTokenStats()'s finally can await it before
			// releasing the refresh-leader lock — see _pendingLeaderSnapshotSave's own doc comment.
			//
			// The `false` a lock-contended or failed save resolves with is deliberately not handled
			// here (no retry, no explicit branch): saveAndAccountForRefresh() already leaves the
			// dirty count intact on that outcome (see its own doc comment), and
			// flushPendingCheckpointBeforeReset() — run at the start of every subsequent leader
			// cycle, before that cycle resets those same counters — forces a checkpoint for exactly
			// that leftover debt. A skipped save here is retried within one refresh cycle, never
			// silently dropped.
			this._pendingLeaderSnapshotSave = (async () => {
				try { await this.cacheManager.saveAndAccountForRefresh(); }
				catch (err) { this.warn(`Failed to save cache: ${err}`); }
			})();
		} else {
			this.scheduleFollowerResync();
		}
	}

	/**
	 * Start (leader) or clear (follower) the periodic heartbeat that renews the
	 * refresh leader lock so a legitimately long parse is not treated as stale by
	 * another window. Progress reported by the parse (buildProgressCallback()) is
	 * written along with it, so a leader that is alive but stuck is taken over.
	 *
	 * A leader then takes its machine-wide parse turn: it waits (bounded) for another VS Code
	 * edition's or the desktop app's in-progress parse and reuses a compatible peer snapshot (see
	 * src/machineParseLock.ts). releaseRefreshLock() ends that turn. Never in sample-data mode,
	 * whose fixture parse must neither wait on nor mix with real data.
	 */
	private async beginRefreshTurn(isLeader: boolean): Promise<void> {
		this.cacheManager.startLeaderHeartbeat(isLeader);
		if (isLeader && !this.isSampleDataModeActive()) { await this.cacheManager.coordinateCrossHostParse(); }
	}

	private stopRefreshHeartbeat(): void {
		this.cacheManager.stopLeaderHeartbeat();
	}

	/**
	 * Bounded retry chain for a follower window that started before a snapshot
	 * existed. Periodically reloads the shared snapshot; once the leader publishes
	 * fresher data, triggers a single recompute and stops. Capped to avoid looping.
	 */
	private scheduleFollowerResync(retriesLeft: number = CopilotTokenTracker.FOLLOWER_RESYNC_MAX_RETRIES): void {
		if (this._followerResyncTimer) { return; }
		if (retriesLeft <= 0) { this.endProvisionalStats(); return; }
		this._followerResyncTimer = setTimeout(() => {
			this._followerResyncTimer = undefined;
			void (async () => {
				let merged = 0;
				try { merged = await this.cacheManager.loadSharedSnapshotIfChanged(); }
				catch { /* best-effort */ }
				if (merged > 0) {
					// Leader published fresher data — recompute once with the warm cache.
					void this.updateTokenStats(true, true);
					return;
				}
				this.scheduleFollowerResync(retriesLeft - 1);
			})();
		}, CopilotTokenTracker.FOLLOWER_RESYNC_DELAY_MS);
		if (typeof this._followerResyncTimer.unref === 'function') { this._followerResyncTimer.unref(); }
	}

	buildProgressCallback(
		silent: boolean,
		getEditors?: () => { icon: string; name: string }[],
		send: (msg: object) => void = (msg) => this.sendLoadingPanelMessage(msg),
	): (completed: number, total: number) => void {
		// Always build a callback regardless of `silent` so that a silent background
		// refresh that coalesces with an open loading panel still sends progress
		// messages to it.  Status-bar updates remain gated on !silent; loading-panel
		// messages are gated inside sendLoadingPanelMessage (checks
		// _detailsPanelIsLoading), so they are only delivered when the panel is
		// actually visible.
		let parsingStepNotified = false;
		let lastProgressSentMs = 0;
		let lastPercentage = -1;
		return (completed: number, total: number) => {
			this.cacheManager.noteRefreshProgress(); // keeps the leader's locks from looking hung
			const percentage = Math.round((completed / total) * 100);
			if (!silent) {
				// Only touch the status bar text when the rounded percentage actually
				// changes, to avoid needless status-bar relayout on every callback.
				// With numbers already on show they stay: a percentage in their place hid them for the whole refresh.
				if (percentage !== lastPercentage && !this.currentDetailedStats) {
					lastPercentage = percentage;
					this.statusBar.setStatusBarText(l10n.t('statusBar.analyzingLogs', percentage.toString()));
				}
			}
			if (!parsingStepNotified) {
				parsingStepNotified = true;
				const editors = getEditors?.() ?? [];
				this._loadingEditors = editors;
				const msg: Record<string, unknown> = { command: 'loadingStep', step: 'parsing', total, editors };
				send(msg);
				if (!silent) {
					// Set the hover tooltip exactly once when parsing starts, using the
					// indeterminate (self-animating SMIL) variant. The tooltip is never
					// reassigned during parsing, so the hover popup no longer flickers on
					// every progress redraw — the previous per-500ms reassignment forced
					// VS Code to rebuild the hover and reload the data-URI <img>. The live
					// climbing percentage stays visible in the status bar text instead.
					// Skip entirely when the loading panel is already open — it shows progress itself.
					if (!this.detailsPanel._detailsPanelIsLoading) {
						this.statusBar.showLoadingTooltipForStep('parsing', silent);
					}
				}
			}
			// The hover popup intentionally stays put during parsing; only the live
			// webview panel (if open) receives incremental progress updates.
			const now = Date.now();
			if (now - lastProgressSentMs >= 500 || completed === total) {
				lastProgressSentMs = now;
				const editors = getEditors?.() ?? [];
				send({ command: 'loadingProgress', completed, total, percentage, editors });
			}
		};
	}

	/** Maps known editor display names to emoji icons for the loader animation. */
	getEditorIconForLoader(editorName: string): string {
		return getEditorIconByName(editorName);
	}

	/**
	 * Splices a just-computed 30-day window into the cached full year.
	 *
	 * `originGeneration` is the generation the incoming rows' inputs were gathered in, and the
	 * merge is refused when it is stale — see mergeDailyStatsIntoFullYear() for why guarding the
	 * destination alone lets pre-clear rows into a current-stamped array.
	 */
	private mergeIntoFullDailyStats(
		dailyStats: DailyTokenStats[], originGeneration: number,
		refreshWindow?: { preloaded: SessionFilePreload[]; discovered: string[]; cutoffMs: number },
	): void {
		const merged = mergeDailyStatsIntoFullYear(
			this.currentFullDailyStats, dailyStats, originGeneration, this._cacheGeneration,
		);
		if (!merged) { return; }
		// The refresh re-read every file in its window, so the Efficiency sample can take the same
		// splice the daily rows just did. Without it every refresh discarded the sample, and the next
		// Efficiency open had to walk all session files again on its own — minutes when that walk
		// collides with a running refresh.
		const sources = refreshWindow && this.spliceEfficiencySessionSources(refreshWindow);
		this.setFullDailyStats(merged, sources ? { sources, generation: originGeneration } : undefined);
	}

	/**
	 * The current Efficiency sample with a refresh's window swapped in: files whose mtime falls
	 * inside the window come from `preloaded`, older ones are kept as they were. An in-window file
	 * the refresh did not return is dropped only when discovery no longer finds it (deleted); one
	 * whose parse errored or was deferred keeps its previous reading. Undefined when there is no
	 * current sample to splice into.
	 */
	private spliceEfficiencySessionSources(
		{ preloaded, discovered, cutoffMs }: { preloaded: SessionFilePreload[]; discovered: string[]; cutoffMs: number },
	): EfficiencySessionSource[] | undefined {
		if (!this.currentEfficiencySessionInputs) { return undefined; }
		// A discovery that hit an error may have missed files that still exist: drop nothing then.
		const discoveryHadError = this.sessionDiscovery.lastDiscoveryHadError;
		const discoveredKeys = new Set(discovered.map(f => _normalizePathForDedup(f)));
		return spliceSessionSample(this.efficiencySessionSources, preloaded, {
			windowCutoffMs: cutoffMs,
			sampleCutoffMs: efficiencySampleCutoffMs(new Date()),
			normalize: _normalizePathForDedup,
			stillExists: key => discoveryHadError || discoveredKeys.has(key),
		});
	}

	/**
	 * Replaces the cached full daily stats, retiring the Efficiency view's
	 * session sample with them.
	 *
	 * The two are charted side by side — daily aggregates supply the volume
	 * series, the session sample the duration/retry/apply/skill series — so a
	 * refresh that renewed only one would hand the webview a payload whose two
	 * halves describe different moments. Assigning through one setter keeps that
	 * impossible rather than merely remembered. A caller that read the session files behind
	 * `stats` passes them as `sessionSample`, renewing the sample instead of retiring it.
	 */
	private setFullDailyStats(stats: DailyTokenStats[], sessionSample?: { sources: EfficiencySessionSource[]; generation: number }): void {
		this.lastFullDailyStats = stats;
		this.setEfficiencySessionSample(sessionSample);
	}

	setEfficiencySessionSample(sample: { sources: EfficiencySessionSource[]; generation: number } | undefined): EfficiencySessionInput[] {
		const inputs = sample ? this.efficiencyPanel.toEfficiencySessionInputs(sample.sources) : undefined;
		this.efficiencySessionSources = sample?.sources ?? [];
		this.lastEfficiencySessionInputs = inputs;
		if (sample) { this._statsGeneration.sessionInputs = sample.generation; }
		return inputs ?? [];
	}

	/** Takes the loading signs down when nothing more is coming: the scan failed, or a follower gave up waiting. */
	private endProvisionalStats(): void {
		if (!this.statsLoading.set(false)) { return; }
		const stats = this.currentDetailedStats;
		if (stats) { this.statusBar.updateStatusBarAndTooltip(stats); }
	}

	private async computeAndUploadFluencyScore(silent: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<void> {
		const freshMaturityData = (!silent || this.panels.maturity)
			? await busy.track('fluency scoring', () => this.calculateMaturityScores(false, preloaded, originGeneration))
			: undefined;
		if (!this.mayPublishAt(originGeneration)) { return; }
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
		if (!this.mayPublishAt(originGeneration)) { return; }
		void (async () => {
			try { await this.backend!.uploadFluencyScoreToSharingServer(settings, scorePayload); }
			catch (err: unknown) { this.warn(`Failed to upload fluency score to sharing server: ${err}`); }
		})();
	}

	private async calculateTokenUsage(): Promise<Pick<TokenUsageStats, 'todayTokens' | 'monthTokens'>> {		const now = new Date();
		const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

		let todayTokens = 0;
		let monthTokens = 0;

		try {
			// Get session files from both workspace and global storage
			const sessionFiles = await this.sessionDiscovery.getCopilotSessionFiles();

			const fileResults = await this.runWithConcurrency(sessionFiles, async (sessionFile) => {
				const fileStats = await this.statSessionFile(sessionFile);
				const mtime = fileStats.mtime.getTime();
				const fileSize = fileStats.size;
				if (mtime < monthStart.getTime()) { return null; }
				const tokens = (await this.getSessionFileDataCached(sessionFile, mtime, fileSize)).tokens;
				return { mtime, tokens };
			});

			for (const r of fileResults) {
				if (!r) { continue; }
				monthTokens += r.tokens;
				if (r.mtime >= todayStart.getTime()) { todayTokens += r.tokens; }
			}
		} catch (error) {
			this.error(l10n.t('error.calculatingTokenUsage'), error);
		}

		return {
			todayTokens,
			monthTokens
		};
	}

	async calculateDetailedStats(progressCallback?: (completed: number, total: number) => void, preloaded?: SessionFilePreload[], provisional = false): Promise<{ stats: DetailedStats; dailyStats: DailyTokenStats[] }> {
		await this.githubActivity.ensureCloudAgentCreditsLoaded();
		const editorTypeOf = (file: string) => provisional ? _withoutEditorVariantReads(() => this.getEditorTypeFromPath(file)) : this.getEditorTypeFromPath(file);
		const now = new Date();
		const { todayUtcKey, monthUtcStartKey, lastMonthUtcStartKey, lastMonthUtcEndKey, last30DaysUtcStartKey, last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(now);
		const fileLoadCutoffMs = Math.min(last30DaysStartMs, lastMonthStartMs);

		let todayStats = makePeriodAccumulator();
		let monthStats = makePeriodAccumulator();
		let lastMonthStats = makePeriodAccumulator();
		let last30DaysStats = makePeriodAccumulator();
		let dailyStatsMap = new Map<string, DailyTokenStats>();

		try {
			let cacheHits = 0; let cacheMisses = 0; let skippedFiles = 0;
			const analysisStartMs = Date.now();

			type SessionDataEntry = { sessionFile: string; sessionData: SessionFileCache; details: SessionFileDetails; mtime: number; wasCached: boolean };
			let sessionDataResults: (SessionDataEntry | null | undefined)[];

			if (preloaded) {
				sessionDataResults = preloaded.map(p => {
					if (!this.isSessionDataCountable(p.sessionFile, p.sessionData) || !p.details) { return null; }
					return { sessionFile: p.sessionFile, sessionData: p.sessionData, details: p.details, mtime: p.mtime, wasCached: p.wasCached };
				});
			} else {
				sessionDataResults = await this.loadSessionDataStandalone(fileLoadCutoffMs, progressCallback);
			}

			const aggregateInputs: SessionAggregateInput[] = [];
			busy.trackSync('collecting session totals', () => { for (const r of sessionDataResults) {
				if (!r) { skippedFiles++; continue; }
				if (r.wasCached) { cacheHits++; } else { cacheMisses++; }
				try {
					aggregateInputs.push({ editorType: editorTypeOf(r.sessionFile), sessionData: r.sessionData, mtime: r.mtime, lastInteraction: r.sessionData.lastInteraction || r.details.lastInteraction, sessionFile: r.sessionFile });
				} catch (fileError) { this.warn(`Error processing session file ${r.sessionFile}: ${fileError}`); }
			} });
			// Sessions whose files are gone keep counting (issue #2728); skipped for sample data.
			if (!this.isSampleDataModeActive()) { aggregateInputs.push(...this.cacheManager.usageHistory.toAggregateInputs(this.cacheManager.cache.keys(), editorTypeOf, fileLoadCutoffMs)); }

			const aggregated = busy.trackSync('adding up session totals', () => aggregatePeriodStats(aggregateInputs, { todayUtcKey, monthUtcStartKey, lastMonthUtcStartKey, lastMonthUtcEndKey, last30DaysUtcStartKey, last30DaysStartMs, lastMonthStartMs }));
			todayStats = aggregated.todayStats; monthStats = aggregated.monthStats;
			lastMonthStats = aggregated.lastMonthStats; last30DaysStats = aggregated.last30DaysStats;
			dailyStatsMap = aggregated.dailyStatsMap; skippedFiles += aggregated.skippedCount;

			const analysisElapsedSec = ((Date.now() - analysisStartMs) / 1000).toFixed(1);
			this.log(`✅ Analysis complete in ${analysisElapsedSec}s: Today ${todayStats.sessions} sessions, Month ${monthStats.sessions} sessions, Last 30 Days ${last30DaysStats.sessions} sessions, Previous Month ${lastMonthStats.sessions} sessions`);
			if (skippedFiles > 0) { this.log(`⏭️ Skipped ${skippedFiles} session file(s) (empty or no activity in recent months)`); }
			const totalCacheAccesses = cacheHits + cacheMisses;
			this.log(`💾 Cache performance: ${cacheHits} hits, ${cacheMisses} misses (${totalCacheAccesses > 0 ? ((cacheHits / totalCacheAccesses) * 100).toFixed(1) : 0}% hit rate)`);
		} catch (error) {
			this.error('Error calculating detailed stats:', error);
		}

		const dailyStats = this.fillMissingDailyStats(dailyStatsMap, now);
		const result = this.buildDetailedStatsResult(todayStats, monthStats, lastMonthStats, last30DaysStats, now);
		return { stats: result, dailyStats };
	}

	private async loadSessionDataStandalone(fileLoadCutoffMs: number, progressCallback?: (completed: number, total: number) => void): Promise<({ sessionFile: string; sessionData: SessionFileCache; details: SessionFileDetails; mtime: number; wasCached: boolean } | null | undefined)[]> {
		void this.cacheManager.clearExpiredCache();
		const sessionFiles = await this.sessionDiscovery.getCopilotSessionFiles();
		this.log(`📊 Analyzing ${sessionFiles.length} session file(s)...`);
		if (sessionFiles.length === 0) { this.warn('⚠️ No session files found - Have you used GitHub Copilot Chat yet?'); }
		return this.runWithConcurrency(sessionFiles, async (sessionFile, i) => {
			if (progressCallback) { progressCallback(i + 1, sessionFiles.length); }
			this.debugCrashLog(`start [${i + 1}/${sessionFiles.length}] ${sessionFile}`);
			const fileStats = await this.statSessionFile(sessionFile);
			const mtime = fileStats.mtime.getTime();
			const fileSize = fileStats.size;
			if (mtime < fileLoadCutoffMs) { this.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile} (too old, skipped)`); return null; }
			const cachedData = this.getCachedSessionData(sessionFile);
			const wasCached = isFullCacheHit(cachedData, mtime, fileSize);
			const sessionData = await this.getSessionFileDataCached(sessionFile, mtime, fileSize);
			if (!this.isSessionDataCountable(sessionFile, sessionData)) { this.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile} (0 interactions, skipped)`); return null; }
			const details = await this.getSessionFileDetails(sessionFile);
			this.debugCrashLog(`done  [${i + 1}/${sessionFiles.length}] ${sessionFile}`);
			return { sessionFile, sessionData, details, mtime, wasCached };
		});
	}

	private fillMissingDailyStats(dailyStatsMap: Map<string, DailyTokenStats>, now: Date): DailyTokenStats[] {
		const thirtyDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (LAST_30_DAYS - 1));
		const todayKey = toLocalDayKey(now);
		const existingDates = new Set(dailyStatsMap.keys());
		const fillDate = new Date(thirtyDaysAgo);
		while (toLocalDayKey(fillDate) <= todayKey) {
			const dateKey = toLocalDayKey(fillDate);
			if (!existingDates.has(dateKey)) {
				dailyStatsMap.set(dateKey, { date: dateKey, tokens: 0, sessions: 0, interactions: 0, modelUsage: {}, editorUsage: {}, repositoryUsage: {} });
			}
			fillDate.setDate(fillDate.getDate() + 1);
		}
		return Array.from(dailyStatsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
	}

	/**
	 * Computes estimated costs grouped by billing provider for a period.
	 * Uses per-editor model usage to determine which billing group each model/session belongs to.
	 * The "GitHub Copilot" group value is replaced by the more accurate `estimatedCostCopilot`
	 * (exact nanoAiu billing + estimated for remaining sessions) when available.
	 */
	private computeBillingGroupCosts(
		editorModelUsage: { [editor: string]: ModelUsage },
		estimatedCostCopilot: number
	): Record<string, number> {
		const groupModelUsage = aggregateEditorModelUsageByBillingGroup(editorModelUsage);
		const result: Record<string, number> = {};
		for (const [group, modelUsage] of Object.entries(groupModelUsage)) {
			result[group] = this.calculateEstimatedCost(modelUsage, getPricingSourceForBillingGroup(group));
		}
		// Replace GitHub Copilot with the more accurate value that accounts for exact nanoAiu billing
		if (estimatedCostCopilot > 0 || result['GitHub Copilot'] !== undefined) {
			result['GitHub Copilot'] = estimatedCostCopilot;
		}
		return result;
	}

	private buildSinglePeriodStats(acc: ReturnType<typeof makePeriodAccumulator>): PeriodStats {
		const environmentalImpact = calculateEnvironmentalImpact(acc.modelUsage, acc.tokens, this.modelPricing);
		const copilotCost = acc.exactCopilotCostDollars + this.calculateEstimatedCost(acc.modelUsageNoExact, 'copilot');
		return {
			tokens: acc.tokens, thinkingTokens: acc.thinkingTokens,
			estimatedTokens: acc.estimatedTokens, actualTokens: acc.actualTokens,
			sessions: acc.sessions,
			avgInteractionsPerSession: acc.sessions > 0 ? Math.round(acc.interactions / acc.sessions) : 0,
			avgTokensPerSession: acc.sessions > 0 ? Math.round(acc.tokens / acc.sessions) : 0,
			modelUsage: acc.modelUsage, editorUsage: acc.editorUsage,
			co2: environmentalImpact.co2,
			treesEquivalent: environmentalImpact.treesEquivalent,
			waterUsage: environmentalImpact.waterUsage,
			estimatedCost: this.calculateEstimatedCost(acc.modelUsage),
			estimatedCostCopilot: copilotCost,
			billingGroupCosts: this.computeBillingGroupCosts(acc.editorModelUsage, copilotCost),
			editorModelUsage: acc.editorModelUsage,
			...(acc.actualTokens > 0 ? { estimatedTokensWithActual: acc.estimatedTokensWithActual } : {}),
			...(acc.cachedTokens > 0 ? { cachedTokens: acc.cachedTokens } : {}),
			...(acc.subAgentSessions > 0 ? { subAgentSessions: acc.subAgentSessions } : {})
		};
	}

	private buildDetailedStatsResult(
		todayStats: ReturnType<typeof makePeriodAccumulator>,
		monthStats: ReturnType<typeof makePeriodAccumulator>,
		lastMonthStats: ReturnType<typeof makePeriodAccumulator>,
		last30DaysStats: ReturnType<typeof makePeriodAccumulator>,
		now: Date
	): DetailedStats {
		return {
			today: this.buildSinglePeriodStats(todayStats),
			month: withCloudAgentCost(
					this.buildSinglePeriodStats(monthStats),
					cloudAgentCreditsForMonth(this.githubActivity._cloudAgentCreditsByMonth, utcMonthKey(now) ?? ''),
				),
			lastMonth: this.buildSinglePeriodStats(lastMonthStats),
			last30Days: this.buildSinglePeriodStats(last30DaysStats),
			lastUpdated: now
		};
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

	/** Compute daily token stats for up to `daysBack` days, using the same token preference
	 *  (actualTokens > estimatedTokens) and UTC date assignment as calculateDetailedStats
	 *  so all chart period views are consistent. Stores the result in
	 *  `lastFullDailyStats` and returns it. Zero-fill is handled per-period in buildChartData. */
	async calculateDailyStats(
		daysBack = 365,
		knownSessionFiles?: string[],
		onProgress?: (completed: number, total: number, editors: ReadonlySet<string>) => void,
	): Promise<DailyTokenStats[]> {
		// Captured before the first await: the result is only as current as the state this walk
		// started from, so a clearCache() landing mid-walk must leave this stamp behind it.
		const startedAtGeneration = this._cacheGeneration;
		const now = new Date();
		const cutoffStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
		const cutoffStartKey = toLocalDayKey(cutoffStart);
		const cutoffMs = cutoffStart.getTime();
		const dailyStatsMap = new Map<string, DailyTokenStats>();
		let dailyResults: (EfficiencySessionSource | null | undefined)[] = [];
		let walked = false;

		try {
			const sessionFiles = knownSessionFiles ?? await this.sessionDiscovery.getCopilotSessionFiles();
			this.log(`📈 Preparing chart data (${daysBack}d) from ${sessionFiles.length} session file(s)...`);

			let completed = 0;
			// Accumulated here rather than by the caller, so every tick carries the whole set
			// so far and a reporter does not have to rebuild it from the single file each
			// tick names.
			const editors = new Set<string>();
			dailyResults = await this.runWithConcurrency(sessionFiles, async (sessionFile) => {
				try {
					const fileStats = await this.statSessionFile(sessionFile);
					const mtime = fileStats.mtime.getTime();
					const fileSize = fileStats.size;
					if (mtime < cutoffMs) { return null; }
					await _primeSessionEditorVariant(sessionFile, mtime);
					return { sessionFile, sessionData: await this.getSessionFileDataCached(sessionFile, mtime, fileSize), mtime };
				} finally {
					if (onProgress) {
						const editor = _withoutEditorVariantReads(() => this.detectEditorSource(sessionFile));
						if (editor && editor !== 'Unknown') { editors.add(editor); }
						onProgress(++completed, sessionFiles.length, editors);
					}
				}
			});
			walked = true;

			for (const r of dailyResults) {
				if (!r) { continue; }
				const { sessionFile, sessionData, mtime } = r;
				try {
					const editorType = this.getEditorTypeFromPath(sessionFile);
					const repository = repositoryKey(sessionData.repository);
					const counting = sessionCountingForCache(sessionData, sessionFile);
					if (sessionData.dailyRollups && Object.keys(sessionData.dailyRollups).length > 0) {
						this.accumulateDailyRollups(dailyStatsMap, sessionData, editorType, repository, cutoffStartKey, counting);
					} else {
						this.accumulateSessionFallback(dailyStatsMap, sessionData, mtime, editorType, repository, cutoffStartKey, counting);
					}
				} catch (fileError) {
					this.warn(`Error processing session file ${sessionFile} for daily stats: ${fileError}`);
				}
			}
		} catch (error) {
			this.error('Error calculating daily stats:', error);
		}

		const result = Array.from(dailyStatsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
		// This walk read every file the Efficiency sample needs whenever it reaches back that far, so
		// it renews the sample in the same step instead of leaving the next Efficiency open a second
		// walk over every session file.
		const sampleCutoffMs = efficiencySampleCutoffMs(now);
		const sample = sampleCutoffMs >= cutoffMs && walked
			? { sources: dailyResults.filter((r): r is EfficiencySessionSource => !!r && r.mtime >= sampleCutoffMs), generation: startedAtGeneration }
			: undefined;
		this.setFullDailyStats(result, sample);
		this._statsGeneration.fullDaily = startedAtGeneration;
		return result;
	}

	private accumulateDailyRollups(dailyStatsMap: Map<string, DailyTokenStats>, sessionData: SessionFileCache, editorType: string, repository: string, cutoffUtcStartKey: string, counting: SessionCounting): void {
		const dailyRollups = sessionData.dailyRollups!;
		let lastDayKey: string | undefined;
		for (const [dayKey, dayRollup] of Object.entries(dailyRollups)) {
			if (dayKey < cutoffUtcStartKey) { continue; }
			const dayTokens = (dayRollup.actualTokens > 0 ? dayRollup.actualTokens : dayRollup.tokens);
			const dailyEntry = this.getOrCreateDailyEntry(dailyStatsMap, dayKey);
			// Falls back to the session's overall category (rather than silently dropping to
			// "Conversation") for a day rollup that predates per-day task classification.
			const primaryTaskCategory = dayRollup.primaryTaskCategory ?? sessionData.taskCategory;
			this.addUsageToDailyEntry(dailyEntry, dayTokens, dayRollup.interactions, editorType, repository, dayRollup.modelUsage, dayRollup.taskCategoryShares, primaryTaskCategory, sessionData.usageAnalysis?.modelEfficiency, dayRollup.copilotExactCostDollars, counting);
			if (!lastDayKey || dayKey > lastDayKey) { lastDayKey = dayKey; }
		}
		if (lastDayKey) {
			// Session-level signals (turn counters, duration, LOC) describe the whole
			// session and cannot be split per day, so they land on the last active day —
			// the same convention the LOC attribution below already uses.
			this.addModelEfficiencyToDailyEntry(dailyStatsMap.get(lastDayKey)!, sessionData, editorType);
			if (sessionData.linesAdded !== undefined || sessionData.linesRemoved !== undefined) {
				this.addLocToDailyEntry(dailyStatsMap.get(lastDayKey)!, sessionData.linesAdded ?? 0, sessionData.linesRemoved ?? 0, editorType, repository, sessionData.languageUsage);
			}
		}
	}

	private accumulateSessionFallback(dailyStatsMap: Map<string, DailyTokenStats>, sessionData: SessionFileCache, mtime: number, editorType: string, repository: string, cutoffUtcStartKey: string, counting: SessionCounting): void {
		const actualTokens = sessionData.actualTokens || 0;
		const tokens = (actualTokens > 0 ? actualTokens : sessionData.tokens);
		const lastActivity = sessionData.lastInteraction ? new Date(sessionData.lastInteraction) : new Date(mtime);
		const dateKey = toLocalDayKey(lastActivity);
		if (dateKey < cutoffUtcStartKey) { return; }
		const dailyEntry = this.getOrCreateDailyEntry(dailyStatsMap, dateKey);
		this.addUsageToDailyEntry(dailyEntry, tokens, sessionData.interactions, editorType, repository, sessionData.modelUsage, sessionData.taskCategoryShares, sessionData.taskCategory, sessionData.usageAnalysis?.modelEfficiency, sessionData.copilotExactCostDollars, counting);
		this.addModelEfficiencyToDailyEntry(dailyEntry, sessionData, editorType);
		if (sessionData.linesAdded !== undefined || sessionData.linesRemoved !== undefined) {
			this.addLocToDailyEntry(dailyEntry, sessionData.linesAdded ?? 0, sessionData.linesRemoved ?? 0, editorType, repository, sessionData.languageUsage);
		}
	}

	/**
	 * Folds one session's per-model efficiency signals into the day entry, so the
	 * Efficiency view can compare models over arbitrary time windows. Session-level
	 * duration/LOC/apply counts are split across the session's models by token share.
	 */
	private addModelEfficiencyToDailyEntry(entry: DailyTokenStats, sessionData: SessionFileCache, editorType: string): void {
		if (!sessionData.usageAnalysis?.modelEfficiency && Object.keys(sessionData.modelUsage).length === 0) { return; }
		_accumulateDayAndEditorModelCounters(entry, editorType, _buildSessionEfficiencyAttribution(sessionData), this.modelPricing);
	}

	private getOrCreateDailyEntry(dailyStatsMap: Map<string, DailyTokenStats>, dateKey: string): DailyTokenStats {
		if (!dailyStatsMap.has(dateKey)) {
			dailyStatsMap.set(dateKey, {
				date: dateKey,
				tokens: 0,
				sessions: 0,
				interactions: 0,
				modelUsage: {},
				editorUsage: {},
				repositoryUsage: {},
				taskCategoryTokens: {},
				taskCategorySessions: {},
				taskCategoryModelUsage: {},
				taskCategoryUsage: {},
			});
		}
		return dailyStatsMap.get(dateKey)!;
	}

	private addUsageToDailyEntry(
		entry: DailyTokenStats,
		tokens: number,
		interactions: number,
		editorType: string,
		repository: string,
		modelUsage: any,
		taskCategoryShares?: TaskCategoryBreakdown,
		primaryTaskCategory?: TaskCategory,
		/** The session's per-model turn counters; lets routed (hydrafusion/auto) sessions be re-keyed for the efficiency aggregate. */
		modelEfficiency?: ModelEfficiencyUsage, exactCostDollars?: number,
		/** Whether this day counts the session (a sub-agent transcript or a file without interactions does not), and its opaque id. */
		counting: SessionCounting = { countSession: true }
	): void {
		const n = recordDaySession(entry, counting);
		entry.tokens += tokens;
		entry.sessions += n;
		entry.interactions += interactions;
		if (!entry.editorUsage[editorType]) { entry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
		entry.editorUsage[editorType].tokens += tokens;
		entry.editorUsage[editorType].sessions += n;
		entry.editorUsage[editorType].interactions = (entry.editorUsage[editorType].interactions ?? 0) + interactions;
		if (!entry.repositoryUsage[repository]) { entry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
		entry.repositoryUsage[repository].tokens += tokens;
		entry.repositoryUsage[repository].sessions += n;
		addModelUsage(entry.modelUsage, modelUsage);
		for (const model of Object.keys(modelUsage)) {
			entry.modelUsage[model]!.sessions += n;
		}
		_accumulateDayAndEditorModelTokens(entry, editorType, modelUsage, this.modelPricing, modelEfficiency, exactCostDollars);
		if (!entry.editorModelUsage) { entry.editorModelUsage = {}; }
		if (!entry.editorModelUsage[editorType]) { entry.editorModelUsage[editorType] = {}; }
		addModelUsage(entry.editorModelUsage[editorType], modelUsage);
		for (const model of Object.keys(modelUsage)) {
			entry.editorModelUsage[editorType][model]!.sessions += n;
		}
		// Shared with the periodic-refresh aggregation path (src/statsHelpers.ts) so a fix to the
		// task-category attribution algorithm can't drift out of sync between the two pipelines.
		_addTaskCategoryToDailyEntry(entry, tokens, modelUsage, primaryTaskCategory, taskCategoryShares);
	}

	private addLocToDailyEntry(entry: DailyTokenStats, linesAdded: number, linesRemoved: number, editorType: string, repository: string, languageUsage?: any): void {
		entry.linesAdded = (entry.linesAdded ?? 0) + linesAdded;
		entry.linesRemoved = (entry.linesRemoved ?? 0) + linesRemoved;
		if (!entry.editorUsage[editorType]) { entry.editorUsage[editorType] = { tokens: 0, sessions: 0 }; }
		entry.editorUsage[editorType].linesAdded = (entry.editorUsage[editorType].linesAdded ?? 0) + linesAdded;
		entry.editorUsage[editorType].linesRemoved = (entry.editorUsage[editorType].linesRemoved ?? 0) + linesRemoved;
		if (!entry.repositoryUsage[repository]) { entry.repositoryUsage[repository] = { tokens: 0, sessions: 0 }; }
		entry.repositoryUsage[repository].linesAdded = (entry.repositoryUsage[repository].linesAdded ?? 0) + linesAdded;
		entry.repositoryUsage[repository].linesRemoved = (entry.repositoryUsage[repository].linesRemoved ?? 0) + linesRemoved;
		if (languageUsage) {
			if (!entry.languageUsage) { entry.languageUsage = {}; }
			addLanguageUsage(entry.languageUsage, languageUsage);
		}
	}

	/**
	 * Calculate usage analysis statistics for today and last 30 days
	 * @param useCache If true, return cached stats if available. If false, force recalculation.
	 */
	/**
	 * `originGeneration` is the generation the caller's `preloaded` entries were gathered in. It
	 * exists because stamping with this function's own start would be wrong for a refresh: the
	 * entries can predate a clear that landed while the refresh was still preloading, and a
	 * calculation starting *after* that clear would otherwise stamp pre-clear inputs as current.
	 * A caller that passes no `preloaded` can still have older inputs: the Efficiency build's
	 * full-year walk repopulates the raw session cache before this runs, so it passes its own
	 * origin generation too. Only a caller with nothing older than this call may omit it.
	 */
	/**
	 * Runs are serialized. A run resets `_customizationFilesCache`/`_workspaceIdToFolderCache` at its start and,
	 * since scans became asynchronous, awaits between filling and reading them; an overlapping run's reset in
	 * that gap would hand the first run an emptied cache (every workspace showing as having no customization
	 * files). Callers already tolerate waiting: the work is a background refresh.
	 */
	calculateUsageAnalysisStats(useCache = true, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats> {
		return this._usageAnalysisRuns.run(() => this.calculateUsageAnalysisStatsExclusive(useCache, preloaded, originGeneration));
	}

	/**
	 * The last usage analysis, when the caller accepts a cached one or when it was computed from these very
	 * sessions: one refresh asks twice, for the Usage Analysis panel and for the fluency score.
	 */
	private reusableUsageStats(useCache: boolean, preloaded: SessionFilePreload[] | undefined): UsageAnalysisStats | undefined {
		const cached = this.currentUsageAnalysisStats;
		const sameSessions = preloaded !== undefined && this._lastAnalyzedSessions?.deref() === preloaded;
		if (!cached || !(useCache || sameSessions)) { return undefined; }
		this.log('🔍 [Usage Analysis] Using cached stats');
		return cached;
	}

	private async calculateUsageAnalysisStatsExclusive(useCache = true, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats> {
		const cachedUsage = this.reusableUsageStats(useCache, preloaded);
		if (cachedUsage) { return cachedUsage; }
		const startedAtGeneration = originGeneration ?? this._cacheGeneration;
		const now = new Date();
		const { todayUtcKey, last30DaysUtcStartKey, monthUtcStartKey, lastMonthUtcStartKey, lastMonthUtcEndKey, last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(now);
		const cutoffMs = Math.min(last30DaysStartMs, lastMonthStartMs);
		this.log('🔍 [Usage Analysis] Starting calculation...');
		this._cacheHits = 0;
		this._cacheMisses = 0;
		const todayStats = this.createEmptyUsagePeriod();
		const last30DaysStats = this.createEmptyUsagePeriod();
		const monthStats = this.createEmptyUsagePeriod();
		const lastMonthStats = this.createEmptyUsagePeriod();
		const todaySessionsList: TodaySessionSummary[] = [];
		const workspaceSessionCounts = new Map<string, number>();
		const workspaceInteractionCounts = new Map<string, number>();
		const unresolvedWorkspaceIds = new Set<string>();
		const unresolvedWorkspaceInteractionCounts = new Map<string, number>();
		this._workspaceIdToFolderCache.clear();
		this._customizationFilesCache.clear();
		this._pendingCustomizationScans.clear();
		this._skillCallsByEditorAccum = new Map();
		this._toolCallsByEditorAccum = new Map();
		this._skillWorkspacePathsAccum = new Map();
		this._workspaceRepositoryAccum = new Map();
		let agenticDailyTrend: AgenticTrendPoint[] | undefined;
		let recentSessions: { last7: TodaySessionSummary[]; last30: TodaySessionSummary[]; currentMonth: TodaySessionSummary[] } | undefined;
		let correctionReport: CorrectionReport | undefined;
		let repeatedTasks: RepeatedTaskReport | undefined;
		let autoCompactionsLast7Days: UsageAnalysisStats['autoCompactionsLast7Days'];
		try {
			const { results: usageResults, totalFiles } = await this.loadUsageSessionFiles(preloaded, cutoffMs);
			const periods = { todayStats, last30DaysStats, monthStats, lastMonthStats, todayUtcKey, last30DaysUtcStartKey, monthUtcStartKey, lastMonthUtcStartKey, lastMonthUtcEndKey };
			const wsMaps = { workspaceSessionCounts, workspaceInteractionCounts, unresolvedWorkspaceIds, unresolvedWorkspaceInteractionCounts };
			const lg = (m: string) => this.log(m);
			timedStepSync(lg, 'aggregate files', () => this.aggregateUsageFileResults(usageResults, periods, wsMaps, todaySessionsList, totalFiles));
			recentSessions = timedStepSync(lg, 'recent session buckets', () => this.buildRecentSessionBuckets(usageResults, now));
			autoCompactionsLast7Days = timedStepSync(lg, 'auto-compaction stats', () => this.buildAutoCompactionStats(usageResults, now));
			correctionReport = timedStepSync(lg, 'correction report', () => this.buildCorrectionReport(usageResults));
			repeatedTasks = await timedStep(lg, 'repeated-task report (+ copilot automation runs)', () => this.buildRepeatedTaskReport(usageResults));
			await timedStep(lg, 'workspace dedup + customization scans', () => this.deduplicateWorkspacePathsWithScans(workspaceSessionCounts, workspaceInteractionCounts));
			timedStepSync(lg, 'customization matrix', () => this.buildUsageCustomizationMatrix(workspaceSessionCounts, workspaceInteractionCounts, unresolvedWorkspaceIds, unresolvedWorkspaceInteractionCounts));
			await timedStep(lg, 'multi-agent parent count (data.db)', () => this.enrichMultiAgentParentCount(usageResults, last30DaysStats, last30DaysUtcStartKey));
			agenticDailyTrend = await timedStep(lg, 'agentic daily trend (data.db)', () => this._computeAgenticDailyTrend(usageResults, last30DaysUtcStartKey));
			// The Recent Sessions buckets are stamped alongside today's list so the
			// "near context limit" column and filter work for every lookback, not just today.
			const contextSessionLists = [todaySessionsList, ...(recentSessions ? [recentSessions.last7, recentSessions.last30, recentSessions.currentMonth] : [])];
			await timedStep(lg, 'context window enrichment (data.db)', () => this.enrichContextWindowFromAppData(usageResults, periods, contextSessionLists));
		} catch (error) {
			this.error('Error calculating usage analysis stats:', error);
		}
		this.log(`🔍 [Usage Analysis] Cache stats: ${this._cacheHits} hits, ${this._cacheMisses} misses`);
		const stats: UsageAnalysisStats = {
			today: todayStats,
			last30Days: last30DaysStats,
			month: monthStats,
			lastMonth: lastMonthStats,
			locale: Intl.DateTimeFormat().resolvedOptions().locale,
			lastUpdated: now,
			customizationMatrix: this._lastCustomizationMatrix,
			missedPotential: this._lastMissedPotential || [],
			todaySessions: todaySessionsList.sort((a, b) => b.interactions - a.interactions),
			recentSessions,
			correctionReport,
			repeatedTasks,
			curationAnalysis: this.computeCurationAnalysis(last30DaysStats, startedAtGeneration),
			agenticDailyTrend,
			autoCompactionsLast7Days,
			memoryFilesAnalysis: timedStepSync(this.log.bind(this), 'memory files analysis', () => this.computeMemoryFilesAnalysis(startedAtGeneration)),
			claudeDesktopCoverage: await timedStep(this.log.bind(this), 'Claude Desktop coverage', () => this.computeClaudeDesktopCoverage()),
			toolCallsByEditor: this._buildToolCallsByEditor(),
		};
		this.lastUsageAnalysisStats = stats;
		this.discoveredConfigFiles = collectConfigFilePaths(stats.curationAnalysis);
		this._lastAnalyzedSessions = preloaded && new WeakRef(preloaded);
		this._statsGeneration.usage = startedAtGeneration;
		return stats;
	}

	/**
	 * Measure how many of the Claude Desktop sessions Desktop itself still lists have a transcript
	 * this extension can actually read, so the Recent Sessions view can explain — with a real number —
	 * why Desktop's own session list is longer than the table below it.
	 *
	 * Cached for an hour: it reads ~150 small metadata files, which is cheap but pointless to repeat
	 * on every refresh, and the underlying retention/cloud split moves on the order of days.
	 */
	private async computeClaudeDesktopCoverage(): Promise<ClaudeDesktopCoverage | undefined> {
		const ttlMs = 60 * 60 * 1000;
		if (this._claudeDesktopCoverage && Date.now() - this._claudeDesktopCoverage.computedAt < ttlMs) {
			return this._claudeDesktopCoverage.value;
		}
		try {
			const value = await this.claudeDesktop.getDesktopLocalCoverage(this.claudeCode.getClaudeCodeProjectsDir());
			if (value.knownSessions === 0) { return undefined; }
			this._claudeDesktopCoverage = { value, computedAt: Date.now() };
			return value;
		} catch (error) {
			this.error('Error computing Claude Desktop local coverage:', error);
			return undefined;
		}
	}

	/**
	 * Build a ToolCurationAnalysis from runtime tools + workspace files + recent usage.
	 * Returns null when there are no available tools to analyse.
	 */
	private computeCurationAnalysis(last30Days: UsageAnalysisPeriod, originGeneration?: number): ToolCurationAnalysis | null {
		try {
			const windowDays = vscode.workspace.getConfiguration('aiEngineeringFluency').get<number>('curation.timeWindowDays', 30);
			const workspaceFolderPaths = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:start', {
				workspaces: workspaceFolderPaths.length,
			}, originGeneration);

			// Collect available tools: VS Code runtime tools + mcp.json + extension-contributed + settings + skills.
			const runtimeEntries = _enumerateRuntimeTools(vscode.lm.tools);
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:runtimeTools', {
				count: runtimeEntries.length,
			}, originGeneration);
			const mcpEntries = _buildMcpEntriesFromJson(workspaceFolderPaths);
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:mcpJson', {
				count: mcpEntries.length,
			}, originGeneration);
			// Build the set of MCP servers that currently have at least one tool enabled in
			// `vscode.lm.tools`. Extension-contributed entries cross-reference against this
			// set so we can mark them as enabled or disabled (and avoid recommending the user
			// disable tools they've already disabled).
			const enabledMcpServers = new Set<string>();
			for (const e of runtimeEntries) {
				if (e.source === 'mcp' && e.server) { enabledMcpServers.add(e.server); }
			}
			const extensionMcpEntries = _enumerateExtensionMcpServers(vscode.extensions.all, enabledMcpServers);
			const settingsMcpServers = vscode.workspace.getConfiguration('mcp').get<Record<string, unknown>>('servers', {});
			const settingsMcpEntries = _buildMcpEntriesFromSettings(settingsMcpServers);
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:mcpSources', {
				extensionEntries: extensionMcpEntries.length,
				settingsEntries: settingsMcpEntries.length,
			}, originGeneration);
			const configuredSkillDirsRaw = vscode.workspace.getConfiguration('chat').get<unknown>('agentSkillsLocations', []);
			const configuredSkillDirs = Array.isArray(configuredSkillDirsRaw)
				? configuredSkillDirsRaw.filter((dir): dir is string => typeof dir === 'string')
				: [];
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:skillsScanStart', {
				configuredLocations: configuredSkillDirs.length,
			}, originGeneration);
			const skillEntries = _discoverSkillEntries(workspaceFolderPaths, { additionalSkillDirs: configuredSkillDirs });
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:skillsScanDone', {
				skills: skillEntries.length,
			}, originGeneration);

			// Merged by the shared rule every host uses (one entry per MCP server, runtime first).
			const availableTools = _mergeAvailableToolEntries({
				runtime: runtimeEntries, mcpJson: mcpEntries, extensionMcp: extensionMcpEntries,
				settingsMcp: settingsMcpEntries, skills: skillEntries,
			});
			if (availableTools.length === 0) {
				this.usageAnalysisPanel.postUsageLoadingProgress('curation:done', { availableTools: 0 }, originGeneration);
				return null;
			}
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:analyzing', {
				availableTools: availableTools.length,
				skills: skillEntries.length,
			}, originGeneration);

			const result = _analyzeToolCuration(availableTools, last30Days, windowDays, this.toolNameMap);
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:done', {
				availableTools: availableTools.length,
				unusedTools: result.unusedTools.length,
			}, originGeneration);
			return result;
		} catch (err) {
			this.usageAnalysisPanel.postUsageLoadingProgress('curation:error', {
				error: String(err),
			}, originGeneration);
			this.log(`⚠️ Tool curation analysis failed: ${String(err)}`);
			return null;
		}
	}

	/**
	 * Discover and analyze Copilot's on-disk agent memory files (memory-tool/memories,
	 * user/repo/session scope) for a hygiene insight. Metadata-only (path/size/mtime),
	 * never reads memory file content. Returns null when no memory files were found or
	 * on any scan error, so a failure here never breaks the rest of the stats build.
	 *
	 * The underlying scan is a synchronous `readdirSync`/`statSync` walk across every VS
	 * Code User root and workspace hash, so it is throttled to at most once per
	 * {@link MEMORY_FILES_SCAN_TTL_MS} and reused across recomputes in between (e.g.
	 * periodic Usage Analysis refreshes) rather than re-walking the filesystem every time.
	 */
	private computeMemoryFilesAnalysis(originGeneration: number): MemoryFilesAnalysis | null {
		const now = Date.now();
		// The TTL alone isn't enough: a calculation that started before a clearCache()/
		// refreshAnalysisPanel() generation bump can resume afterwards and still reach this
		// point, where a fresh-looking scan it performs would otherwise satisfy a later,
		// post-clear read without ever re-scanning. Gating reuse on the generation this scan
		// was cached *under* (mirroring the `_statsGeneration`/`isComputedStatsCurrent` guard
		// used for the other computed-stat caches) rejects that stale-origin result.
		const generationCurrent = isComputedStatsCurrent(this._statsGeneration.memoryFiles, this._cacheGeneration);
		if (generationCurrent && isMemoryFilesScanFresh(this._memoryFilesAnalysisScannedAt, now, MEMORY_FILES_SCAN_TTL_MS)) {
			return this._memoryFilesAnalysisCache ?? null;
		}
		let result: MemoryFilesAnalysis | null;
		try {
			const files = _discoverAllMemoryFiles();
			result = files.length === 0 ? null : _analyzeMemoryFiles(files);
		} catch (err) {
			this.log(`⚠️ Memory files analysis failed: ${String(err)}`);
			result = null;
		}
		// Only let a calculation whose origin generation is still current update the shared
		// scan cache — a stale (pre-clear) calculation must not let its result be reused by a
		// post-clear read, even though the scan it just ran reflects the current filesystem.
		if (originGeneration === this._cacheGeneration) {
			this._memoryFilesAnalysisCache = result;
			this._memoryFilesAnalysisScannedAt = now;
			this._statsGeneration.memoryFiles = originGeneration;
		}
		return result;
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

	private createEmptyUsagePeriod(): UsageAnalysisPeriod { return _createEmptyUsagePeriod(); }

	/** The multi-agent sources this host knows: the host-only Copilot data.db source plus the shared src/ sources (Hermes state.db, Vibe meta.json). */
	private _multiAgentSources(): MultiAgentSource[] {
		return [
			createCopilotCliMultiAgentSource(this.copilotAppData, f => this.diagnosticsPanel.extractCopilotCliUuid(f)),
			...createMultiAgentSources({ hermes: this.hermes, mistralVibe: this.mistralVibe }),
		];
	}

	/** Collects multi-agent candidates (source + session id + day key) from usage results inside the last-30-days window. */
	private async _collectMultiAgentCandidates(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		last30DaysUtcStartKey: string,
	): Promise<MultiAgentCandidate[]> {
		const rows: { sessionFile: string; dayKey: string }[] = [];
		for (const r of usageResults) {
			if (!r) { continue; }
			const dayKey = this.computeLastActivityKey(r.sessionData, r.mtime);
			if (dayKey < last30DaysUtcStartKey) { continue; }
			rows.push({ sessionFile: r.sessionFile, dayKey });
		}
		return collectMultiAgentCandidates(this._multiAgentSources(), rows);
	}

	/**
	 * Query the multi-agent sources (Copilot CLI data.db, Hermes state.db, Vibe meta.json)
	 * for multi-agent parent counts and set the combined total on the period. A session counts
	 * as a "multi-agent parent" when it has 2+ direct children. Errors are swallowed — optional
	 * enrichment only.
	 */
	private async enrichMultiAgentParentCount(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		last30DaysStats: UsageAnalysisPeriod,
		last30DaysUtcStartKey: string,
	): Promise<void> {
		try {
			const candidates = await this._collectMultiAgentCandidates(usageResults, last30DaysUtcStartKey);
			const count = await countMultiAgentParents(candidates);
			if (count > 0) { last30DaysStats.multiAgentParentSessions = count; }
		} catch { /* optional enrichment — suppress */ }
	}

	/**
	 * Builds the daily "Multi-Agent Usage" trend (last ~30 days) shown as a sparkline on the
	 * Fluency dashboard's Agentic category card. Each day combines two independent signals:
	 * multi-agent-parent sessions (multi-agent source hierarchy, 2+ children) and delegation
	 * sessions (adapter-agnostic tool-name classification). Errors are swallowed — optional
	 * enrichment only, absent from the payload when it fails or there is no signal.
	 */
	private async _computeAgenticDailyTrend(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		last30DaysUtcStartKey: string,
	): Promise<AgenticTrendPoint[] | undefined> {
		try {
			const candidates = await this._collectMultiAgentCandidates(usageResults, last30DaysUtcStartKey);
			const byDay = new Map<string, { multiAgentParentSessions: number; delegationSessions: number }>();
			await bucketMultiAgentParentsByDay(candidates, byDay);
			for (const r of usageResults) {
				if (!r || r.sessionData.taskCategory !== 'Delegation') { continue; }
				const day = this.computeLastActivityKey(r.sessionData, r.mtime);
				if (day < last30DaysUtcStartKey) { continue; }
				const entry = byDay.get(day) ?? { multiAgentParentSessions: 0, delegationSessions: 0 };
				entry.delegationSessions++;
				byDay.set(day, entry);
			}
			if (byDay.size === 0) { return undefined; }
			return Array.from(byDay.entries())
				.map(([date, v]) => ({ date, ...v }))
				.sort((a, b) => a.date.localeCompare(b.date));
		} catch {
			return undefined; /* optional enrichment — suppress */
		}
	}

	/** The usage periods whose date range contains the given UTC activity key. */
	private _periodsForActivityKey(
		key: string,
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
	): UsageAnalysisPeriod[] {
		const matched: UsageAnalysisPeriod[] = [];
		if (key >= periods.last30DaysUtcStartKey) { matched.push(periods.last30DaysStats); }
		if (key >= periods.monthUtcStartKey) { matched.push(periods.monthStats); }
		if (key >= periods.lastMonthUtcStartKey && key <= periods.lastMonthUtcEndKey) { matched.push(periods.lastMonthStats); }
		if (key === periods.todayUtcKey) { matched.push(periods.todayStats); }
		return matched;
	}

	/** Fold one data.db context row into a period aggregate. `hadTier` prevents double-counting sessions whose events.jsonl already carried a tier. */
	private _mergeDbContextIntoPeriod(period: UsageAnalysisPeriod, info: SessionContextWindow, hadTier: boolean): void {
		const cw = this._ensureContextWindow(period);
		if (info.contextReachedTokens && info.contextReachedTokens > (cw.maxReachedTokens ?? 0)) {
			cw.maxReachedTokens = info.contextReachedTokens;
			cw.maxReachedWindowLimit = info.contextWindowLimit ?? undefined;
		}
		if (info.contextTier && !hadTier) {
			cw.tierCounts[info.contextTier] = (cw.tierCounts[info.contextTier] ?? 0) + 1;
		}
	}

	/**
	 * Fold one data.db context row into a period's per-session exhaustion counters.
	 * See `contextPressure.ts` for the denominator and de-duplication rules.
	 */
	private _mergeDbContextPressure(
		period: UsageAnalysisPeriod, info: SessionContextWindow, alreadyCounted: boolean, compacted: boolean,
	): void {
		mergeDbContextPressure(period, info, alreadyCounted, compacted);
	}

	/** Collect activity key + tier presence per Copilot CLI session uuid in the loaded window. */
	private _collectCliSessionEntries(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
	): Map<string, { activityKey: string; hadTier: boolean; hasContextSignal: boolean; compacted: boolean }> {
		const entries = new Map<string, { activityKey: string; hadTier: boolean; hasContextSignal: boolean; compacted: boolean }>();
		for (const r of usageResults) {
			if (!r || r.sessionData.interactions === 0) { continue; }
			const uuid = this.diagnosticsPanel.extractCopilotCliUuid(r.sessionFile);
			if (!uuid) { continue; }
			entries.set(uuid, {
				activityKey: this.computeLastActivityKey(r.sessionData, r.mtime),
				hadTier: !!r.sessionData.contextTier,
				hasContextSignal: this._hasContextSignal(r.sessionData),
				compacted: this._sessionCompactionEvents(r.sessionData) > 0,
			});
		}
		return entries;
	}

	/** Index session summaries by Copilot CLI uuid, using this class's path parser. */
	private _indexSessionsByCliUuid(sessionLists: TodaySessionSummary[][]): Map<string, TodaySessionSummary[]> {
		return indexSessionsByCliUuid(sessionLists, (filePath) => this.diagnosticsPanel.extractCopilotCliUuid(filePath));
	}

	/**
	 * Stamp data.db context-window state (tier, window limit, last fill) onto a
	 * standalone list of session summaries — used by the lazily-loaded Recent
	 * Sessions lookbacks, which are built outside the main analysis pass and
	 * would otherwise show no context fill at all.
	 */
	private async applyDbContextToSessions(sessions: TodaySessionSummary[]): Promise<void> {
		const byUuid = this._indexSessionsByCliUuid([sessions]);
		if (byUuid.size === 0) { return; }
		try {
			applyDbContextToIndexedSessions(byUuid, await this.copilotAppData.getSessionContextInfo([...byUuid.keys()]));
		} catch { /* optional enrichment — suppress */ }
	}

	/**
	 * Enrich the usage periods and the given session summary lists with
	 * context-window state from data.db: the selected window limit, the last
	 * known fill, and the context tier (data.db also covers sessions whose
	 * events.jsonl lacks a contextTier).
	 *
	 * `sessionLists` covers today's list *and* the Recent Sessions lookback
	 * buckets, so the per-session fill the "Context" column and its near-limit
	 * filter read is populated for every period the tab can show, not only
	 * today. Errors are swallowed — this is optional enrichment only.
	 */
	private async enrichContextWindowFromAppData(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
		sessionLists: TodaySessionSummary[][],
	): Promise<void> {
		const entries = this._collectCliSessionEntries(usageResults);
		if (entries.size === 0) { return; }
		const sessionsByUuid = this._indexSessionsByCliUuid(sessionLists);
		try {
			const contextInfo = await this.copilotAppData.getSessionContextInfo([...entries.keys()]);
			for (const [uuid, info] of contextInfo) {
				const entry = entries.get(uuid);
				if (!entry) { continue; }
				for (const period of this._periodsForActivityKey(entry.activityKey, periods)) {
					this._mergeDbContextIntoPeriod(period, info, entry.hadTier);
					this._mergeDbContextPressure(period, info, entry.hasContextSignal, entry.compacted);
				}
				for (const session of sessionsByUuid.get(uuid) ?? []) { applyDbContextToSession(session, info); }
			}
		} catch { /* optional enrichment — suppress */ }
	}

	private buildDefaultSessionAnalysis(): SessionUsageAnalysis {
		return {
			toolCalls: { total: 0, byTool: {} },
			modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
			contextReferences: {
				file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0,
				workspace: 0, terminal: 0, vscode: 0, terminalLastCommand: 0, terminalSelection: 0,
				clipboard: 0, changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
				byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {}
			},
			mcpTools: { total: 0, byServer: {}, byTool: {} },
			taskClassification: createEmptyTaskClassificationResult(),
			modelSwitching: {
				uniqueModels: [], modelCount: 0, switchCount: 0,
				autoSessions: 0, foundryWindowsSessions: 0, unknownProviderSessions: 0,
				selectedModelExtensions: [], unknownProviderModels: [],
				tiers: { standard: [], premium: [], unknown: [] }, hasMixedTiers: false,
				standardRequests: 0, premiumRequests: 0, unknownRequests: 0, totalRequests: 0,
				costBuckets: { low: [], medium: [], high: [], unknown: [] }, hasMixedCosts: false,
				lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0
			}
		};
	}

	async loadUsageSessionFiles(
		preloaded: SessionFilePreload[] | undefined,
		cutoffMs: number
	): Promise<{ results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[]; totalFiles: number }> {
		if (preloaded) {
			this.log(`🔍 [Usage Analysis] Processing ${preloaded.length} preloaded session files`);
			const results = preloaded.map(p => ({ sessionFile: p.sessionFile, sessionData: p.sessionData, mtime: p.mtime }));
			return { results, totalFiles: preloaded.length };
		}
		const sessionFiles = await this.sessionDiscovery.getCopilotSessionFiles();
		this.log(`🔍 [Usage Analysis] Processing ${sessionFiles.length} session files`);
		const results = await this.runWithConcurrency(sessionFiles, async (sessionFile) => {
			const fileStats = await this.statSessionFile(sessionFile);
			const mtime = fileStats.mtime.getTime();
			const fileSize = fileStats.size;
			if (mtime < cutoffMs) { return null; }
			const sessionData = await this.getSessionFileDataCached(sessionFile, mtime, fileSize);
			return { sessionFile, sessionData, mtime };
		});
		return { results, totalFiles: sessionFiles.length };
	}

	/**
	 * Build session summaries for a lookback window and send them to the analysis panel.
	 * Used by the "Recent Sessions" tab lookback selector; the default "Today" view
	 * keeps using the summaries bundled with updateStats.
	 */
	async loadRecentSessions(period: ChartTimeWindow): Promise<void> {
		if (!this.panels.analysis) { return; }
		if (period === 'today' || period === 'allTime') { return; }
		// Serve from the main analysis's already-parsed sessions (like Today) instead of
		// re-walking the whole session corpus per period switch; guarantee a post-back on
		// every path (including errors) so the webview never hangs on "Loading...".
		let sessions: TodaySessionSummary[] = [];
		try {
			if (period === 'last90') {
				const now = new Date();
				const start = getTimeWindowStartDate(period, now);
				if (!start) {
					throw new Error(`Cannot load recent sessions for time window "${period}"`);
				}
				const { results } = await this.loadUsageSessionFiles(undefined, start.getTime());
				sessions = this.buildRecentSessionBucket(results, getTimeWindowStartDayKey(period, now));
				await this.applyDbContextToSessions(sessions);
			} else {
				const stats = this.currentUsageAnalysisStats ?? await this.calculateUsageAnalysisStats(true);
				sessions = stats.recentSessions?.[period] ?? [];
			}
		} catch (error) {
			this.error('Error loading recent sessions:', error);
		}
		this.panels.analysis.webview.postMessage({ command: 'recentSessionsLoaded', period, sessions });
	}

	/**
	 * Buckets already-parsed session results into last7 / last30 / currentMonth summaries,
	 * once per analysis calculation, so the Recent Sessions tab can serve any period from
	 * memory instead of re-parsing the whole session corpus on every period switch.
	 */
	private buildRecentSessionBuckets(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		now: Date
	): { last7: TodaySessionSummary[]; last30: TodaySessionSummary[]; currentMonth: TodaySessionSummary[] } {
		return bucketRecentSessions(this.buildRecentSessionItems(results), now);
	}

	private buildRecentSessionBucket(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		startKey: string
	): TodaySessionSummary[] {
		return this.buildRecentSessionItems(results)
			.filter(it => it.activityKey >= startKey)
			.map(it => it.value);
	}

	/**
	 * Aggregate the two explicit automatic-compaction signals emitted by supported
	 * session formats without exposing them as regular tool calls.
	 */
	private buildAutoCompactionStats(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		now: Date,
	): NonNullable<UsageAnalysisStats['autoCompactionsLast7Days']> {
		const startKey = getTimeWindowStartDayKey('last7', now);
		const bySource = { copilotCli: 0, claude: 0 };
		for (const result of results) {
			if (!result || this.computeLastActivityKey(result.sessionData, result.mtime) < startKey) { continue; }
			bySource.copilotCli += result.sessionData.truncationCount ?? 0;
			bySource.claude += result.sessionData.usageAnalysis?.toolCalls.byTool['__auto_compact__'] ?? 0;
		}
		return { total: bySource.copilotCli + bySource.claude, bySource };
	}

	private buildRecentSessionItems(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[]
	): { activityKey: string; interactions: number; value: TodaySessionSummary }[] {
		const items: { activityKey: string; interactions: number; value: TodaySessionSummary }[] = [];
		for (const r of results) {
			if (!r || r.sessionData.interactions === 0) { continue; }
			const analysis = r.sessionData.usageAnalysis || this.buildDefaultSessionAnalysis();
			const value = this.collectTodaySessionInfo(r.sessionData, r.sessionFile, analysis, r.sessionData.interactions, r.mtime);
			items.push({ activityKey: this.computeLastActivityKey(r.sessionData, r.mtime), interactions: r.sessionData.interactions, value });
		}
		items.sort((a, b) => b.interactions - a.interactions);
		return items;
	}

	computeLastActivityKey(sessionData: SessionFileCache, mtime: number): string {
		if (sessionData.dailyRollups && Object.keys(sessionData.dailyRollups).length > 0) {
			return Object.keys(sessionData.dailyRollups).sort().pop()!;
		}
		const lastActivity = sessionData.lastInteraction ? new Date(sessionData.lastInteraction) : new Date(mtime);
		return toLocalDayKey(lastActivity);
	}

	/** Maximum number of sessions with detected correction moments listed per repository. */
	private static readonly CORRECTION_SCAN_SESSIONS_PER_REPO = 25;

	/**
	 * Build the correction-moment report from already-parsed session results:
	 * sessions are first filtered to those carrying detected correction moments,
	 * then the 25 most recent of those are kept per repository.
	 * Moments come from the cached per-session usage analysis, so this is a
	 * pure in-memory regrouping — no extra parsing. Returns undefined when no
	 * session carried any moments.
	 */
	private buildCorrectionReport(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[]
	): CorrectionReport | undefined {
		const byRepo = new Map<string, { sessionFile: string; sessionData: SessionFileCache; mtime: number }[]>();
		for (const r of results) {
			const moments = r?.sessionData.usageAnalysis?.correctionMoments;
			if (!r || !moments || moments.length === 0) { continue; }
			const repo = _repoDisplayName(r.sessionData.repository || '(unknown)');
			if (!byRepo.has(repo)) { byRepo.set(repo, []); }
			byRepo.get(repo)!.push(r);
		}
		if (byRepo.size === 0) { return undefined; }

		const repos: CorrectionRepoGroup[] = [];
		const totals = _createEmptyCorrectionCounts();
		let sessionsWithMoments = 0;
		for (const [repository, entries] of [...byRepo.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			entries.sort((a, b) => b.mtime - a.mtime);
			const selectedEntries = entries.slice(0, CopilotTokenTracker.CORRECTION_SCAN_SESSIONS_PER_REPO);
			const sessions: CorrectionSessionEntry[] = selectedEntries
				.map(e => ({
					file: e.sessionFile,
					title: e.sessionData.title ?? null,
					lastInteraction: e.sessionData.lastInteraction ?? null,
					moments: e.sessionData.usageAnalysis!.correctionMoments!,
					totalMoments: this.correctionMomentCount(
						e.sessionData.usageAnalysis!.correctionCounts
							?? _summarizeCorrectionMoments(e.sessionData.usageAnalysis!.correctionMoments!)
					),
				}));
			const counts = _createEmptyCorrectionCounts();
			for (const entry of selectedEntries) {
				const analysis = entry.sessionData.usageAnalysis!;
				_mergeCorrectionCounts(counts, analysis.correctionCounts ?? _summarizeCorrectionMoments(analysis.correctionMoments!));
			}
			_mergeCorrectionCounts(totals, counts);
			sessionsWithMoments += sessions.length;
			repos.push({ repository, sessions, counts, sessionsWithMoments: sessions.length });
		}
		return { sessionsPerRepo: CopilotTokenTracker.CORRECTION_SCAN_SESSIONS_PER_REPO, repos, counts: totals, sessionsWithMoments };
	}

	correctionMomentCount(counts: CorrectionCounts): number {
		return counts.userCorrections + counts.editRetries + counts.editSelfCorrections
			+ counts.toolErrors + counts.agentSelfCorrections;
	}

	/**
	 * Build the repeated-task report from already-parsed session results:
	 * cluster the first user prompt of every scanned session (across all
	 * repositories) into tasks the user keeps prompting for manually —
	 * candidates for a reusable skill or prompt file. In-memory clustering
	 * over cached prompts; runs of Claude Code scheduled tasks and GitHub
	 * Copilot automations (data.db) are reported as scheduled tasks instead.
	 * Returns undefined when there is neither a cluster nor a scheduled run.
	 */
	private async buildRepeatedTaskReport(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
	): Promise<RepeatedTaskReport | undefined> {
		// GitHub Copilot automation runs from data.db, so scheduled runs are reported as scheduled tasks,
		// plus both apps' scheduled-task inventory for their schedule, repository and health.
		const [automationRuns, copilotAutomations, claudeTasks] = await Promise.all([
			this.copilotAppData.getAutomationRuns(), this.copilotAppData.getAutomations(), readClaudeScheduledTasks(),
		]);
		const report = _buildRepeatedTaskReport(results
			.filter((r): r is NonNullable<typeof r> => !!r)
			.map(r => ({
				file: r.sessionFile,
				firstUserPrompt: r.sessionData.usageAnalysis?.firstUserPrompt,
				title: r.sessionData.title,
				lastInteraction: r.sessionData.lastInteraction,
				mtime: r.mtime,
				repository: r.sessionData.repository,
				editor: this.getEditorTypeFromPath(r.sessionFile),
				copilotAutomation: automationRunName(r.sessionFile, automationRuns),
				// So a failed scheduled run can show what its session cost.
				tokens: r.sessionData.tokens,
				costUsd: r.sessionData.copilotExactCostDollars ?? this.calculateEstimatedCost(r.sessionData.modelUsage || {}),
			})), { scheduledTaskDefinitions: [...claudeTasks, ...copilotAutomations] });
		this._lastScheduledTasks = report?.scheduledTasks;
		return report;
	}

	private _resolveSessionModelTokens(sessionData: SessionFileCache, modelUsage: ModelUsage): { inputTok: number; outputTok: number; cachedTok: number } {
		let inputTok = 0, outputTok = 0, cachedTok = 0;
		for (const usage of Object.values(modelUsage)) {
			inputTok += usage.inputTokens || 0;
			outputTok += usage.outputTokens || 0;
			cachedTok += usage.cachedReadTokens || 0;
		}
		if (sessionData.debugLogInputTokens !== undefined) { inputTok = sessionData.debugLogInputTokens; }
		if (sessionData.debugLogOutputTokens !== undefined) { outputTok = sessionData.debugLogOutputTokens; }
		if (sessionData.cacheReadTokens !== undefined) { cachedTok = sessionData.cacheReadTokens; }
		return { inputTok, outputTok, cachedTok };
	}

	private collectTodaySessionInfo(
		sessionData: SessionFileCache, sessionFile: string,
		analysis: SessionUsageAnalysis, interactions: number, mtime: number
	): TodaySessionSummary {
		const modelUsage = sessionData.modelUsage || {};
		const { inputTok, outputTok, cachedTok } = this._resolveSessionModelTokens(sessionData, modelUsage);
		// Wall-clock duration (includes idle gaps between turns) — kept for reference/future use.
		const durationMs = computeSessionDurationMs(sessionData.firstInteraction, sessionData.lastInteraction);
		// Net/active duration (excludes idle gaps between turns) — this is what's shown as "Duration".
		// Only meaningful for formats with per-request timing data (e.g. VS Code Chat); other
		// formats (e.g. Copilot CLI JSONL) report 0 here, which must not shadow the wall-clock
		// duration below, or every such session would misleadingly show up as "<1m".
		const rawActiveDurationMs = analysis.sessionDuration?.activeDurationMs;
		const activeDurationMs = rawActiveDurationMs !== undefined && rawActiveDurationMs > 0 ? rawActiveDurationMs : undefined;
		const workspace = this.resolveSessionWorkspaceName(sessionData, sessionFile);
		return {
			title: sessionData.title || null, filePath: sessionFile, interactions,
			toolCalls: analysis.toolCalls.total, inputTokens: inputTok, outputTokens: outputTok,
			thinkingTokens: sessionData.thinkingTokens || 0, cachedTokens: cachedTok,
			totalTokens: computeSessionTotalTokens(inputTok, outputTok, sessionData.thinkingTokens || 0),
			estimatedCost: sessionData.copilotExactCostDollars ?? this.calculateEstimatedCost(modelUsage),
			editor: this.detectEditorSource(sessionFile), models: collectSessionModelIds(modelUsage, analysis?.modelEfficiency),
			lastActivity: sessionData.lastInteraction || new Date(mtime).toISOString(),
			...(sessionData.truncationCount ? { truncationCount: sessionData.truncationCount } : {}),
			...(sessionData.maxRequestInputTokens ? { maxRequestInputTokens: sessionData.maxRequestInputTokens } : {}),
			...(sessionData.contextTier ? { contextTier: sessionData.contextTier } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(activeDurationMs !== undefined ? { activeDurationMs } : {}),
			...(workspace ? { workspace } : {}),
			...(sessionData.subAgentCalls ? { subAgentCalls: sessionData.subAgentCalls } : {}),
		};
	}

	/**
	 * Best-effort workspace name for a session summary. Prefers the workspace
	 * folder path already cached on the session data, then the repository name,
	 * then workspaceStorage folder resolution. Returns undefined when
	 * attribution is unavailable.
	 */
	private resolveSessionWorkspaceName(sessionData: SessionFileCache, sessionFile: string): string | undefined {
		return _resolveSessionWorkspaceName(sessionData, sessionFile, this._workspaceIdToFolderCache);
	}

	/**
	 * Asks for a workspace's customization files to be in `_customizationFilesCache` by the next
	 * `resolvePendingCustomizationScans()`. It does not scan: the discovery is a recursive
	 * synchronous directory walk that took over a minute across a real set of workspaces, and
	 * this is called from the synchronous per-session aggregation loop on the host's only thread.
	 */
	private ensureWorkspaceCustomizationCached(norm: string): void {
		if (this._customizationFilesCache.has(norm)) { return; }
		this._pendingCustomizationScans.add(norm);
	}

	/**
	 * Runs the scans queued by `ensureWorkspaceCustomizationCached()` — on the worker threads, in
	 * parallel — and fills the cache. Must be awaited before anything reads
	 * `_customizationFilesCache`. A scan that fails leaves its workspace uncached, which readers
	 * already treat as "no customization files", exactly like a failed synchronous scan did.
	 */
	private async resolvePendingCustomizationScans(): Promise<void> {
		if (this._pendingCustomizationScans.size === 0) { return; }
		const workspaces = [...this._pendingCustomizationScans].filter((norm) => !this._customizationFilesCache.has(norm));
		this._pendingCustomizationScans.clear();
		const generation = this._cacheGeneration;
		await Promise.all(workspaces.map(async (norm) => {
			let files = this._customizationScans.get(norm, generation);
			try {
				files ??= await this.runOffHostThread(
					(pool) => pool.scanCustomizationFiles(norm),
					async () => { await yieldToEventLoop(); return _scanCustomizationFilesForWorkspace(norm); },
				);
			} catch { /* ignore scan errors per workspace */ }
			// A cache clear while this scan was away makes its answer stale; drop it. The workspace then stays
			// uncached until the next run clears and rebuilds the cache, which is fine: the run that asked for it
			// is itself being discarded as stale (see isRefreshSuperseded).
			if (files && generation === this._cacheGeneration && !this._customizationFilesCache.has(norm)) {
				this._customizationFilesCache.set(norm, files);
				this._customizationScans.set(norm, generation, files);
			}
		}));
	}

	private trackWorkspaceForSession(
		sessionFile: string, interactions: number,
		sessionCounts: Map<string, number>, interactionCounts: Map<string, number>,
		unresolvedIds: Set<string>, unresolvedCounts: Map<string, number>,
		fallbackWorkspacePath?: string, repository?: string
	): void {
		const workspaceId = _extractWorkspaceIdFromSessionPath(sessionFile);
		try {
			// Prefer VS Code's workspaceStorage-based resolution (covers Copilot Chat sessions).
			// Non-VS Code editors (Copilot CLI, JetBrains, Claude Code, etc.) don't live under a
			// "workspaceStorage" folder, so fall back to the workspace/cwd path already resolved
			// onto sessionData (e.g. Copilot CLI's workspace.yaml `cwd` or session-store.db `cwd`)
			// so those workspaces still show up in the Copilot Customization Files health matrix.
			const workspaceFolder = _resolveWorkspaceFolderWithFallback(sessionFile, this._workspaceIdToFolderCache, fallbackWorkspacePath);
			if (workspaceFolder) {
				// `\\?\C:\…` and `C:\…` are one folder: drop the long-path prefix before keying.
				const norm = path.normalize(_stripWindowsLongPathPrefix(workspaceFolder));
				sessionCounts.set(norm, (sessionCounts.get(norm) || 0) + 1);
				interactionCounts.set(norm, (interactionCounts.get(norm) || 0) + interactions);
				if (repository) {
					const remotes = this._workspaceRepositoryAccum.get(norm) ?? new Set<string>();
					remotes.add(repository);
					this._workspaceRepositoryAccum.set(norm, remotes);
				}
				this.ensureWorkspaceCustomizationCached(norm);
			} else if (workspaceId) {
				unresolvedIds.add(workspaceId);
				unresolvedCounts.set(workspaceId, (unresolvedCounts.get(workspaceId) || 0) + interactions);
			}
		} catch (e) {
			if (workspaceId) {
				unresolvedIds.add(workspaceId);
				unresolvedCounts.set(workspaceId, (unresolvedCounts.get(workspaceId) || 0) + interactions);
			}
		}
	}

	/** Increments `period.delegationSessions` when the session was classified as `Delegation` (see `taskClassification.ts`). */
	private _incrementDelegationSessions(period: UsageAnalysisPeriod, sessionData: SessionFileCache): void {
		if (sessionData.taskCategory !== 'Delegation') { return; }
		period.delegationSessions = (period.delegationSessions ?? 0) + 1;
	}

	/**
	 * Accumulate this session's skill invocations into `_skillCallsByEditorAccum`
	 * (skillName -> editorSource -> count), which names the skills to find descriptions for
	 * and the workspaces to look in. Only resolves editorSource when there's actually a skill call to
	 * attribute, since `detectEditorSource` does path-based work best skipped otherwise.
	 */
	private _accumulateSkillCallsByEditor(sessionFile: string, analysis: SessionUsageAnalysis, workspaceFolderPath?: string): void {
		const byName = analysis.skillCalls?.byName;
		if (!byName) { return; }
		const entries = Object.entries(byName);
		if (entries.length === 0) { return; }
		const editorSource = this.detectEditorSource(sessionFile);
		for (const [skillName, count] of entries) {
			let byEditor = this._skillCallsByEditorAccum.get(skillName);
			if (!byEditor) { byEditor = new Map(); this._skillCallsByEditorAccum.set(skillName, byEditor); }
			byEditor.set(editorSource, (byEditor.get(editorSource) || 0) + count);
			if (workspaceFolderPath) {
				let paths = this._skillWorkspacePathsAccum.get(skillName);
				if (!paths) { paths = new Set(); this._skillWorkspacePathsAccum.set(skillName, paths); }
				paths.add(workspaceFolderPath);
			}
		}
	}

	/** Plain-object snapshot of `_toolCallsByEditorAccum` for the stats payload. */
	private _buildToolCallsByEditor(): Record<string, Record<string, number>> {
		return toolCallsByEditorToRecord(this._toolCallsByEditorAccum);
	}

	/**
	 * Accumulate this session's tool calls (general tools, MCP tools and MCP servers) into
	 * `_toolCallsByEditorAccum` (toolName -> editorSource -> count).
	 */
	private _accumulateToolCallsByEditor(sessionFile: string, analysis: SessionUsageAnalysis): void {
		const sources = [analysis.toolCalls.byTool, analysis.mcpTools.byTool, analysis.mcpTools.byServer];
		if (sources.every(s => Object.keys(s).length === 0)) { return; }
		const editorSource = this.detectEditorSource(sessionFile);
		// 'Unknown' means no editor could be identified; leave it out so reports fall back to the no-editor format.
		if (editorSource === 'Unknown') { return; }
		for (const source of sources) {
			for (const [name, count] of Object.entries(source)) {
				let byEditor = this._toolCallsByEditorAccum.get(name);
				if (!byEditor) { byEditor = new Map(); this._toolCallsByEditorAccum.set(name, byEditor); }
				byEditor.set(editorSource, (byEditor.get(editorSource) || 0) + count);
			}
		}
	}

	/**
	 * Skill name -> description, for the Efficiency Skills tab. Covers the skills invoked in the
	 * last 30 days plus those in `sessionInputs`, whose window is longer. Three tiers, in order:
	 * 1. `curationAnalysis.availableTools` (populated by `discoverSkillEntries()`, scoped to
	 *    the currently open workspace(s)).
	 * 2. For an invoked skill still missing a description — e.g. one invoked from a repo
	 *    that isn't open right now — a targeted lookup in that skill's own historical
	 *    workspace path(s) via `findSkillDescriptionInWorkspaces()`.
	 * 3. `builtinCommandDescriptions.json` — many "skills" invoked via a bare `/name` are
	 *    actually the CLI's own built-in commands (e.g. Copilot CLI's `/model`, `/login`),
	 *    baked into the binary with no SKILL.md anywhere to find. This static, hand-curated
	 *    list (sourced from Claude Code's and Copilot CLI's official docs) is the last resort.
	 */
	_buildSkillDescriptions(sessionInputs: readonly { skillCalls?: Record<string, number> }[] = []): Record<string, string> {
		const descriptions = skillDescriptionsFromStats(this.currentUsageAnalysisStats);
		const builtins = builtinCommandDescriptionsData as { [key: string]: string };
		const skillNames = new Set([...this._skillCallsByEditorAccum.keys(), ...sessionInputs.flatMap(s => Object.keys(s.skillCalls ?? {}))]);
		for (const skillName of skillNames) {
			if (descriptions[skillName]) { continue; }
			const workspacePaths = this._skillWorkspacePathsAccum.get(skillName);
			const found = workspacePaths && workspacePaths.size > 0
				? _findSkillDescriptionInWorkspaces(skillName, workspacePaths)
				: undefined;
			if (found) { descriptions[skillName] = found; }
			else if (builtins[skillName]) { descriptions[skillName] = builtins[skillName]; }
		}
		return descriptions;
	}

	private aggregateSessionFileIntoStats(
		r: { sessionFile: string; sessionData: SessionFileCache; mtime: number },
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
		wsMaps: { workspaceSessionCounts: Map<string, number>; workspaceInteractionCounts: Map<string, number>; unresolvedWorkspaceIds: Set<string>; unresolvedWorkspaceInteractionCounts: Map<string, number> },
		todaySessionsList: TodaySessionSummary[]
	): void {
		const { sessionFile, sessionData, mtime } = r;
		const interactions = sessionData.interactions;
		const sessionTokens = (sessionData.actualTokens ?? 0) > 0 ? sessionData.actualTokens! : sessionData.tokens;
		// A file without tokens or interactions is not a session, anywhere (src/sessionCounting.ts).
		if (!sessionContributesToTotals({ tokens: sessionTokens, interactions, file: sessionFile })) { return; }
		// A sub-agent transcript adds its usage to the period but is folded into its parent session (0 or 1).
		const counts = Number(sessionCountsAsSession({ tokens: sessionTokens, interactions, file: sessionFile }));
		const analysis = sessionData.usageAnalysis || this.buildDefaultSessionAnalysis();
		const lastActivityUtcKey = this.computeLastActivityKey(sessionData, mtime);
		const inLast30Days = lastActivityUtcKey >= periods.last30DaysUtcStartKey;
		const inLastMonth = lastActivityUtcKey >= periods.lastMonthUtcStartKey && lastActivityUtcKey <= periods.lastMonthUtcEndKey;
		// month-to-date is always a subset of last 30 days, so this guard also covers it.
		if (!inLast30Days && !inLastMonth) { return; }
		if (inLast30Days) {
			periods.last30DaysStats.sessions += counts;
			this.mergeUsageAnalysis(periods.last30DaysStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.last30DaysStats, sessionData);
			_mergeSessionSpend(periods.last30DaysStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.modelPricing);
			this._incrementDelegationSessions(periods.last30DaysStats, sessionData);
			this.trackWorkspaceForSession(sessionFile, interactions,
				wsMaps.workspaceSessionCounts, wsMaps.workspaceInteractionCounts,
				wsMaps.unresolvedWorkspaceIds, wsMaps.unresolvedWorkspaceInteractionCounts,
				sessionData.workspaceFolderPath, sessionData.repository);
			this._accumulateSkillCallsByEditor(sessionFile, analysis, sessionData.workspaceFolderPath);
			this._accumulateToolCallsByEditor(sessionFile, analysis);
		}
		if (lastActivityUtcKey >= periods.monthUtcStartKey) {
			periods.monthStats.sessions += counts;
			this.mergeUsageAnalysis(periods.monthStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.monthStats, sessionData);
			_mergeSessionSpend(periods.monthStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.modelPricing);
			this._incrementDelegationSessions(periods.monthStats, sessionData);
		}
		if (inLastMonth) {
			periods.lastMonthStats.sessions += counts;
			this.mergeUsageAnalysis(periods.lastMonthStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.lastMonthStats, sessionData);
			_mergeSessionSpend(periods.lastMonthStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.modelPricing);
			this._incrementDelegationSessions(periods.lastMonthStats, sessionData);
		}
		if (lastActivityUtcKey === periods.todayUtcKey) {
			periods.todayStats.sessions += counts;
			this.mergeUsageAnalysis(periods.todayStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.todayStats, sessionData);
			_mergeSessionSpend(periods.todayStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.modelPricing);
			this._incrementDelegationSessions(periods.todayStats, sessionData);
			todaySessionsList.push(this.collectTodaySessionInfo(sessionData, sessionFile, analysis, interactions, mtime));
		}
	}

	/** Get-or-create the contextWindow aggregate on a usage period. */
	private _ensureContextWindow(period: UsageAnalysisPeriod): NonNullable<UsageAnalysisPeriod['contextWindow']> {
		if (!period.contextWindow) {
			period.contextWindow = { maxRequestInputTokens: 0, maxRequestModels: [], tierCounts: {} };
		}
		return period.contextWindow;
	}

	/** Get-or-create the contextPressure aggregate on a usage period. */
	private _ensureContextPressure(period: UsageAnalysisPeriod): NonNullable<UsageAnalysisPeriod['contextPressure']> {
		return ensureContextPressure(period);
	}

	/** Automatic compaction/truncation events recorded for one session, across all formats. */
	private _sessionCompactionEvents(sessionData: SessionFileCache): number {
		return sessionCompactionEvents(sessionData);
	}

	/** True when a session carries any usable context-window or compaction signal. */
	private _hasContextSignal(sessionData: SessionFileCache): boolean {
		return hasContextSignal(sessionData);
	}

	/** Count one session towards a period's per-session context-exhaustion counters. */
	private _mergeContextPressure(period: UsageAnalysisPeriod, sessionData: SessionFileCache): void {
		mergeSessionContextPressure(period, sessionData);
	}

	/** Fold one session's context-window fields (from its cache entry) into a period aggregate. */
	private _mergeContextWindowStats(period: UsageAnalysisPeriod, sessionData: SessionFileCache): void {
		this._mergeContextPressure(period, sessionData);
		if (!sessionData.maxRequestInputTokens && !sessionData.contextTier) { return; }
		const cw = this._ensureContextWindow(period);
		if ((sessionData.maxRequestInputTokens ?? 0) > cw.maxRequestInputTokens) {
			cw.maxRequestInputTokens = sessionData.maxRequestInputTokens!;
			cw.maxRequestModels = Object.keys(sessionData.modelUsage || {});
		}
		if (sessionData.contextTier) {
			cw.tierCounts[sessionData.contextTier] = (cw.tierCounts[sessionData.contextTier] ?? 0) + 1;
		}
	}

	private aggregateUsageFileResults(
		usageResults: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
		wsMaps: { workspaceSessionCounts: Map<string, number>; workspaceInteractionCounts: Map<string, number>; unresolvedWorkspaceIds: Set<string>; unresolvedWorkspaceInteractionCounts: Map<string, number> },
		todaySessionsList: TodaySessionSummary[], totalFiles: number
	): void {
		let processed = 0;
		const progressInterval = Math.max(1, Math.floor(totalFiles / 20));
		for (const r of usageResults) {
			try {
				if (r) { this.aggregateSessionFileIntoStats(r, periods, wsMaps, todaySessionsList); }
			} catch (fileError) {
				this.warn(`Error processing session file for usage analysis: ${fileError}`);
			}
			processed++;
			if (processed % progressInterval === 0) {
				this.log(`🔍 [Usage Analysis] Progress: ${processed}/${totalFiles} files (${Math.round(processed / totalFiles * 100)}%)`);
			}
		}
	}

	/**
	 * Dedup compares the customization files of the workspaces it merges, and may name new
	 * canonical workspaces of its own, so the queued scans are resolved on both sides of it.
	 */
	private async deduplicateWorkspacePathsWithScans(sessionCounts: Map<string, number>, interactionCounts: Map<string, number>): Promise<void> {
		await this.resolvePendingCustomizationScans();
		await this.deduplicateWorkspacePaths(sessionCounts, interactionCounts);
		await this.resolvePendingCustomizationScans();
		this.mergeGroupCustomizationScans();
	}

	/**
	 * Folds worktrees, clones, case variants and remote spellings of one repository into a single
	 * workspace (rules and tests live in src/workspaceGrouping.ts). The count maps are rewritten
	 * to be keyed by each group's canonical path, and a canonical path nobody has scanned yet (a
	 * main checkout reached through a worktree) is queued for its own customization scan.
	 */
	private async deduplicateWorkspacePaths(sessionCounts: Map<string, number>, interactionCounts: Map<string, number>): Promise<void> {
		const paths = new Set([...sessionCounts.keys(), ...interactionCounts.keys()]);
		const entries = [...paths].flatMap(p => _workspaceEntriesWithRemotes(
			p, sessionCounts.get(p) || 0, interactionCounts.get(p) || 0, this._workspaceRepositoryAccum.get(p),
		));
		// Disk checks run asynchronously before the (pure, synchronous) grouping, so a slow or
		// network-mounted workspace cannot block the extension host.
		const groups = _groupWorkspaces(entries, await _prefetchWorkspaceGroupingProbes(entries));
		sessionCounts.clear();
		interactionCounts.clear();
		this._workspaceGroups = new Map();
		for (const group of groups) {
			sessionCounts.set(group.canonicalPath, group.sessionCount);
			interactionCounts.set(group.canonicalPath, group.interactionCount);
			this._workspaceGroups.set(group.canonicalPath, group);
			this.ensureWorkspaceCustomizationCached(group.canonicalPath);
		}
	}

	/**
	 * After the scans resolve: a group's customization files are the union of its canonical
	 * folder's and every member's (mergeGroupCustomizationFiles), so a file present in any
	 * folder of the repository counts. Member entries are then dropped from the cache.
	 */
	private mergeGroupCustomizationScans(): void {
		for (const group of this._workspaceGroups.values()) {
			const folders = _groupFolders(group);
			if (folders.length < 2) { continue; }
			const merged = _mergeGroupCustomizationFiles(folders.map(f => this._customizationFilesCache.get(f)));
			for (const member of folders.slice(1)) { this._customizationFilesCache.delete(member); }
			this._customizationFilesCache.set(group.canonicalPath, merged);
		}
	}

	private buildUsageCustomizationMatrix(
		sessionCounts: Map<string, number>, interactionCounts: Map<string, number>,
		unresolvedIds: Set<string>, unresolvedCounts: Map<string, number>
	): void {
		try {
			// Rows, issue counts and missed potential are assembled by the shared builder every
			// host calls (src/customizationMatrix.ts); this host supplies the full scan's files.
			const { customizationMatrix, missedPotential } = _buildWorkspaceCustomization({
				customizationTypes: _copilotCustomizationTypes(),
				workspaces: [...sessionCounts].map(([workspacePath, sessionCount]) => ({
					path: workspacePath, sessionCount,
					interactionCount: interactionCounts.get(workspacePath) || 0,
					group: this._workspaceGroups.get(workspacePath),
				})),
				filesFor: (workspacePath) => this._customizationFilesCache.get(workspacePath),
				unresolvedWorkspaces: new Map([...unresolvedIds].map(id => [id, unresolvedCounts.get(id) || 0])),
			});
			this._lastCustomizationMatrix = customizationMatrix;
			const artefactNames = customizationMatrix.ungroupedWorkspaceNames ?? [];
			if (artefactNames.length > 0) {
				this.log(`🔍 [Usage Analysis] ${artefactNames.length} workspace name(s) look like ungrouped worktrees or clones: ${artefactNames.slice(0, 5).join(', ')}`);
			}
			this._lastMissedPotential = missedPotential;
		} catch (e) { /* ignore overall customization scanning errors */ }
	}

	/**
	 * Merge usage analysis data into period stats
	 */
	private mergeUsageAnalysis(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis, sessionFile?: string): void {
		return _mergeUsageAnalysis(period, analysis, sessionFile ? this.detectEditorSource(sessionFile) : undefined);
	}




	/**
	 * Analyze a session file for usage patterns (tool calls, modes, context references, MCP tools)
	 */

	/**
	 * Calculate model switching statistics for a session file.
	 * This method updates the analysis.modelSwitching field in place.
	 */

	/**
	 * Check if a tool name indicates it's an MCP (Model Context Protocol) tool.
	 * MCP tools are identified by names starting with "mcp." or "mcp_"
	 */
	private isMcpTool(toolName: string): boolean {
		return _isMcpTool(toolName);
	}

	/**
	 * Normalize an MCP tool name so that equivalent tools from different servers
	 * (local stdio vs remote) are counted under a single canonical key in "By Tool" views.
	 * Maps mcp_github_github_<action> → mcp_io_github_git_<action>.
	 */

	/**
	 * Extract server name from an MCP tool name.
	 * MCP tool names follow the format: mcp.server.tool or mcp_server_tool
	 * For example: "mcp.io.github.git.assign_copilot_to_issue" → "GitHub MCP"
	 * Uses the display name from toolNames.json (the part before the colon).
	 * Falls back to extracting the second segment if no mapping exists.
	 */
	private extractMcpServerName(toolName: string): string {
		return _extractMcpServerName(toolName, this.toolNameMap);
	}

	/**
	 * Derive conversation patterns from already-computed mode usage.
	 * Called before every return in analyzeSessionUsage to ensure all file formats get patterns.
	 */

	/**
	 * Track enhanced metrics from session files:
	 * - Edit scope (single vs multi-file edits)
	 * - Apply button usage (codeblockUri with isEdit flag)
	 * - Session duration data
	 * - Conversation patterns (multi-turn sessions)
	 * - Agent type usage
	 */

	/**
	 * Analyze a request object for all context references.
	 * This is the unified method that processes text, contentReferences, and variableData.
	 */
	private analyzeRequestContext(request: any, refs: ContextReferenceUsage): void {
		return _analyzeRequestContext(request, refs);
	}

	/**
	 * Analyze text for context references like #file, #selection, @workspace
	 */
	private analyzeContextReferences(text: string, refs: ContextReferenceUsage): void {
		return _analyzeContextReferences(text, refs);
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
	private copilotCliKindsFor(sessionFile: string): Array<'scout' | 'app'> {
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

	private async getUsageAnalysisFromSessionCached(sessionFile: string, mtime: number, fileSize: number): Promise<SessionUsageAnalysis> {
		const sessionData = await this.getSessionFileDataCached(sessionFile, mtime, fileSize);
		const analysis = sessionData.usageAnalysis || this.buildDefaultSessionAnalysis();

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
	private enrichDetailsWithEditorInfo(sessionFile: string, details: SessionFileDetails): void {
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
	private async getSessionFileDetailsFromCache(sessionFile: string, stat: fs.Stats): Promise<SessionFileDetails | undefined> {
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

	/**
	 * Extract full session log data including chat turns for the log viewer.
	 */
	async getSessionLogData(sessionFile: string, strict = false): Promise<SessionLogData> {
		// Use pre-enriched details from the diagnostics cache when available — it carries
		// hierarchy data (parentInfo, childInfo) populated by analysis/sessionHierarchy.ts
		// during the background load.
		const cached = this.diagnosticsPanel.diagnosticsCachedFiles.find(f => f.file === sessionFile);
		const details = cached ?? await this.getSessionFileDetails(sessionFile);
		let subAgentsStarted: number | undefined;
		let hydraFusion: HydraFusionSummary | undefined;
		let turns: ChatTurn[] = [];

		try {
			const eco = this.findEcosystem(sessionFile);
			if (eco?.buildTurns) {
				const result = await eco.buildTurns(sessionFile, { includeSidechainInstructions: strict });
				assertViewableSessionTurns(result.turns, strict);
				return this.buildBaseLogData(details, result.turns, undefined, undefined, eco, sessionFile, result.actualTokens);
			}

			const fileContent = await fs.promises.readFile(sessionFile, 'utf8');
			if (this.isUuidPointerFile(fileContent)) {
				assertViewableSessionTurns([], strict);
				return this.buildBaseLogData(details, [], undefined);
			}

			const isJsonlContent = sessionFile.endsWith('.jsonl') || this.isJsonlContent(fileContent);
			if (isJsonlContent) {
				const lines = fileContent.trim().split('\n').filter(l => l.trim());
				const isDeltaBased = this.detectIsDeltaBased(lines);
				if (isDeltaBased) {
					turns = await this.buildDeltaJsonlTurns(lines);
				} else {
					const cliResult = await this.buildCliJsonlTurns(lines, sessionFile, fileContent);
					turns = cliResult.turns;
					subAgentsStarted = cliResult.subAgentsStarted;
					hydraFusion = analyzeHydraFusionSession(fileContent);
				}
			} else {
				const sessionContent = JSON.parse(fileContent);
				turns = this.buildJsonSessionTurns(sessionContent);
			}
		} catch (error) {
			if (strict) { throw error; }
			this.warn(`Error extracting chat turns from ${sessionFile}: ${error}`);
		}

		assertViewableSessionTurns(turns, strict);
		let usageAnalysis: SessionUsageAnalysis | undefined;
		try {
			const mtimeMs = new Date(details.modified).getTime();
			usageAnalysis = await this.getUsageAnalysisFromSessionCached(sessionFile, mtimeMs, details.size);
		} catch (usageError) {
			if (strict) { throw usageError; }
			this.warn(`Error loading usage analysis for ${sessionFile}: ${usageError}`);
		}

		const sessionCache = this.getCachedSessionData(sessionFile);
		return this.buildBaseLogData(details, turns, usageAnalysis, sessionCache, undefined, undefined, undefined, { subAgentsStarted, hydraFusion });
	}

	private buildBaseLogData(
		details: SessionFileDetails,
		turns: ChatTurn[],
		usageAnalysis: SessionUsageAnalysis | undefined,
		sessionCache?: SessionFileCache | null,
		eco?: IEcosystemAdapter | null,
		sessionFile?: string,
		ecoActualTokens?: number,
		/** Extras only the CLI JSONL path can supply; every other caller leaves them out. */
		extras: { subAgentsStarted?: number; hydraFusion?: HydraFusionSummary } = {}
	): SessionLogData {
		const editorName = details.editorName || (eco && sessionFile ? getEcosystemDisplayName(eco, sessionFile) : details.editorSource);
		const actualTokens = ecoActualTokens ?? sessionCache?.actualTokens ?? 0;
		const editorNote = editorName === 'Cursor' ? {
			items: [
				'Token counts reflect the context window size at the last request (contextTokensUsed), not cumulative per-turn billing.',
				'Output tokens are not stored locally — Cursor proxies all AI calls through its backend.',
				'Per-turn input/output token breakdown is unavailable (shown as 0).',
				'For accurate billing data, check the Cursor dashboard at cursor.com/settings.',
			],
		} : undefined;
		attachEstimatedTurnCosts(turns, this.modelPricing, getPricingSourceForEditor(editorName));
		return {
			file: details.file, title: details.title || null, editorSource: details.editorSource,
			editorName, size: details.size, modified: details.modified, interactions: details.interactions,
			contextReferences: details.contextReferences, firstInteraction: details.firstInteraction,
			lastInteraction: details.lastInteraction, turns, usageAnalysis, actualTokens,
			...(editorNote ? { editorNote } : {}),
			...(details.parentInfo ? { parentInfo: details.parentInfo } : {}),
			...(details.childInfo ? { childInfo: details.childInfo, totalChildCount: details.totalChildCount } : {}),
			...(extras.hydraFusion ? { hydraFusion: extras.hydraFusion } : {}),
			...this.buildLogDataCacheFields(sessionCache, extras.subAgentsStarted ?? ((details.totalChildCount ?? 0) > 0 ? details.totalChildCount : undefined)),
		};
	}

	private buildLogDataCacheFields(sessionCache: SessionFileCache | null | undefined, subAgentsStarted?: number): Partial<SessionLogData> {
		return {
			...(sessionCache?.cacheReadTokens ? { cachedTokens: sessionCache.cacheReadTokens } : {}),
			...(subAgentsStarted !== undefined ? { subAgentsStarted } : {}),
			...(sessionCache?.debugLogInputTokens !== undefined ? { debugLogInputTokens: sessionCache.debugLogInputTokens } : {}),
			...(sessionCache?.debugLogOutputTokens !== undefined ? { debugLogOutputTokens: sessionCache.debugLogOutputTokens } : {}),
			...(sessionCache?.modelTurns !== undefined ? { modelTurns: sessionCache.modelTurns } : {}),
			...(sessionCache?.truncationCount ? { truncationCount: sessionCache.truncationCount, messagesRemovedByTruncation: sessionCache.messagesRemovedByTruncation } : {}),
		};
	}

	private detectIsDeltaBased(lines: string[]): boolean {
		if (lines.length === 0) { return false; }
		try {
			const firstLine = JSON.parse(lines[0]);
			return firstLine && typeof firstLine.kind === 'number';
		} catch { return false; }
	}

	private async buildDeltaJsonlTurns(lines: string[]): Promise<ChatTurn[]> {
		const turns: ChatTurn[] = [];
		const { sessionState } = await _reconstructJsonlStateAsync(lines);
		const { effortByRequestId } = _buildReasoningEffortTimeline(lines);
		const rawUsageFallback = this.extractPerRequestUsageFromRawLines(lines);

		let sessionMode: 'ask' | 'agent' | 'plan' | 'customAgent' = 'ask';
		let currentModel: string | null = null;
		if (sessionState.inputState?.mode) {
			sessionMode = this.getModeType(sessionState.inputState.mode);
			if (sessionState.inputState?.selectedModel?.metadata?.id) {
				currentModel = sessionState.inputState.selectedModel.metadata.id;
			}
		}

		const requests = sessionState.requests || [];
		for (let i = 0; i < requests.length; i++) {
			const request = requests[i];
			if (!request || !request.requestId) { continue; }
			const turn = this.buildDeltaTurn(i, request, sessionMode, currentModel, effortByRequestId, rawUsageFallback);
			turns.push(turn);
		}
		return turns;
	}

	private buildDeltaTurn(i: number, request: any, sessionMode: 'ask' | 'agent' | 'plan' | 'customAgent', currentModel: string | null, effortByRequestId: Map<string, string>, rawUsageFallback: Map<number, { promptTokens: number; outputTokens: number }>): ChatTurn {
		const contextRefs = this.createEmptyContextRefs();
		const userMessage = request.message?.text || '';
		this.analyzeRequestContext(request, contextRefs);
		const requestModel = this.resolveDeltaTurnModel(request, currentModel);
		const { responseText, thinkingText, toolCalls, mcpTools } = this.extractResponseData(request.response || []);
		const actualUsage = this.extractActualUsageFromRequest(request, rawUsageFallback, i);
		return {
			turnNumber: i + 1,
			timestamp: request.timestamp ? new Date(request.timestamp).toISOString() : null,
			mode: sessionMode, userMessage, assistantResponse: responseText, model: requestModel,
			autoRouted: isCopilotAutoRequest(request),
			toolCalls, contextReferences: contextRefs, mcpTools,
			inputTokensEstimate: this.estimateTokensFromText(userMessage, requestModel),
			outputTokensEstimate: this.estimateTokensFromText(responseText, requestModel),
			thinkingTokensEstimate: this.estimateTokensFromText(thinkingText, requestModel),
			actualUsage, thinkingEffort: effortByRequestId.get(request.requestId)
		};
	}

	/**
	 * Resolves the model actually used for one delta-format turn. `request.modelId`
	 * is only the generic `"auto"`/`"copilot/auto"` id when Copilot's Auto routing
	 * was used — the real per-turn model is only recoverable via `getModelFromRequest`
	 * (which reads the response stream's `autoModeResolution` item). Preferring a raw
	 * `"auto"` modelId here would otherwise price every Auto-routed turn as an unknown
	 * model, silently dropping its cost from the Session Steps Overview table.
	 *
	 * When a turn is explicitly Auto-routed but its response has no `autoModeResolution`
	 * item (e.g. an older session predating that field), the `"auto"` sentinel is kept
	 * as-is rather than falling back to `currentModel` — the session's selected model can
	 * differ from whatever Auto actually picked, and substituting it would silently
	 * mislabel/misprice the turn.
	 */
	private resolveDeltaTurnModel(request: any, currentModel: string | null): string {
		return _getModelFromRequest(request, this.modelPricing, currentModel || 'gpt-4');
	}

	private extractActualUsageFromRequest(request: any, rawUsageFallback: Map<number, { promptTokens: number; outputTokens: number }>, index: number): ActualUsage | undefined {
		const resultDetails = typeof request.result?.details === 'string' ? request.result.details : undefined;
		if (request.result?.usage) {
			return this.extractUsageFromResultUsage(request.result.usage, resultDetails);
		}
		if (typeof request.result?.promptTokens === 'number' && typeof request.result?.outputTokens === 'number') {
			return { completionTokens: request.result.outputTokens, promptTokens: request.result.promptTokens, details: resultDetails };
		}
		const meta = request.result?.metadata;
		if (meta && typeof meta.promptTokens === 'number' && typeof meta.outputTokens === 'number') {
			return { completionTokens: meta.outputTokens, promptTokens: meta.promptTokens, details: resultDetails };
		}
		const extracted = rawUsageFallback.get(index);
		if (extracted) { return { completionTokens: extracted.outputTokens, promptTokens: extracted.promptTokens }; }
		return undefined;
	}

	private extractUsageFromResultUsage(u: any, details: string | undefined): ActualUsage {
		return {
			completionTokens: typeof u.completionTokens === 'number' ? u.completionTokens : 0,
			promptTokens: typeof u.promptTokens === 'number' ? u.promptTokens : 0,
			promptTokenDetails: Array.isArray(u.promptTokenDetails) ? u.promptTokenDetails : undefined,
			details
		};
	}

	private async buildCliJsonlTurns(lines: string[], sessionFile: string, fileContent: string): Promise<{ turns: ChatTurn[]; subAgentsStarted: number | undefined }> {
		const turns: ChatTurn[] = [];
		let subAgentsStarted: number | undefined;
		const isJetBrainsFile = isJetBrainsSessionPath(sessionFile);
		const jetBrainsModelHint: string | null = isJetBrainsFile ? detectJetBrainsModelHintFromContent(fileContent) : null;
		let cliSessionModel = isJetBrainsFile ? (jetBrainsModelHint || 'unknown') : 'unknown';
		let cliSessionEffort: string | undefined;

		const fusionAuto = isCopilotFusionAutoSession(lines);
		cliSessionModel = resolveCopilotRouterModel(this.detectCliSessionModel(lines, isJetBrainsFile, jetBrainsModelHint, cliSessionModel), fusionAuto);
		const modelRef = { value: cliSessionModel, fusionAuto };
		const effortRef = { value: cliSessionEffort };

		const subAgentOutputTokenMap = new Map<string, number>();
		let turnNumber = 0;

		for (const line of lines) {
			try {
				const event = JSON.parse(line);
				const result = this.processCliEventForTurns(event, turns, modelRef, effortRef, isJetBrainsFile, jetBrainsModelHint, turnNumber, subAgentOutputTokenMap);
				if (result.turnAdded) { turnNumber++; }
				if (result.subAgentStarted) { subAgentsStarted = (subAgentsStarted ?? 0) + 1; }
			} catch { /* skip malformed */ }
		}

		this.attachSubAgentTokens(turns, subAgentOutputTokenMap, modelRef.value);
		return { turns, subAgentsStarted };
	}

	private detectCliSessionModel(lines: string[], isJetBrainsFile: boolean, jetBrainsModelHint: string | null, defaultModel: string): string {
		if (isJetBrainsFile && jetBrainsModelHint) { return jetBrainsModelHint; }
		for (const line of lines) {
			try {
				const model = this.pickModelFromCliEvent(JSON.parse(line));
				if (model) { return model; }
			} catch { /* skip */ }
		}
		return defaultModel;
	}

	private pickModelFromCliEvent(ev: any): string | null {
		if (ev.type === 'session.start' && ev.data) {
			return ev.data.selectedModel || ev.data.model || null;
		}
		if (ev.type === 'session.model_change') { return ev.data?.newModel || null; }
		const modelEventTypes = ['assistant.message', 'tool.execution_complete', 'assistant.turn_start'];
		if (modelEventTypes.includes(ev.type)) { return ev.data?.model || null; }
		return null;
	}

	private processCliEventForTurns(event: any, turns: ChatTurn[], modelRef: { value: string; fusionAuto: boolean }, effortRef: { value: string | undefined }, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number, subAgentOutputTokenMap: Map<string, number>): { turnAdded: boolean; subAgentStarted: boolean } {
		const subAgentStarted = event.type === 'subagent.started';
		let turnAdded = false;
		if (event.type === 'session.model_change') { this.updateCliSessionRefs(event, modelRef, effortRef); }
		if (event.type === 'user.message' && event.data?.content) {
			turns.push(this.buildCliUserTurn(event, turnNumber + 1, modelRef.value, isJetBrainsFile, jetBrainsModelHint, turnNumber + 1, effortRef.value));
			turnAdded = true;
		}
		if (event.type === 'assistant.message' && event.data?.content) {
			this.updateCliAssistantTurn(event, turns, modelRef.value, subAgentOutputTokenMap);
		}
		if (this.isCliToolEvent(event) && turns.length > 0) { this.addCliToolCall(event, turns[turns.length - 1], isJetBrainsFile); }
		if (event.type === 'mcp.tool.call' || event.data?.mcpServer) { this.handleCliMcpEvent(event, turns); }
		return { turnAdded, subAgentStarted };
	}

	private handleCliMcpEvent(event: any, turns: ChatTurn[]): void {
		if (turns.length === 0) { return; }
		turns[turns.length - 1].mcpTools.push({ server: event.data?.mcpServer || 'unknown', tool: event.data?.toolName || event.toolName || 'unknown' });
	}

	private updateCliSessionRefs(event: any, modelRef: { value: string; fusionAuto: boolean }, effortRef: { value: string | undefined }): void {
		if (typeof event.data?.newModel === 'string') { modelRef.value = resolveCopilotRouterModel(event.data.newModel, modelRef.fusionAuto); }
		if (typeof event.data?.reasoningEffort === 'string') { effortRef.value = event.data.reasoningEffort; }
	}

	private isCliToolEvent(event: any): boolean {
		return (event.type === 'tool.call' || event.type === 'tool.result' || event.type === 'tool.execution_start') && !event.data?.parentToolCallId;
	}

	private buildCliUserTurn(event: any, turnNumber: number, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, localTurnNumber: number, cliSessionEffort: string | undefined): ChatTurn {
		const contextRefs = this.createEmptyContextRefs();
		const userMessage = event.data.content;
		this.analyzeContextReferences(userMessage, contextRefs);
		const turnModel = this.resolveCliTurnModel(event, cliSessionModel, isJetBrainsFile, jetBrainsModelHint, localTurnNumber);
		const turnEffort = typeof event.data?.reasoningEffort === 'string' ? event.data.reasoningEffort : cliSessionEffort;
		return {
			turnNumber, timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : null,
			mode: isJetBrainsFile ? 'ask' : 'cli', userMessage, assistantResponse: '', model: turnModel,
			toolCalls: [], contextReferences: contextRefs, mcpTools: [],
			inputTokensEstimate: this.estimateTokensFromText(userMessage, turnModel),
			outputTokensEstimate: 0, thinkingTokensEstimate: 0, thinkingEffort: turnEffort
		};
	}

	private resolveCliTurnModel(event: any, cliSessionModel: string, isJetBrainsFile: boolean, jetBrainsModelHint: string | null, turnNumber: number): string {
		if (!isJetBrainsFile) { return event.model || event.data?.model || cliSessionModel; }
		if (turnNumber !== 1) { return '?'; }
		return jetBrainsModelHint && jetBrainsModelHint !== 'unknown' ? `${jetBrainsModelHint}?` : '?';
	}

	private updateCliAssistantTurn(event: any, turns: ChatTurn[], cliSessionModel: string, subAgentOutputTokenMap: Map<string, number>): void {
		if (event.data.parentToolCallId) {
			const prev = subAgentOutputTokenMap.get(event.data.parentToolCallId) ?? 0;
			subAgentOutputTokenMap.set(event.data.parentToolCallId, prev + this.estimateTokensFromText(event.data.content, cliSessionModel));
		} else if (turns.length > 0) {
			const lastTurn = turns[turns.length - 1];
			if (typeof event.data.model === 'string') { lastTurn.model = event.data.model; }
			lastTurn.assistantResponse += event.data.content;
			lastTurn.outputTokensEstimate = this.estimateTokensFromText(lastTurn.assistantResponse, lastTurn.model || cliSessionModel);
		}
	}

	private addCliToolCall(event: any, lastTurn: ChatTurn, isJetBrainsFile: boolean): void {
		const CLI_SUB_AGENT_TOOLS = new Set(['task', 'read_agent', 'write_agent', 'list_agents']);
		const toolName = event.data?.toolName || event.toolName || 'unknown';
		const isSubAgent = CLI_SUB_AGENT_TOOLS.has(toolName);
		if (isJetBrainsFile && event.type === 'tool.execution_start') { lastTurn.mode = 'agent'; }
		if (this.isMcpTool(toolName)) {
			lastTurn.mcpTools.push({ server: this.extractMcpServerName(toolName), tool: toolName });
		} else if (isSubAgent) {
			this.addSubAgentToolCall(event, lastTurn, toolName);
		} else {
			this.addRegularToolCall(event, lastTurn, toolName);
		}
	}

	private addSubAgentToolCall(event: any, lastTurn: ChatTurn, toolName: string): void {
		const entry: any = { toolName, arguments: event.data?.arguments ? JSON.stringify(event.data.arguments) : undefined, result: undefined, isSubAgent: true };
		if (event.data?.toolCallId) { entry._callId = event.data.toolCallId; }
		lastTurn.toolCalls.push(entry);
	}

	private addRegularToolCall(event: any, lastTurn: ChatTurn, toolName: string): void {
		const callId = event.data?.toolCallId;
		if (callId && lastTurn.toolCalls.some((tc: any) => tc._callId === callId)) { return; }
		const tc: any = {
			toolName,
			arguments: event.type !== 'tool.result' ? JSON.stringify(event.data?.arguments || {}) : undefined,
			result: event.type === 'tool.result' ? event.data?.output : undefined
		};
		if (callId) { tc._callId = callId; }
		lastTurn.toolCalls.push(tc);
	}

	private attachSubAgentTokens(turns: ChatTurn[], subAgentOutputTokenMap: Map<string, number>, cliSessionModel: string): void {
		if (subAgentOutputTokenMap.size === 0) { return; }
		for (const turn of turns) {
			for (const tc of turn.toolCalls as any[]) {
				if (!tc.isSubAgent || !tc._callId) { continue; }
				const outputTokens = subAgentOutputTokenMap.get(tc._callId) ?? 0;
				const inputTokens = this.computeSubAgentInputTokens(tc, cliSessionModel);
				if (outputTokens > 0 || inputTokens > 0) { tc.subAgentTokens = { input: inputTokens, output: outputTokens }; }
			}
		}
	}

	private computeSubAgentInputTokens(tc: any, model: string): number {
		if (!tc.arguments) { return 0; }
		try {
			const args = JSON.parse(tc.arguments);
			const prompt = typeof args?.prompt === 'string' ? args.prompt : tc.arguments;
			return this.estimateTokensFromText(prompt, model);
		} catch { return this.estimateTokensFromText(tc.arguments, model); }
	}

	private buildJsonSessionTurns(sessionContent: any): ChatTurn[] {
		if (!sessionContent.requests || !Array.isArray(sessionContent.requests)) { return []; }
		let sessionMode: 'ask' | 'agent' | 'plan' | 'customAgent' = 'ask';
		if (sessionContent.mode) { sessionMode = this.getModeType(sessionContent.mode); }
		return sessionContent.requests.map((request: any, idx: number) => this.buildJsonRequestTurn(request, idx + 1, sessionMode));
	}

	private buildJsonRequestTurn(request: any, turnNumber: number, sessionMode: 'ask' | 'agent' | 'plan' | 'customAgent'): ChatTurn {
		let requestMode = sessionMode;
		if (request.agent?.id) {
			const agentId = request.agent.id.toLowerCase();
			if (agentId.includes('agent')) { requestMode = 'agent'; }
		}
		let userMessage = '';
		if (request.message?.text) { userMessage = request.message.text; }
		else if (request.message?.parts) { userMessage = request.message.parts.filter((p: any) => p.text).map((p: any) => p.text).join('\n'); }
		const contextRefs = this.createEmptyContextRefs();
		this.analyzeRequestContext(request, contextRefs);
		const model = this.getModelFromRequest(request);
		let assistantResponse = ''; let thinkingText = '';
		const toolCalls: { toolName: string; arguments?: string; result?: string }[] = [];
		const mcpTools: { server: string; tool: string }[] = [];
		if (request.response && Array.isArray(request.response)) {
			const extracted = this.extractResponseData(request.response);
			assistantResponse = extracted.responseText; thinkingText = extracted.thinkingText;
			toolCalls.push(...extracted.toolCalls); mcpTools.push(...extracted.mcpTools);
		}
		return {
			turnNumber, timestamp: request.timestamp || request.ts || request.result?.timestamp || null,
			mode: requestMode, userMessage, assistantResponse, model, toolCalls, contextReferences: contextRefs, mcpTools,
			autoRouted: isCopilotAutoRequest(request),
			actualUsage: this.extractActualUsageFromRequest(request, new Map(), turnNumber - 1),
			inputTokensEstimate: this.estimateTokensFromText(userMessage, model),
			outputTokensEstimate: this.estimateTokensFromText(assistantResponse, model),
			thinkingTokensEstimate: this.estimateTokensFromText(thinkingText, model)
		};
	}

	private createEmptyContextRefs(): ContextReferenceUsage {
		return _createEmptyContextRefs();
	}

	/**
	 * Extract response data from a response array.
	 */
	private extractResponseData(response: any[]): {
		responseText: string;
		thinkingText: string;
		toolCalls: { toolName: string; arguments?: string; result?: string; isSubAgent?: boolean; subAgentModel?: string }[];
		mcpTools: { server: string; tool: string }[];
	} {
		const acc = { responseText: '', thinkingText: '', toolCalls: [] as any[], mcpTools: [] as any[] };
		for (const item of response) {
			if (!item || typeof item !== 'object') { continue; }
			this.processResponseItem(item, acc);
		}
		return acc;
	}

	private processResponseItem(item: any, acc: { responseText: string; thinkingText: string; toolCalls: any[]; mcpTools: any[] }): void {
		const { text, isThinking } = _extractResponseItemText(item);
		if (text) { if (isThinking) { acc.thinkingText += text; } else { acc.responseText += text; } }
		if (item.kind === 'toolInvocationSerialized' || item.kind === 'prepareToolInvocation') {
			this.handleToolInvocationItem(item, acc.toolCalls, acc.mcpTools);
		}
		if (item.kind === 'mcpServersStarting' && item.didStartServerIds) {
			for (const serverId of item.didStartServerIds) { acc.mcpTools.push({ server: serverId, tool: 'start' }); }
		}
	}

	private handleToolInvocationItem(item: any, toolCalls: { toolName: string; arguments?: string; result?: string; isSubAgent?: boolean; subAgentModel?: string }[], mcpTools: { server: string; tool: string }[]): void {
		const subAgentData = _extractSubAgentData(item);
		if (subAgentData) {
			toolCalls.push({
				toolName: (item.toolSpecificData?.agentName as string | undefined) || 'Sub-Agent',
				arguments: subAgentData.prompt || undefined, result: undefined,
				isSubAgent: true, subAgentModel: subAgentData.modelName || undefined,
			});
			return;
		}
		const toolName = this.resolveToolInvocationName(item);
		if (this.isMcpTool(toolName)) {
			mcpTools.push({ server: this.extractMcpServerName(toolName), tool: toolName });
		} else {
			toolCalls.push({ toolName, arguments: item.input ? JSON.stringify(item.input) : undefined, result: this.formatToolResult(item.result) });
		}
	}

	private resolveToolInvocationName(item: any): string {
		return item.toolId || item.toolName || item.invocationMessage?.toolName || item.toolSpecificData?.kind || 'unknown';
	}

	private formatToolResult(result: any): string | undefined {
		if (!result) { return undefined; }
		return typeof result === 'string' ? result : JSON.stringify(result);
	}

	public calculateEstimatedCost(modelUsage: ModelUsage, pricingSource: 'provider' | 'copilot' = 'provider'): number {
		return _calculateEstimatedCost(modelUsage, this.modelPricing, pricingSource);
	}














	private estimateTokensFromJsonlSession(fileContent: string, exactUsage?: Awaited<ReturnType<typeof getCopilotCliExactUsage>>): { tokens: number; thinkingTokens: number; actualTokens: number; cacheReadTokens: number; copilotNanoAiu: number; truncationCount?: number; messagesRemovedByTruncation?: number; maxRequestInputTokens?: number; contextTier?: string } {
		return _estimateTokensFromJsonlSession(fileContent, exactUsage);
	}

	private extractPerRequestUsageFromRawLines(lines: string[]): Map<number, { promptTokens: number; outputTokens: number }> {
		return _extractPerRequestUsageFromRawLines(lines);
	}








	public getModelFromRequest(request: any): string {
		return _getModelFromRequest(request, this.modelPricing);
	}

	private isJsonlContent(content: string): boolean {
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
	private resolveStuckLoadingPanelsAsFailed(): void {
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
		return _calculateMaturityScores(this._lastCustomizationMatrix, (useCache) => this.calculateUsageAnalysisStats(useCache, preloaded, originGeneration), useCache, this.github._copilotPlanResolved?.isMCPEnabled);
	}

	/** The fluency score and per-day totals the badge payload is built from. */
	public async getBadgeSnapshot(): Promise<BadgeSnapshot> {
		if (!this.currentFullDailyStats && !this.currentDailyStats) { await this.updateTokenStats(true); }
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
    this.stopRefreshHeartbeat();
    if (this._followerResyncTimer) {
      clearTimeout(this._followerResyncTimer);
      this._followerResyncTimer = undefined;
    }
    if (this._deferredSessionRefreshTimer) {
      clearTimeout(this._deferredSessionRefreshTimer);
      this._deferredSessionRefreshTimer = undefined;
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
