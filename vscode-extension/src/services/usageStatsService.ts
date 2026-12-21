/**
 * Computes the Usage Analysis statistics: aggregates the per-session analyses per period, and adds recent
 * sessions, corrections, repeated tasks, tool curation and the workspace customization matrix.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import builtinCommandDescriptionsData from '../../../src/builtinCommandDescriptions.json';
import type { ClaudeCodeDataAccess } from '../../../src/claudecode';
import type { ClaudeDesktopDataAccess } from '../../../src/claudedesktop';
import { automationRunName } from '../../../src/copilotAutomationRuns';
import { buildCopilotProjectInsights, latestProjectChild, resolveLatestChildFiles, type AnalysedProjectSession } from '../../../src/copilotProjectInsights';
import { extractVibeUnifiedSessionId } from '../../../src/vibeProjects';
import { projectSessionUuid, resolveClaudeLatestChildFiles, type ClaudeCodeProjects, type ClaudeCodeProjectsAccess } from '../../../src/claudeCodeProjects';
import { canSliceSession, lifetimeActiveDays, sessionDataForSlice, sliceCountsInPeriod, sliceSessionToWindow, type DayKeyWindow, type SessionWindowSlice } from '../../../src/sessionWindowSlice';
import {
	analyzeMemoryFiles as _analyzeMemoryFiles,
	discoverAllMemoryFiles as _discoverAllMemoryFiles,
} from '../../../src/copilotMemoryFiles';
import {
	createEmptyCorrectionCounts as _createEmptyCorrectionCounts,
	mergeCorrectionCounts as _mergeCorrectionCounts,
	summarizeCorrectionMoments as _summarizeCorrectionMoments,
} from '../../../src/correctionDetection';
import {
	buildWorkspaceCustomization as _buildWorkspaceCustomization,
	copilotCustomizationTypes as _copilotCustomizationTypes,
} from '../../../src/customizationMatrix';
import { skillDescriptionsFromStats } from '../../../src/diagnosticsViewBuilder';
import type { HermesDataAccess } from '../../../src/hermes';
import type { MistralVibeDataAccess } from '../../../src/mistralvibe';
import {
	bucketMultiAgentParentsByDay,
	collectMultiAgentCandidates,
	countMultiAgentParents,
	createMultiAgentSources,
	type MultiAgentCandidate,
	type MultiAgentSource,
} from '../../../src/multiAgentSources';
import { buildRecentSessionBucket as bucketRecentSessionWindow, buildRecentSessionBuckets as bucketRecentSessions, collectSessionModelIds, type RecentSessionBucketItem } from '../../../src/recentSessions';
import { buildRepeatedTaskReport as _buildRepeatedTaskReport, repoDisplayName as _repoDisplayName } from '../../../src/repeatedTasks';
import { readClaudeScheduledTasks } from '../../../src/scheduledTaskSources';
import { sessionContributesToTotals, sessionCountsAsSession } from '../../../src/sessionCounting';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import { computeSessionDurationMs, computeSessionTotalTokens, computeUtcDateRanges } from '../../../src/statsHelpers';
import { createEmptyTaskClassificationResult } from '../../../src/taskClassification';
import { getTimeWindowStartDate, getTimeWindowStartDayKey } from '../../../src/timeWindows';
import {
	analyzeToolCuration as _analyzeToolCuration,
	buildMcpEntriesFromJson as _buildMcpEntriesFromJson,
	buildMcpEntriesFromSettings as _buildMcpEntriesFromSettings,
	discoverSkillEntries as _discoverSkillEntries,
	enumerateExtensionMcpServers as _enumerateExtensionMcpServers,
	enumerateRuntimeTools as _enumerateRuntimeTools,
	findSkillDescriptionInWorkspaces as _findSkillDescriptionInWorkspaces,
	mergeAvailableToolEntries as _mergeAvailableToolEntries,
} from '../../../src/toolCuration';
import type {
	AgenticTrendPoint,
	ChartTimeWindow,
	ClaudeDesktopCoverage,
	ContextReferenceUsage,
	CorrectionCounts,
	CorrectionRepoGroup,
	CorrectionReport,
	CorrectionSessionEntry,
	CopilotProjectInsight,
	CopilotProjectMembership,
	CopilotProjectRecord,
	CustomizationFileEntry,
	MemoryFilesAnalysis,
	MissedPotentialWorkspace,
	ModelPricing,
	ModelUsage,
	RepeatedTaskReport,
	ScheduledTaskSummary,
	SessionFileCache,
	SessionRelationRef,
	SessionUsageAnalysis,
	TodaySessionSummary,
	ToolCurationAnalysis,
	UsageAnalysisPeriod,
	UsageAnalysisStats,
	WorkspaceCustomizationMatrix,
} from '../../../src/types';
import {
	analyzeContextReferences as _analyzeContextReferences,
	analyzeRequestContext as _analyzeRequestContext,
	mergeSessionSpend as _mergeSessionSpend,
	mergeUsageAnalysis as _mergeUsageAnalysis,
} from '../../../src/usageAnalysis';
import { createEmptyUsageAnalysisPeriod as _createEmptyUsagePeriod } from '../../../src/usageAnalysisMerge';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import {
	groupFolders as _groupFolders,
	groupWorkspaces as _groupWorkspaces,
	mergeGroupCustomizationFiles as _mergeGroupCustomizationFiles,
	stripWindowsLongPathPrefix as _stripWindowsLongPathPrefix,
	workspaceEntriesWithRemotes as _workspaceEntriesWithRemotes,
	type WorkspaceGroup,
} from '../../../src/workspaceGrouping';
import { prefetchWorkspaceGroupingProbes as _prefetchWorkspaceGroupingProbes } from '../../../src/workspaceGroupingProbes';
import {
	extractMcpServerName as _extractMcpServerName,
	extractWorkspaceIdFromSessionPath as _extractWorkspaceIdFromSessionPath,
	isMcpTool as _isMcpTool,
	resolveSessionWorkspaceName as _resolveSessionWorkspaceName,
	resolveWorkspaceFolderWithFallback as _resolveWorkspaceFolderWithFallback,
} from '../../../src/workspaceHelpers';
import type { AnalysisPriority, AnalysisWorkerPool } from '../analysis/analysisWorkerPool';
import { ExclusiveRunner } from '../analysis/exclusiveRunner';
import { createCopilotCliMultiAgentSource } from '../analysis/sessionHierarchy';
import { scanCustomizationFilesForWorkspace as _scanCustomizationFilesForWorkspace } from '../analysis/workspaceCustomizationScan';
import {
	applyDbContextToIndexedSessions,
	applyDbContextToSession,
	ensureContextPressure,
	hasContextSignal,
	indexSessionsByCliUuid,
	mergeDbContextPressure,
	mergeSessionContextPressure,
	sessionCompactionEvents,
} from '../contextPressure';
import type { CopilotAppDataAccess, SessionContextWindow } from '../copilotAppData';
import { CustomizationScanCache } from '../customizationScanCache';
import type { DiagnosticsPanel } from '../panels/diagnosticsPanel';
import type { PanelSlots } from '../panels/panelSlots';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import {
	type ComputedStatsKey,
	isComputedStatsCurrent,
	isMemoryFilesScanFresh,
	MEMORY_FILES_SCAN_TTL_MS,
	type SessionFilePreload,
} from '../refreshPolicy';
import { timedStep, timedStepSync } from '../stepTimer';
import { yieldToEventLoop } from '../utils/promises';
import { accumulateToolCallsByEditor, toolCallsByEditorToRecord } from '../../../src/toolCallsByEditor';
import { collectConfigFilePaths } from '../webviewMessageGuards';

/** What {@link UsageStatsService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface UsageStatsServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly claudeCode: ClaudeCodeDataAccess;
	readonly claudeDesktop: ClaudeDesktopDataAccess;
	readonly mistralVibe: MistralVibeDataAccess;
	readonly hermes: HermesDataAccess;
	readonly copilotAppData: CopilotAppDataAccess;
	/** Claude Code projects (Claude desktop sessions that started side sessions); absent in tests. */
	readonly claudeCodeProjects?: Pick<ClaudeCodeProjectsAccess, 'get'>;
	readonly sessionDiscovery: SessionDiscovery;
	/** Bumped whenever the computed stat caches are invalidated; see recordEfficiencyPayload(). */
	readonly _cacheGeneration: number;
	/** Per-cache generation stamps: for each computed-stat cache, the `_cacheGeneration` that was in effect when the computation now holding it *began*. */
	readonly _statsGeneration: Partial<Record<ComputedStatsKey, number>>;
	readonly currentUsageAnalysisStats: UsageAnalysisStats | undefined;
	lastUsageAnalysisStats: UsageAnalysisStats | undefined;
	/** Config/skill files the Usage view links to; the only files openFile may open (WV-02). */
	discoveredConfigFiles: ReadonlySet<string>;
	_cacheHits: number;
	_cacheMisses: number;
	readonly modelPricing: { [key: string]: ModelPricing };
	readonly toolNameMap: { [key: string]: string };
	/** The Usage Analysis view. */
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'postUsageLoadingProgress'>;
	/** The Diagnostics view. */
	readonly diagnosticsPanel: Pick<DiagnosticsPanel, 'extractCopilotCliUuid'>;
	getEditorTypeFromPath(filePath: string): string;
	/** Stat a session file, handling virtual paths for both OpenCode and Crush. */
	statSessionFile(sessionFile: string): Promise<import('fs').Stats>;
	/** Run async tasks over session files with bounded concurrency (default: 10). */
	runWithConcurrency<R>(files: string[], fn: (file: string, index: number) => Promise<R>, limit?: number): Promise<(R | undefined)[]>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	/** Runs `viaWorker` on a worker thread, or `inProcess` when none is usable (rules in analysis/runOffHostThread.ts). */
	runOffHostThread<T>(viaWorker: (pool: AnalysisWorkerPool) => Promise<T>, inProcess: () => Promise<T>): Promise<T>;
	getSessionFileDataCached(sessionFilePath: string, mtime: number, fileSize: number, priority?: AnalysisPriority): Promise<SessionFileCache>;
	/** Detect which editor the session file belongs to based on its path. */
	detectEditorSource(filePath: string): string;
	calculateEstimatedCost(modelUsage: ModelUsage, pricingSource?: 'provider' | 'copilot'): number;
}

export class UsageStatsService {
	/** Cached Claude Desktop local-transcript coverage (see computeClaudeDesktopCoverage). */
	private _claudeDesktopCoverage?: { value: ClaudeDesktopCoverage; computedAt: number };
	/** Cached result of the last memory-files filesystem scan, reused across recomputes within {@link MEMORY_FILES_SCAN_TTL_MS}. */
	private _memoryFilesAnalysisCache: MemoryFilesAnalysis | null | undefined;
	/**
	 * Wall-clock time (ms) of the last memory-files scan, used to throttle repeated
	 * `readdirSync`/`statSync` walks. Reset to `undefined` by `refreshAnalysisPanel()` and
	 * `clearCache()` so an explicit refresh always re-scans rather than serving a
	 * within-TTL result the user is specifically asking to update.
	 */
	_memoryFilesAnalysisScannedAt: number | undefined;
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
	/** Scheduled tasks from the last Usage Analysis refresh, for the AI Readiness findings. */
	_lastScheduledTasks?: ScheduledTaskSummary[];
	/**
	 * Copilot app Projects from data.db, loaded at the start of each refresh. A session listed in
	 * `_projectMemberships` (a project coordinator or one of its children) is counted per period
	 * from its daily rollups instead of whole (src/sessionWindowSlice.ts); no other session is.
	 */
	private _projectMemberships = new Map<string, CopilotProjectMembership>();
	private _projectRecords: CopilotProjectRecord[] = [];
	/**
	 * Claude Code projects (a Claude desktop session that started side sessions, from the app's
	 * session metadata): their memberships are in `_projectMemberships` too, their records only
	 * serve the Latest-child link (the "Copilot projects" insight stays Copilot-only).
	 */
	private _claudeProjectRecords: CopilotProjectRecord[] = [];
	/** The "Copilot projects" insight rows of the last refresh. */
	private _copilotProjects: CopilotProjectInsight[] = [];

	constructor(private readonly host: UsageStatsServiceHost) {}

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
		const cached = this.host.currentUsageAnalysisStats;
		const sameSessions = preloaded !== undefined && this._lastAnalyzedSessions?.deref() === preloaded;
		if (!cached || !(useCache || sameSessions)) { return undefined; }
		this.host.log('🔍 [Usage Analysis] Using cached stats');
		return cached;
	}

	private async calculateUsageAnalysisStatsExclusive(useCache = true, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<UsageAnalysisStats> {
		const cachedUsage = this.reusableUsageStats(useCache, preloaded);
		if (cachedUsage) { return cachedUsage; }
		const startedAtGeneration = originGeneration ?? this.host._cacheGeneration;
		const now = new Date();
		const { todayUtcKey, last30DaysUtcStartKey, monthUtcStartKey, lastMonthUtcStartKey, lastMonthUtcEndKey, last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(now);
		const cutoffMs = Math.min(last30DaysStartMs, lastMonthStartMs);
		this.host.log('🔍 [Usage Analysis] Starting calculation...');
		this.host._cacheHits = 0;
		this.host._cacheMisses = 0;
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
			const lg = (m: string) => this.host.log(m);
			await timedStep(lg, 'copilot projects (data.db)', () => this.loadCopilotProjects(usageResults, now));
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
			this.host.error('Error calculating usage analysis stats:', error);
		}
		this.host.log(`🔍 [Usage Analysis] Cache stats: ${this.host._cacheHits} hits, ${this.host._cacheMisses} misses`);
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
			repeatedTasks, ...(this._copilotProjects.length > 0 ? { copilotProjects: this._copilotProjects } : {}),
			curationAnalysis: this.computeCurationAnalysis(last30DaysStats, startedAtGeneration),
			agenticDailyTrend,
			autoCompactionsLast7Days,
			memoryFilesAnalysis: timedStepSync(this.host.log.bind(this.host), 'memory files analysis', () => this.computeMemoryFilesAnalysis(startedAtGeneration)),
			claudeDesktopCoverage: await timedStep(this.host.log.bind(this.host), 'Claude Desktop coverage', () => this.computeClaudeDesktopCoverage()),
			toolCallsByEditor: this._buildToolCallsByEditor(),
		};
		this.host.lastUsageAnalysisStats = stats;
		this.host.discoveredConfigFiles = collectConfigFilePaths(stats.curationAnalysis);
		this._lastAnalyzedSessions = preloaded && new WeakRef(preloaded);
		this.host._statsGeneration.usage = startedAtGeneration;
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
			const value = await this.host.claudeDesktop.getDesktopLocalCoverage(this.host.claudeCode.getClaudeCodeProjectsDir());
			if (value.knownSessions === 0) { return undefined; }
			this._claudeDesktopCoverage = { value, computedAt: Date.now() };
			return value;
		} catch (error) {
			this.host.error('Error computing Claude Desktop local coverage:', error);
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
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:start', {
				workspaces: workspaceFolderPaths.length,
			}, originGeneration);

			// Collect available tools: VS Code runtime tools + mcp.json + extension-contributed + settings + skills.
			const runtimeEntries = _enumerateRuntimeTools(vscode.lm.tools);
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:runtimeTools', {
				count: runtimeEntries.length,
			}, originGeneration);
			const mcpEntries = _buildMcpEntriesFromJson(workspaceFolderPaths);
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:mcpJson', {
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
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:mcpSources', {
				extensionEntries: extensionMcpEntries.length,
				settingsEntries: settingsMcpEntries.length,
			}, originGeneration);
			const configuredSkillDirsRaw = vscode.workspace.getConfiguration('chat').get<unknown>('agentSkillsLocations', []);
			const configuredSkillDirs = Array.isArray(configuredSkillDirsRaw)
				? configuredSkillDirsRaw.filter((dir): dir is string => typeof dir === 'string')
				: [];
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:skillsScanStart', {
				configuredLocations: configuredSkillDirs.length,
			}, originGeneration);
			const skillEntries = _discoverSkillEntries(workspaceFolderPaths, { additionalSkillDirs: configuredSkillDirs });
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:skillsScanDone', {
				skills: skillEntries.length,
			}, originGeneration);

			// Merged by the shared rule every host uses (one entry per MCP server, runtime first).
			const availableTools = _mergeAvailableToolEntries({
				runtime: runtimeEntries, mcpJson: mcpEntries, extensionMcp: extensionMcpEntries,
				settingsMcp: settingsMcpEntries, skills: skillEntries,
			});
			if (availableTools.length === 0) {
				this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:done', { availableTools: 0 }, originGeneration);
				return null;
			}
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:analyzing', {
				availableTools: availableTools.length,
				skills: skillEntries.length,
			}, originGeneration);

			const result = _analyzeToolCuration(availableTools, last30Days, windowDays, this.host.toolNameMap);
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:done', {
				availableTools: availableTools.length,
				unusedTools: result.unusedTools.length,
			}, originGeneration);
			return result;
		} catch (err) {
			this.host.usageAnalysisPanel.postUsageLoadingProgress('curation:error', {
				error: String(err),
			}, originGeneration);
			this.host.log(`⚠️ Tool curation analysis failed: ${String(err)}`);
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
		const generationCurrent = isComputedStatsCurrent(this.host._statsGeneration.memoryFiles, this.host._cacheGeneration);
		if (generationCurrent && isMemoryFilesScanFresh(this._memoryFilesAnalysisScannedAt, now, MEMORY_FILES_SCAN_TTL_MS)) {
			return this._memoryFilesAnalysisCache ?? null;
		}
		let result: MemoryFilesAnalysis | null;
		try {
			const files = _discoverAllMemoryFiles();
			result = files.length === 0 ? null : _analyzeMemoryFiles(files);
		} catch (err) {
			this.host.log(`⚠️ Memory files analysis failed: ${String(err)}`);
			result = null;
		}
		// Only let a calculation whose origin generation is still current update the shared
		// scan cache — a stale (pre-clear) calculation must not let its result be reused by a
		// post-clear read, even though the scan it just ran reflects the current filesystem.
		if (originGeneration === this.host._cacheGeneration) {
			this._memoryFilesAnalysisCache = result;
			this._memoryFilesAnalysisScannedAt = now;
			this.host._statsGeneration.memoryFiles = originGeneration;
		}
		return result;
	}

	private createEmptyUsagePeriod(): UsageAnalysisPeriod { return _createEmptyUsagePeriod(); }

	/** The multi-agent sources this host knows: the host-only Copilot data.db source plus the shared src/ sources (Hermes state.db, Vibe meta.json). */
	private _multiAgentSources(): MultiAgentSource[] {
		return [
			createCopilotCliMultiAgentSource(this.host.copilotAppData, f => this.host.diagnosticsPanel.extractCopilotCliUuid(f)),
			...createMultiAgentSources({ hermes: this.host.hermes, mistralVibe: this.host.mistralVibe }),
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
	): Map<string, { activityKey: string; hadTier: boolean; hasContextSignal: boolean; compacted: boolean; result: { sessionFile: string; sessionData: SessionFileCache } }> {
		const entries = new Map<string, { activityKey: string; hadTier: boolean; hasContextSignal: boolean; compacted: boolean; result: { sessionFile: string; sessionData: SessionFileCache } }>();
		for (const r of usageResults) {
			if (!r || r.sessionData.interactions === 0) { continue; }
			const uuid = this.host.diagnosticsPanel.extractCopilotCliUuid(r.sessionFile);
			if (!uuid) { continue; }
			entries.set(uuid, {
				activityKey: this.computeLastActivityKey(r.sessionData, r.mtime),
				hadTier: !!r.sessionData.contextTier,
				hasContextSignal: this._hasContextSignal(r.sessionData),
				compacted: this._sessionCompactionEvents(r.sessionData) > 0,
				result: r,
			});
		}
		return entries;
	}

	/**
	 * The periods a session's data.db context row is folded into, each with the flags for what that
	 * period counted of it: the whole session normally, a Project session's slice for its own days.
	 */
	private _contextPeriodsFor(
		entry: { activityKey: string; hadTier: boolean; hasContextSignal: boolean; compacted: boolean; result: { sessionFile: string; sessionData: SessionFileCache } },
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
	): { period: UsageAnalysisPeriod; hadTier: boolean; hasContextSignal: boolean; compacted: boolean }[] {
		if (!this.projectMembershipFor(entry.result.sessionFile) || !canSliceSession(entry.result.sessionData)) {
			return this._periodsForActivityKey(entry.activityKey, periods).map(period => ({ period, hadTier: entry.hadTier, hasContextSignal: entry.hasContextSignal, compacted: entry.compacted }));
		}
		const windows: { period: UsageAnalysisPeriod; window: DayKeyWindow }[] = [
			{ period: periods.last30DaysStats, window: { startKey: periods.last30DaysUtcStartKey } },
			{ period: periods.monthStats, window: { startKey: periods.monthUtcStartKey } },
			{ period: periods.lastMonthStats, window: { startKey: periods.lastMonthUtcStartKey, endKey: periods.lastMonthUtcEndKey } },
			{ period: periods.todayStats, window: { startKey: periods.todayUtcKey, endKey: periods.todayUtcKey } },
		];
		// data.db holds the session's *current* context fill: only periods that include its latest
		// activity may show it, not older slices of the same project session.
		const containsLatest = (w: DayKeyWindow) => entry.activityKey >= w.startKey && (w.endKey === undefined || entry.activityKey <= w.endKey);
		return windows.filter(({ window }) => containsLatest(window)).flatMap(({ period, window }) => {
			const data = this.projectWindowData(entry.result, window);
			return data ? [{ period, hadTier: !!data.contextTier, hasContextSignal: this._hasContextSignal(data), compacted: this._sessionCompactionEvents(data) > 0 }] : [];
		});
	}

	/** Index session summaries by Copilot CLI uuid, using this class's path parser. */
	private _indexSessionsByCliUuid(sessionLists: TodaySessionSummary[][]): Map<string, TodaySessionSummary[]> {
		return indexSessionsByCliUuid(sessionLists, (filePath) => this.host.diagnosticsPanel.extractCopilotCliUuid(filePath));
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
			applyDbContextToIndexedSessions(byUuid, await this.host.copilotAppData.getSessionContextInfo([...byUuid.keys()]));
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
			const contextInfo = await this.host.copilotAppData.getSessionContextInfo([...entries.keys()]);
			for (const [uuid, info] of contextInfo) {
				const entry = entries.get(uuid);
				if (!entry) { continue; }
				for (const { period, hadTier, hasContextSignal, compacted } of this._contextPeriodsFor(entry, periods)) {
					this._mergeDbContextIntoPeriod(period, info, hadTier);
					this._mergeDbContextPressure(period, info, hasContextSignal, compacted);
				}
				for (const session of sessionsByUuid.get(uuid) ?? []) { applyDbContextToSession(session, info); }
			}
		} catch { /* optional enrichment — suppress */ }
	}

	buildDefaultSessionAnalysis(): SessionUsageAnalysis {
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
			this.host.log(`🔍 [Usage Analysis] Processing ${preloaded.length} preloaded session files`);
			const results = preloaded.map(p => ({ sessionFile: p.sessionFile, sessionData: p.sessionData, mtime: p.mtime }));
			return { results, totalFiles: preloaded.length };
		}
		const sessionFiles = await this.host.sessionDiscovery.getCopilotSessionFiles();
		this.host.log(`🔍 [Usage Analysis] Processing ${sessionFiles.length} session files`);
		const results = await this.host.runWithConcurrency(sessionFiles, async (sessionFile) => {
			const fileStats = await this.host.statSessionFile(sessionFile);
			const mtime = fileStats.mtime.getTime();
			const fileSize = fileStats.size;
			if (mtime < cutoffMs) { return null; }
			const sessionData = await this.host.getSessionFileDataCached(sessionFile, mtime, fileSize);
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
		if (!this.host.panels.analysis) { return; }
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
				// Index these sessions too (older than the main analysis may reach), so coordinator rows link their latest child.
				if (this._projectMemberships.size === 0) { await this.loadCopilotProjects(results); } else { await this.indexLookbackProjectSessions(results); }
				sessions = this.buildRecentSessionBucket(results, getTimeWindowStartDayKey(period, now));
				await this.applyDbContextToSessions(sessions);
			} else {
				const stats = this.host.currentUsageAnalysisStats ?? await this.calculateUsageAnalysisStats(true);
				sessions = stats.recentSessions?.[period] ?? [];
			}
		} catch (error) {
			this.host.error('Error loading recent sessions:', error);
		}
		this.host.panels.analysis.webview.postMessage({ command: 'recentSessionsLoaded', period, sessions });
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
		return bucketRecentSessionWindow(this.buildRecentSessionItems(results), startKey);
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
		const bySource = { copilotCli: 0, claude: 0, mistralVibe: 0 };
		for (const result of results) {
			if (!result || this.computeLastActivityKey(result.sessionData, result.mtime) < startKey) { continue; }
			const data = this.projectWindowData(result, { startKey });
			if (!data) { continue; }
			const compactions = Math.max(data.compactionCount ?? 0, data.truncationCount ?? 0);
			// Vibe unified-store sessions report their compactions through the same field.
			if (extractVibeUnifiedSessionId(result.sessionFile) !== null) { bySource.mistralVibe += compactions; } else { bySource.copilotCli += compactions; }
			bySource.claude += data.usageAnalysis?.toolCalls.byTool['__auto_compact__'] ?? 0;
		}
		const total = bySource.copilotCli + bySource.claude + bySource.mistralVibe;
		const { mistralVibe, ...rest } = bySource;
		return { total, bySource: mistralVibe > 0 ? bySource : rest };
	}

	private buildRecentSessionItems(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[]
	): RecentSessionBucketItem<TodaySessionSummary>[] {
		const items: RecentSessionBucketItem<TodaySessionSummary>[] = [];
		for (const r of results) {
			if (!r || r.sessionData.interactions === 0) { continue; }
			const analysis = r.sessionData.usageAnalysis || this.buildDefaultSessionAnalysis();
			const value = this.collectTodaySessionInfo(r.sessionData, r.sessionFile, analysis, r.sessionData.interactions, r.mtime);
			const project = this.projectMembershipFor(r.sessionFile);
			const valueForWindow = project && canSliceSession(r.sessionData)
				? (startKey: string) => {
					const row = this.collectProjectSliceRow(r, project, { startKey });
					return row ? { value: row, interactions: row.interactions } : null;
				}
				: undefined;
			items.push({ activityKey: this.computeLastActivityKey(r.sessionData, r.mtime), interactions: r.sessionData.interactions, value, ...(valueForWindow ? { valueForWindow } : {}) });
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
			const selectedEntries = entries.slice(0, UsageStatsService.CORRECTION_SCAN_SESSIONS_PER_REPO);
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
		return { sessionsPerRepo: UsageStatsService.CORRECTION_SCAN_SESSIONS_PER_REPO, repos, counts: totals, sessionsWithMoments };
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
			this.host.copilotAppData.getAutomationRuns(), this.host.copilotAppData.getAutomations(), readClaudeScheduledTasks(),
		]);
		const report = _buildRepeatedTaskReport(results
			.filter((r): r is NonNullable<typeof r> => !!r)
			.map(r => ({
				file: r.sessionFile,
				firstUserPrompt: r.sessionData.usageAnalysis?.firstUserPrompt,
				// Briefs this session started other sessions with, so those are not read as typed.
				spawnedPromptKeys: r.sessionData.usageAnalysis?.spawnedSessionPromptKeys,
				title: r.sessionData.title,
				lastInteraction: r.sessionData.lastInteraction,
				mtime: r.mtime,
				repository: r.sessionData.repository,
				editor: this.host.getEditorTypeFromPath(r.sessionFile),
				copilotAutomation: automationRunName(r.sessionFile, automationRuns),
				// So a failed scheduled run can show what its session cost.
				tokens: r.sessionData.tokens,
				costUsd: r.sessionData.copilotExactCostDollars ?? this.host.calculateEstimatedCost(r.sessionData.modelUsage || {}),
				// A session automation runs in one long-lived session: its days and compactions.
				activeDays: lifetimeActiveDays(r.sessionData),
				compactions: this._sessionCompactionEvents(r.sessionData),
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

	/**
	 * Load Copilot app Projects from data.db for this refresh (empty when the app is not installed),
	 * index the analysed project sessions, and build the "Copilot projects" insight rows. Runs before
	 * aggregation, which needs the memberships to slice project sessions per period.
	 */
	private async loadCopilotProjects(
		results?: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
		now: Date = new Date(),
	): Promise<void> {
		const [memberships, records, claude, vibe] = await Promise.all([
			this.host.copilotAppData.getProjectMemberships(),
			this.host.copilotAppData.getProjects(),
			this.getClaudeCodeProjects(),
			// Mistral Vibe desktop coordinator sessions are handled the same way (src/vibeProjects.ts).
			// With the analysed session files, so Vibe homes inside running WSL distros are included.
			this.host.mistralVibe.getProjectSources((results ?? []).flatMap(r => (r ? [r.sessionFile] : []))).catch(() => ({ memberships: new Map<string, CopilotProjectMembership>(), records: [] as CopilotProjectRecord[] })),
		]);
		// Copilot, Claude Code and Vibe session UUIDs never collide; a Copilot membership wins if they did.
		this._projectMemberships = new Map([...vibe.memberships, ...claude.memberships, ...memberships]);
		this._projectRecords = [...records, ...vibe.records];
		this._claudeProjects = claude;
		this._claudeProjectRecords = claude.records;
		if (!results) { return; }
		this._projectSessionsById = this.projectSessionsById(results);
		await this.resolveProjectLatestChildFiles();
		this._copilotProjects = this.buildCopilotProjectInsights(now);
	}

	/**
	 * Adds a look-back's sessions to the project session index (the main analysis's own entries win)
	 * and re-resolves the latest-child links, without rebuilding the project insights.
	 */
	private async indexLookbackProjectSessions(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
	): Promise<void> {
		this._projectSessionsById = new Map([...this.projectSessionsById(results), ...(this._projectSessionsById ?? new Map())]);
		await this.resolveProjectLatestChildFiles();
	}

	private async resolveProjectLatestChildFiles(): Promise<void> {
		const sessionsById = this._projectSessionsById ?? new Map<string, AnalysedProjectSession>();
		const [copilotChildFiles, claudeChildFiles] = await Promise.all([
			resolveLatestChildFiles(this._projectRecords, sessionsById),
			this._claudeProjects ? resolveClaudeLatestChildFiles(this._claudeProjects, sessionsById) : new Map<string, string>(),
		]);
		this._latestChildFiles = new Map([...claudeChildFiles, ...copilotChildFiles]);
	}

	/** Claude Code projects from the Claude desktop app's session metadata (empty without the app). */
	private async getClaudeCodeProjects(): Promise<ClaudeCodeProjects> {
		try {
			return await this.host.claudeCodeProjects?.get() ?? { memberships: new Map(), records: [], childFiles: new Map() };
		} catch {
			return { memberships: new Map(), records: [], childFiles: new Map() };
		}
	}

	/** The Copilot app or Claude Code project a session file belongs to, or undefined (every non-project session). */
	private projectMembershipFor(sessionFile: string): CopilotProjectMembership | undefined {
		if (this._projectMemberships.size === 0) { return undefined; }
		const uuid = projectSessionUuid(sessionFile) ?? extractVibeUnifiedSessionId(sessionFile);
		return uuid ? this._projectMemberships.get(uuid) : undefined;
	}

	/** Project badge fields for a Recent Sessions row: the membership, and a coordinator's latest child. */
	private projectRowFields(sessionFile: string): Pick<TodaySessionSummary, 'project' | 'latestChild'> {
		const project = this.projectMembershipFor(sessionFile);
		if (!project) { return {}; }
		const latestChild = project.role === 'coordinator' ? this.latestChildOf(project.projectSessionId) : undefined;
		return { project, ...(latestChild ? { latestChild } : {}) };
	}

	private _projectSessionsById?: Map<string, AnalysedProjectSession>;
	/** Latest children last used before the analysis window, so their Latest link still opens them. */
	private _latestChildFiles = new Map<string, string>();
	private _claudeProjects?: ClaudeCodeProjects;

	private latestChildOf(coordinatorId: string): SessionRelationRef | undefined {
		const record = this._projectRecords.find(p => p.sessionId === coordinatorId) ?? this._claudeProjectRecords.find(p => p.sessionId === coordinatorId);
		return record ? latestProjectChild(record, { sessionsById: this._projectSessionsById ?? new Map(), childFiles: this._latestChildFiles }) : undefined;
	}

	/**
	 * A Project session counted per period: each period gets only the turns, tokens, tools and cost
	 * from its own days (src/sessionWindowSlice.ts), so a coordinator used for weeks does not put its
	 * whole life under "Today". Mirrors the per-period merges of aggregateSessionFileIntoStats.
	 */
	private aggregateProjectSessionIntoStats(
		r: { sessionFile: string; sessionData: SessionFileCache; mtime: number },
		project: CopilotProjectMembership,
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
		wsMaps: { workspaceSessionCounts: Map<string, number>; workspaceInteractionCounts: Map<string, number>; unresolvedWorkspaceIds: Set<string>; unresolvedWorkspaceInteractionCounts: Map<string, number> },
		todaySessionsList: TodaySessionSummary[],
	): void {
		const { sessionFile } = r;
		const windows: { period: UsageAnalysisPeriod; window: DayKeyWindow; last30?: true; today?: true }[] = [
			{ period: periods.last30DaysStats, window: { startKey: periods.last30DaysUtcStartKey }, last30: true },
			{ period: periods.monthStats, window: { startKey: periods.monthUtcStartKey } },
			{ period: periods.lastMonthStats, window: { startKey: periods.lastMonthUtcStartKey, endKey: periods.lastMonthUtcEndKey } },
			{ period: periods.todayStats, window: { startKey: periods.todayUtcKey, endKey: periods.todayUtcKey }, today: true },
		];
		for (const { period, window, last30, today } of windows) {
			const slice = sliceSessionToWindow(r.sessionData, window);
			if (!slice) { continue; }
			const sliced = sessionDataForSlice(r.sessionData, slice);
			const tokens = (sliced.actualTokens ?? 0) > 0 ? sliced.actualTokens! : sliced.tokens;
			if (this.skipEmptyProjectSlice(period, sliced, tokens)) { continue; }
			const eligibility = sliceCountsInPeriod(sliced, r.sessionData, sessionFile);
			if (!eligibility.contributes) { continue; }
			const counts = Number(eligibility.counts);
			const analysis = sliced.usageAnalysis || this.buildDefaultSessionAnalysis();
			period.sessions += counts;
			this.mergeUsageAnalysis(period, analysis, sessionFile);
			this._mergeContextWindowStats(period, sliced);
			_mergeSessionSpend(period, sliced, analysis.modelEfficiency, { tokens, sessionWeight: counts }, this.host.modelPricing);
			// Session-level counters only when the slice is a session here: a token-only slice (calls that
			// ran past midnight) adds its usage and cost above but no session.
			if (eligibility.counts) { this._incrementDelegationSessions(period, sliced); }
			if (last30) { this._accumulateLast30ProjectSlice(sessionFile, sliced, analysis, eligibility.counts, wsMaps); }
			if (today) { todaySessionsList.push(this.sliceRow(r, project, slice, sliced)); }
		}
	}

	/**
	 * True for a project slice with no tokens, turns or exact charge. A compaction-only day
	 * (applyDailyCompactions) still counts toward that period's context pressure, without adding a
	 * session, turns or spend. A billing-only slice (an exact charge on a day without tokens or
	 * turns) is not empty: sliceCountsInPeriod keeps its spend.
	 */
	private skipEmptyProjectSlice(period: UsageAnalysisPeriod, sliced: SessionFileCache, tokens: number): boolean {
		if (tokens > 0 || sliced.interactions > 0 || (sliced.copilotExactCostDollars ?? 0) > 0) { return false; }
		if ((sliced.compactionCount ?? 0) > 0) { this._mergeContextPressure(period, sliced); }
		return true;
	}

	/**
	 * The session data a window counts: a Project session's slice of it (null when it had no
	 * activity there), every other session whole.
	 */
	private projectWindowData(r: { sessionFile: string; sessionData: SessionFileCache }, window: DayKeyWindow): SessionFileCache | null {
		if (!this.projectMembershipFor(r.sessionFile) || !canSliceSession(r.sessionData)) { return r.sessionData; }
		const slice = sliceSessionToWindow(r.sessionData, window);
		return slice ? sessionDataForSlice(r.sessionData, slice) : null;
	}

	/**
	 * The Recent Sessions row for a Project session's activity inside `window`, or null when it had
	 * none (a window with only compaction-only days included).
	 */
	private collectProjectSliceRow(
		r: { sessionFile: string; sessionData: SessionFileCache; mtime: number },
		project: CopilotProjectMembership,
		window: DayKeyWindow,
	): TodaySessionSummary | null {
		const slice = sliceSessionToWindow(r.sessionData, window);
		return slice && slice.activeDays > 0 ? this.sliceRow(r, project, slice, sessionDataForSlice(r.sessionData, slice)) : null;
	}

	/**
	 * A row showing a Project session's period slice. Its duration is left out: the session's wall
	 * time spans the whole project (weeks), which is not this period's duration; the row shows the
	 * active days instead, with the lifetime numbers in `periodSlice` for the tooltip.
	 */
	private sliceRow(
		r: { sessionFile: string; sessionData: SessionFileCache; mtime: number },
		project: CopilotProjectMembership,
		slice: SessionWindowSlice,
		sliced: SessionFileCache,
	): TodaySessionSummary {
		const analysis = sliced.usageAnalysis || this.buildDefaultSessionAnalysis();
		const row = this.collectTodaySessionInfo(sliced, r.sessionFile, analysis, sliced.interactions, r.mtime);
		// Only the models used in the period: the efficiency map keeps every model of the session's life.
		row.models = collectSessionModelIds(sliced.modelUsage, undefined);
		delete row.durationMs;
		delete row.activeDurationMs;
		const lifetime = r.sessionData;
		const { inputTok, outputTok } = this._resolveSessionModelTokens(lifetime, lifetime.modelUsage || {});
		row.project = project;
		row.periodSlice = {
			activeDays: slice.activeDays,
			lifetimeActiveDays: slice.lifetimeActiveDays,
			lifetimeInteractions: lifetime.interactions,
			lifetimeTotalTokens: computeSessionTotalTokens(inputTok, outputTok, lifetime.thinkingTokens || 0),
			lifetimeCost: lifetime.copilotExactCostDollars ?? this.host.calculateEstimatedCost(lifetime.modelUsage || {}),
			...(lifetime.firstInteraction ? { firstActivity: lifetime.firstInteraction } : {}),
			...(lifetime.lastInteraction ? { lastActivity: lifetime.lastInteraction } : {}),
		};
		return row;
	}

	/** One "Copilot projects" insight row per Project, from data.db plus the analysed session logs. */
	private buildCopilotProjectInsights(now: Date): CopilotProjectInsight[] {
		if (this._projectRecords.length === 0) { return []; }
		return buildCopilotProjectInsights(this._projectRecords, {
			sessionsById: this._projectSessionsById ?? new Map(),
			childFiles: this._latestChildFiles,
			sessionCost: data => data.copilotExactCostDollars ?? this.host.calculateEstimatedCost(data.modelUsage || {}),
			compactions: data => this._sessionCompactionEvents(data),
			now,
		});
	}

	/** Analysed Project sessions by UUID (only sessions that belong to a Project). */
	private projectSessionsById(
		results: ({ sessionFile: string; sessionData: SessionFileCache; mtime: number } | null | undefined)[],
	): Map<string, AnalysedProjectSession> {
		const byId = new Map<string, AnalysedProjectSession>();
		for (const r of results) {
			if (!r) { continue; }
			const uuid = projectSessionUuid(r.sessionFile) ?? extractVibeUnifiedSessionId(r.sessionFile);
			if (uuid && this._projectMemberships.has(uuid)) { byId.set(uuid, { file: r.sessionFile, sessionData: r.sessionData }); }
		}
		return byId;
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
			estimatedCost: sessionData.copilotExactCostDollars ?? this.host.calculateEstimatedCost(modelUsage),
			editor: this.host.detectEditorSource(sessionFile), models: collectSessionModelIds(modelUsage, analysis?.modelEfficiency),
			lastActivity: sessionData.lastInteraction || new Date(mtime).toISOString(),
			...(sessionData.truncationCount ? { truncationCount: sessionData.truncationCount } : {}),
			...(sessionData.compactionCount ? { compactionCount: sessionData.compactionCount } : {}),
			...(sessionData.maxRequestInputTokens ? { maxRequestInputTokens: sessionData.maxRequestInputTokens } : {}),
			...(sessionData.contextTier ? { contextTier: sessionData.contextTier } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(activeDurationMs !== undefined ? { activeDurationMs } : {}),
			...(workspace ? { workspace } : {}),
			...(sessionData.subAgentCalls ? { subAgentCalls: sessionData.subAgentCalls } : {}),
			...this.projectRowFields(sessionFile),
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
		const generation = this.host._cacheGeneration;
		await Promise.all(workspaces.map(async (norm) => {
			let files = this._customizationScans.get(norm, generation);
			try {
				files ??= await this.host.runOffHostThread(
					(pool) => pool.scanCustomizationFiles(norm),
					async () => { await yieldToEventLoop(); return _scanCustomizationFilesForWorkspace(norm); },
				);
			} catch { /* ignore scan errors per workspace */ }
			// A cache clear while this scan was away makes its answer stale; drop it. The workspace then stays
			// uncached until the next run clears and rebuilds the cache, which is fine: the run that asked for it
			// is itself being discarded as stale (see isRefreshSuperseded).
			if (files && generation === this.host._cacheGeneration && !this._customizationFilesCache.has(norm)) {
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
		const editorSource = this.host.detectEditorSource(sessionFile);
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
		if (sources.every(source => Object.keys(source).length === 0)) { return; }
		const editorSource = this.host.detectEditorSource(sessionFile);
		accumulateToolCallsByEditor(this._toolCallsByEditorAccum, analysis, editorSource);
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
		const descriptions = skillDescriptionsFromStats(this.host.currentUsageAnalysisStats);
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

	/** The last-30-days extras of a project slice: workspace session counts (only when it is a session there), skill and tool calls. */
	private _accumulateLast30ProjectSlice(
		sessionFile: string, sliced: SessionFileCache, analysis: SessionUsageAnalysis, countsAsSession: boolean,
		wsMaps: { workspaceSessionCounts: Map<string, number>; workspaceInteractionCounts: Map<string, number>; unresolvedWorkspaceIds: Set<string>; unresolvedWorkspaceInteractionCounts: Map<string, number> },
	): void {
		if (countsAsSession) {
			this.trackWorkspaceForSession(sessionFile, sliced.interactions,
				wsMaps.workspaceSessionCounts, wsMaps.workspaceInteractionCounts,
				wsMaps.unresolvedWorkspaceIds, wsMaps.unresolvedWorkspaceInteractionCounts,
				sliced.workspaceFolderPath, sliced.repository);
		}
		this._accumulateSkillCallsByEditor(sessionFile, analysis, sliced.workspaceFolderPath);
		this._accumulateToolCallsByEditor(sessionFile, analysis);
	}

	private aggregateSessionFileIntoStats(
		r: { sessionFile: string; sessionData: SessionFileCache; mtime: number },
		periods: { todayStats: UsageAnalysisPeriod; last30DaysStats: UsageAnalysisPeriod; monthStats: UsageAnalysisPeriod; lastMonthStats: UsageAnalysisPeriod; todayUtcKey: string; last30DaysUtcStartKey: string; monthUtcStartKey: string; lastMonthUtcStartKey: string; lastMonthUtcEndKey: string },
		wsMaps: { workspaceSessionCounts: Map<string, number>; workspaceInteractionCounts: Map<string, number>; unresolvedWorkspaceIds: Set<string>; unresolvedWorkspaceInteractionCounts: Map<string, number> },
		todaySessionsList: TodaySessionSummary[]
	): void {
		const project = this.projectMembershipFor(r.sessionFile);
		if (project && canSliceSession(r.sessionData)) {
			this.aggregateProjectSessionIntoStats(r, project, periods, wsMaps, todaySessionsList);
			return;
		}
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
			_mergeSessionSpend(periods.last30DaysStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.host.modelPricing);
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
			_mergeSessionSpend(periods.monthStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.host.modelPricing);
			this._incrementDelegationSessions(periods.monthStats, sessionData);
		}
		if (inLastMonth) {
			periods.lastMonthStats.sessions += counts;
			this.mergeUsageAnalysis(periods.lastMonthStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.lastMonthStats, sessionData);
			_mergeSessionSpend(periods.lastMonthStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.host.modelPricing);
			this._incrementDelegationSessions(periods.lastMonthStats, sessionData);
		}
		if (lastActivityUtcKey === periods.todayUtcKey) {
			periods.todayStats.sessions += counts;
			this.mergeUsageAnalysis(periods.todayStats, analysis, sessionFile);
			this._mergeContextWindowStats(periods.todayStats, sessionData);
			_mergeSessionSpend(periods.todayStats, sessionData, analysis.modelEfficiency, { tokens: sessionTokens, sessionWeight: counts }, this.host.modelPricing);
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
				this.host.warn(`Error processing session file for usage analysis: ${fileError}`);
			}
			processed++;
			if (processed % progressInterval === 0) {
				this.host.log(`🔍 [Usage Analysis] Progress: ${processed}/${totalFiles} files (${Math.round(processed / totalFiles * 100)}%)`);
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
				this.host.log(`🔍 [Usage Analysis] ${artefactNames.length} workspace name(s) look like ungrouped worktrees or clones: ${artefactNames.slice(0, 5).join(', ')}`);
			}
			this._lastMissedPotential = missedPotential;
		} catch (e) { /* ignore overall customization scanning errors */ }
	}

	/**
	 * Merge usage analysis data into period stats
	 */
	private mergeUsageAnalysis(period: UsageAnalysisPeriod, analysis: SessionUsageAnalysis, sessionFile?: string): void {
		return _mergeUsageAnalysis(period, analysis, sessionFile ? this.host.detectEditorSource(sessionFile) : undefined);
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
	isMcpTool(toolName: string): boolean {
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
	extractMcpServerName(toolName: string): string {
		return _extractMcpServerName(toolName, this.host.toolNameMap);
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
	analyzeRequestContext(request: any, refs: ContextReferenceUsage): void {
		return _analyzeRequestContext(request, refs);
	}

	/**
	 * Analyze text for context references like #file, #selection, @workspace
	 */
	analyzeContextReferences(text: string, refs: ContextReferenceUsage): void {
		return _analyzeContextReferences(text, refs);
	}
}
