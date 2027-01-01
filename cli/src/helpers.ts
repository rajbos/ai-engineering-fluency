/**
 * Shared helper functions for CLI commands.
 * Handles session file discovery, parsing, and stats aggregation.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import chalk from 'chalk';
import { SessionDiscovery } from '../../src/sessionDiscovery';
import { discoverWslSessionFiles, getWslDiagnosticRows, isWslScanAllowedByEnvironment } from '../../src/wslDiscovery';
import { findWorkspacePathForDiscoveredPath, type IEcosystemAdapter } from '../../src/ecosystemAdapter';
import { findRepositoryRemoteForFolder, getRepoNameFromWorkspacePath, resolveExactWorkspacePath } from '../../src/workspaceHelpers';
import { resolveFileUri } from '../../src/workspacePathResolver';
import { calculateEstimatedCost, hasKnownPrice, NANO_AIU_TO_DOLLARS } from '../../src/tokenEstimation';
import { computeUnpricedTokens } from '../../src/unpricedUsage';
import { computeBillingGroupCosts } from '../../src/chartDataBuilder';
import { readStoredCopilotQuotaUsedUsd, withUntrackedCopilotCost } from '../../src/copilotQuotaCost';
import { getDataDirPath } from '../../src/dataDir';
import { toLocalDayKey } from '../../src/utils/dayKeys';
import type { AgenticTrendPoint, CustomizationFileEntry, DailyRollupEntry, DailyTokenStats, DetailedStats, ScheduledTaskDefinition, SessionFileCache, SessionUsageAnalysis, UsageAnalysisStats, WorkspaceCustomizationMatrix, TodaySessionSummary, ChartTimeWindow } from '../../src/types';
import { analyzeSessionUsage, mergeUsageAnalysis } from '../../src/usageAnalysis';
import { accumulateToolCallsByEditor, toolCallsByEditorToRecord } from '../../src/toolCallsByEditor';
import { createEmptyUsageAnalysisPeriod } from '../../src/usageAnalysisMerge';
import { activeSessionDays, addSessionToDailyStats, sortedDailyStats, sessionLocFromUsageAnalysis, isEventOnlyRollup, type CopilotCostAccumulator } from '../../src/statsHelpers';
import { resolveSessionTaskAttribution, countSessionSubAgentCalls } from '../../src/taskClassification';
import { mergeTaskCategoryCost } from '../../src/taskCategoryCost';
import { syncActivity, syncSessionDetails } from '../../src/usageSyncRows';
import { repositoryOrRecorded } from '../../src/workItemCollector';
import { createSessionAttributesCache, resolveSessionAttributes, resolveSessionRepository, type SessionAttributesCache } from '../../src/sessionRepository';
import { addSessionEfficiencyToDailyStats } from '../../src/modelEfficiency';
import { EFFICIENCY_BEHAVIOR_WEEKS, toEfficiencySessionAnalysis, toEfficiencySessionInput } from '../../src/efficiencyViewBuilder';
import type { EfficiencySessionInput } from '../../src/efficiencyAnalysis';
import { calculateEnvironmentalImpact } from '../../src/environmentalImpact';
import { withErrorRecovery, withErrorRecoverySync } from '../../src/utils/errors';
import { buildRecentSessionBuckets, collectSessionModelIds, resolveSessionDisplayTitle, type RecentSessionBucketItem } from '../../src/recentSessions';
import { groupWorkspaces, groupFolders, stripWindowsLongPathPrefix, type WorkspaceGroup, type WorkspaceGroupingProbes, type WorkspaceUsageEntry } from '../../src/workspaceGrouping';
import { buildWorkspaceCustomization, type WorkspaceCustomization } from '../../src/customizationMatrix';
import { prefetchWorkspaceGroupingProbes } from '../../src/workspaceGroupingProbes';
import { getTimeWindowStartDate, getTimeWindowStartDayKey } from '../../src/timeWindows';
import { last30DaysStartKey as sharedLast30DaysStartKey, lastActiveDayKey, sessionContributesToTotals, sessionCountsAsSession } from '../../src/sessionCounting';
import { buildRepeatedTaskReport, scheduledRunOf, type RepeatedTaskSessionSource } from '../../src/repeatedTasks';
import { automationRunName, CopilotAutomationRunsAccess, getCopilotAppDataDbPath } from '../../src/copilotAutomationRuns';
import { readClaudeScheduledTasks } from '../../src/scheduledTaskSources';
import { addProjectSessionToStats, attachProjectLatestChildren, buildCliCopilotProjectInsights, dailyRollupsFromCliData, dailyRollupsFromCliDataWithSource, exactDailyBreakdown, linkProjectLatestChildren, loadProjectSourcesFor, projectLookbackRow, type CliProjectStats, type CopilotProjectSources } from './copilotProjectSessions';
import type { AnalysedProjectSession } from '../../src/copilotProjectInsights';
import { convertExtensionSessionEntry, getExtensionSessionCacheSnapshotPaths, isExtensionEntryCurrent, readExtensionSessionCacheSnapshot, type ExtensionSessionCacheSnapshot } from '../../src/extensionSessionCache';
import { loadCache, saveCache, disableCache, getCached, setCached, getCachedAnalysis, setCachedAnalysis, getCacheStats } from './cliCache';
import {
	getEcosystems,
	getDataAccessInstances,
	modelPricing,
	tokenEstimators,
	statSessionFile,
	getSessionBackingPath,
	getSessionLastActivity,
	sessionCacheStamp,
	processSessionFile as processSessionFileWith,
	refreshCopilotSessionEditorSource,
	type SessionDataCache,
} from './sessionProcessing';
import { bucketMultiAgentParentsByDay, collectMultiAgentCandidates, countMultiAgentParents, createMultiAgentSources, type AgenticDayBucket } from '../../src/multiAgentSources';
export { readDebugLogTokensForSession, getSessionBackingPath, getSessionLastActivity } from './sessionProcessing';

// Import JSON data files
import toolNamesData from '../../src/toolNames.json';

// Pure analysis helpers from analysis.ts
import {
	type SessionData,
	type PeriodStats,
	effectiveTokens,
	runWithConcurrency,
	createEmptyPeriodStats,
	aggregateIntoPeriod,
	buildChartPayload,
	fmt,
	formatTokens,
	getEditorSourceFromPath,
} from './analysis';
import { sanitizeForDisplay } from '../../src/utils/terminalSanitize';
export type { SessionData } from './analysis';
export { effectiveTokens, buildChartPayload, buildEfficiencyPayload, fmt, formatTokens } from './analysis';

const cliSessionCache: SessionDataCache = { get: getCached, set: setCached };
const toolNameMap = toolNamesData as { [key: string]: string };

/** Logging functions for the CLI context */
const log = (msg: string) => { /* quiet by default */ };
const warn = (msg: string) => { /* quiet by default */ };
const error = (msg: string, err?: unknown) => {
	const errMsg = err instanceof Error ? err.message : (err !== undefined ? String(err) : '');
	process.stderr.write(`${chalk.red(sanitizeForDisplay(msg))} ${sanitizeForDisplay(errMsg)}\n`);
};

/**
 * Safely reads and parses a JSON file.
 * Returns null if the file does not exist (silently) or on any other error (with a structured log message).
 */
async function readJsonFile<T>(filePath: string): Promise<T | null> {
	try {
		const raw = await fs.promises.readFile(filePath, 'utf-8');
		return JSON.parse(raw) as T;
	} catch (err: any) {
		if (err?.code !== 'ENOENT') {
			error(`[readJsonFile] Failed to read or parse JSON at ${filePath}:`, err);
		}
		return null;
	}
}

/** Create session discovery instance for CLI */
function createSessionDiscovery(): SessionDiscovery {
	return new SessionDiscovery({
		log, warn, error, ecosystems: getEcosystems(),
		// Windows only; running WSL distros only (never starts one). Off via --no-wsl or AI_ENGINEERING_FLUENCY_WSL=0.
		getExtraSessionFiles: async () => isWslScanAllowedByEnvironment() ? discoverWslSessionFiles({ log }) : [],
	});
}

/** Discover all session files on this machine */
export async function discoverSessionFiles(): Promise<string[]> {
	const discovery = createSessionDiscovery();
	return discovery.getCopilotSessionFiles();
}

/** Instruction files that satisfy the CLI's "has customization" check (case-insensitive). */
/** The customization type the CLI's instructions-file check reports (same id as the extension's). */
const CLI_INSTRUCTIONS_TYPE = { id: 'instructions', icon: '📋', label: 'Instructions' };

const INSTRUCTION_PATHS = ['.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md'];

/** Workspace folder a session belongs to, or undefined when it cannot be resolved. */
/**
 * Interactions of a session that counts towards workspace usage, or 0 when it does not: the
 * extension only counts sessions with at least one interaction in its last-30-days window, so
 * old or empty sessions must not add CLI workspaces, remotes or session counts either.
 */
async function recentSessionInteractions(activity: SessionActivityLookup, cutoff: Date): Promise<number> {
	try {
		const own = await activity.lastActivity();
		const isVirtual = getSessionBackingPath(activity.file) !== activity.file;
		const stats = await statSessionFile(activity.file);
		if (!sessionActiveSince(stats.mtime, own, cutoff, isVirtual)) { return 0; }
		const data = await processSessionFile(activity.file);
		if (!data) { return 0; }
		if (isVirtual) { return sessionActiveSince(data.lastModified, own, cutoff, true) ? data.interactions : 0; }
		// A regular file is placed by its last day of real activity, like the extension: the owning
		// adapter's recorded last interaction (e.g. Pi, whose daily split is otherwise synthesised
		// from the mtime), else its daily activity. A recently copied or touched old log does not count.
		const adapterLastInteraction = (await activity.meta())?.lastInteraction;
		return sessionLastActivityDay(activityDays(data), data.lastModified, adapterLastInteraction) >= toLocalDayKey(cutoff) ? data.interactions : 0;
	} catch {
		return 0;
	}
}

/**
 * The days a session was active on, keyed like `dailyFractions`: those with a token share, plus
 * (when turns are counted per day) those with turns and no tokens, e.g. a cancelled turn today
 * after usage yesterday, which a token-share split alone would leave out, plus billing-only days
 * (an exact charge with no tokens or turns), whose charge would otherwise be dropped.
 */
export function activityDays(data: Pick<SessionData, 'dailyFractions' | 'dailyInteractions' | 'dailyExactUsage' | 'dailyRollups'>): Record<string, number> {
	const days: Record<string, number> = {};
	const addZeroDay = (day: string): void => { if (!Object.hasOwn(days, day)) { days[day] = 0; } };
	for (const [day, fraction] of Object.entries(data.dailyFractions)) { if (fraction > 0) { days[day] = fraction; } }
	for (const [day, turns] of Object.entries(data.dailyInteractions ?? {})) { if (turns > 0) { addZeroDay(day); } }
	for (const [day, usage] of Object.entries(data.dailyExactUsage ?? {})) { if (usage.nanoAiu > 0) { addZeroDay(day); } }
	for (const [day, rollup] of Object.entries(data.dailyRollups ?? {})) { if ((rollup.copilotExactCostDollars ?? 0) > 0) { addZeroDay(day); } }
	return days;
}

/**
 * The latest day a session had activity on: the adapter's recorded last interaction when it is a
 * valid timestamp, else its last daily-fraction day, else its file mtime's day.
 */
export function sessionLastActivityDay(dailyFractions: Record<string, number> | undefined, fallback: Date, adapterLastInteraction?: string | null): string {
	const recorded = adapterLastInteraction ? new Date(adapterLastInteraction) : undefined;
	if (recorded && !Number.isNaN(recorded.getTime())) { return toLocalDayKey(recorded); }
	const days = Object.keys(dailyFractions ?? {}).sort();
	return days.length > 0 ? days[days.length - 1] : toLocalDayKey(fallback);
}

/**
 * Whether a session's own activity is on or after `cutoff`. A DB-backed (virtual) session
 * shares its database's mtime, which moves whenever any session in it changes, so only its own
 * last activity from the adapter counts — and a virtual session whose activity is unknown does
 * not qualify, rather than borrowing the database mtime (Cursor, for one, may report none).
 * Regular files use their own mtime. Unlike `isActiveSince()`, a recent database mtime alone
 * never admits a session, or every historical session in an active database would count.
 */
export function sessionActiveSince(fileMtime: Date, ownLastActivity: Date | null, cutoff: Date, isVirtual = false): boolean {
	if (ownLastActivity) { return ownLastActivity >= cutoff; }
	return !isVirtual && fileMtime >= cutoff;
}

/**
 * A session's workspace folder and git remote. The owning adapter's metadata comes first
 * (Copilot CLI, OpenCode, Crush and the other adapter-backed editors record both); the
 * format-specific fallbacks below cover Claude Code JSONL and VS Code chatSessions files.
 */
export async function resolveSessionWorkspace(activity: SessionActivityLookup, claudeBasePath: string): Promise<{ path: string; repository?: string } | undefined> {
	const meta = await activity.meta();
	// The adapter's own workspace first; then Copilot CLI events.jsonl, discovered by its adapter
	// but not handled by it (so getMeta() knows nothing), whose adjacent workspace.yaml the adapter
	// still reads through this hook; then the Claude Code JSONL / VS Code chatSessions fallbacks.
	const workspacePath = meta?.workspacePath
		?? await findWorkspacePathForDiscoveredPath(getEcosystems(), activity.file)
		?? await resolveSessionWorkspacePath(activity.file, claudeBasePath);
	if (!workspacePath) { return undefined; }
	// The adapter's recorded remote, else the workspace folder's own repository (walking up for a
	// sub-folder workspace) — the same shared rule as the extension's analysis, for adapter-backed
	// and VS Code sessions alike; never a referenced file, which can live in another repository.
	const repository = meta?.repository ?? await withErrorRecovery(
		() => findRepositoryRemoteForFolder(workspacePath),
		undefined,
		`buildCustomizationMatrix repository(${workspacePath})`
	);
	return { path: workspacePath, ...(repository ? { repository } : {}) };
}

/** The `cwd` recorded in the first lines of a Claude Code session JSONL. */
async function readClaudeSessionCwd(sessionFile: string): Promise<string | undefined> {
	const content = await withErrorRecovery(
		() => fs.promises.readFile(sessionFile, 'utf-8'),
		null,
		`buildCustomizationMatrix readFile(${sessionFile})`
	);
	for (const line of (content ?? '').split('\n').slice(0, 30)) {
		if (!line.trim()) { continue; }
		try {
			const event = JSON.parse(line);
			if (event.cwd && typeof event.cwd === 'string') { return event.cwd; }
		} catch { /* skip malformed lines */ }
	}
	return undefined;
}

async function resolveSessionWorkspacePath(sessionFile: string, claudeBasePath: string): Promise<string | undefined> {
	// Claude Code session: ~/.claude/projects/<hash>/<uuid>.jsonl
	if (sessionFile.startsWith(claudeBasePath + path.sep) || sessionFile.startsWith(claudeBasePath + '/')) {
		return readClaudeSessionCwd(sessionFile);
	}

	// VS Code session: .../workspaceStorage/<hash>/chatSessions/<file>
	const chatSessionsDir = path.dirname(sessionFile);
	if (path.basename(chatSessionsDir) !== 'chatSessions') { return undefined; }
	const workspaceJson = await readJsonFile<{ folder?: string }>(path.join(path.dirname(chatSessionsDir), 'workspace.json'));
	const folderUri = workspaceJson?.folder;
	if (!folderUri || !folderUri.startsWith('file://')) { return undefined; }
	return resolveFileUri(folderUri) || undefined;
}

/** The CLI's customization files for one folder: the instruction files that exist in it. */
function instructionFilesIn(folder: string): CustomizationFileEntry[] {
	return withErrorRecoverySync(
		// Same case-insensitive resolution as the shared customization scanner, so the CLI
		// accepts every spelling the extension does (including on case-sensitive filesystems).
		() => INSTRUCTION_PATHS.flatMap(rel => {
			const found = resolveExactWorkspacePath(folder, rel, true);
			return found === undefined ? [] : [{
				path: found, relativePath: rel, type: CLI_INSTRUCTIONS_TYPE.id, icon: CLI_INSTRUCTIONS_TYPE.icon,
				label: CLI_INSTRUCTIONS_TYPE.label, name: path.basename(found), lastModified: null, isStale: false,
				category: 'copilot' as const,
			}];
		}),
		[],
		`buildWorkspaceCustomization workspace check(${folder})`
	);
}

/**
 * The Usage Analysis view's `customizationMatrix` and `missedPotential` for these sessions,
 * assembled by the shared `buildWorkspaceCustomization()` (src/customizationMatrix.ts) the
 * extension uses.
 *
 * - For VS Code sessions: derives workspace folder from workspaceStorage/<hash>/workspace.json.
 * - For Claude Code sessions (~/.claude/projects/<hash>/): reads the JSONL to extract the
 *   `cwd` workspace path.
 *
 * Folders are then grouped with the shared `groupWorkspaces()` (src/workspaceGrouping.ts) — the
 * same rules the VS Code extension uses — so worktrees and clones of one repository count once.
 *
 * Only the inputs differ from the extension: instead of the full customization-pattern scan (a
 * recursive directory walk per workspace, too slow for hosts that wait on the CLI with a
 * timeout) the CLI checks for AGENTS.md, CLAUDE.md and .github/copilot-instructions.md, as one
 * "Instructions" column. It does not look for non-Copilot files, so `missedPotential` is empty.
 */
export async function buildWorkspaceCustomizationForSessions(
	sessionFiles: string[],
	probes?: WorkspaceGroupingProbes,
	now: Date = new Date(),
	extraWorkspaceFolders: readonly string[] = [],
): Promise<WorkspaceCustomization | undefined> {
	const claudeBasePath = path.join(os.homedir(), '.claude', 'projects');
	// The extension's last-30-days window (30 calendar dates including today), from the shared helper.
	const cutoff = getTimeWindowStartDate('last30', now)!;
	// One entry per session; the grouping sums sessions of the same folder.
	const entries: WorkspaceUsageEntry[] = [];
	for (const sessionFile of sessionFiles) {
		// One memoized adapter lookup per session, shared by the activity check and the metadata read.
		const activity = createSessionActivityLookup(sessionFile);
		const interactions = await recentSessionInteractions(activity, cutoff);
		if (interactions === 0) { continue; }
		const workspace = await resolveSessionWorkspace(activity, claudeBasePath);
		if (!workspace) { continue; }
		// Normalised like the extension's trackWorkspaceForSession(), so both feed the grouping the same keys.
		entries.push({ path: path.normalize(stripWindowsLongPathPrefix(workspace.path)), sessionCount: 1, interactionCount: interactions, repository: workspace.repository });
	}
	// Folders the host named explicitly (`--workspace`, e.g. the open JetBrains project, whose
	// sessions record no workspace): listed with no sessions of their own unless a session
	// already resolved to the same folder, where the grouping merges them.
	for (const folder of extraWorkspaceFolders) {
		const normalized = path.normalize(stripWindowsLongPathPrefix(folder));
		if (entries.some(e => e.path === normalized)) { continue; }
		const repository = await withErrorRecovery(
			() => findRepositoryRemoteForFolder(normalized),
			undefined,
			`buildCustomizationMatrix repository(${normalized})`
		);
		entries.push({ path: normalized, sessionCount: 0, interactionCount: 0, ...(repository ? { repository } : {}) });
	}
	if (entries.length === 0) { return undefined; }

	const groups = groupWorkspaces(entries, probes ?? await prefetchWorkspaceGroupingProbes(entries));
	const byPath = new Map<string, WorkspaceGroup>(groups.map(g => [g.canonicalPath, g]));
	return buildWorkspaceCustomization({
		customizationTypes: [CLI_INSTRUCTIONS_TYPE],
		workspaces: groups.map(group => ({ path: group.canonicalPath, sessionCount: group.sessionCount, interactionCount: group.interactionCount, group })),
		// A group is customized when any of its folders is, like the extension's merged group scan.
		filesFor: (workspacePath) => {
			const group = byPath.get(workspacePath);
			return group ? groupFolders(group).flatMap(instructionFilesIn) : [];
		},
	});
}

/** The customization matrix alone, for fluency scoring. See {@link buildWorkspaceCustomizationForSessions}. */
export async function buildCustomizationMatrix(
	sessionFiles: string[],
	probes?: WorkspaceGroupingProbes,
	now: Date = new Date(),
): Promise<WorkspaceCustomizationMatrix | undefined> {
	return (await buildWorkspaceCustomizationForSessions(sessionFiles, probes, now))?.customizationMatrix;
}

/** Get diagnostic candidate paths info */
export async function getDiagnosticPaths(): Promise<{ path: string; exists: boolean; source: string }[]> {
	const discovery = createSessionDiscovery();
	const local = discovery.getDiagnosticCandidatePaths();
	// Running WSL distros (Windows only, never starts one); skipped with --no-wsl / AI_ENGINEERING_FLUENCY_WSL=0.
	return isWslScanAllowedByEnvironment() ? [...local, ...await getWslDiagnosticRows({ log })] : local;
}

/** What an adapter knows about one session beyond its token counts. */
export type SessionMeta = Awaited<ReturnType<IEcosystemAdapter['getMeta']>>;

/**
 * Per-session title and first/last interaction times from the owning adapter,
 * or null for sessions no adapter handles. For DB-backed editors this is the
 * only per-session timestamp: the backing database's mtime moves whenever any
 * session in it changes.
 */
export async function getSessionMeta(filePath: string): Promise<SessionMeta | null> {
	const eco = getEcosystems().find(e => e.handles(filePath));
	if (!eco) { return null; }
	try {
		return await eco.getMeta(filePath);
	} catch {
		return null;
	}
}

/**
 * Extract per-UTC-day fractions from session content using interaction timestamps.
 * Fractions sum to 1.0. Falls back to { [fallbackDateKey]: 1.0 } when no timestamps found.
 *
 * Single canonical implementation for all text-based session formats:
 *  - Copilot CLI JSONL: timestamps on `user.message` events
 *  - VS Code delta JSONL: timestamps in kind:0 initial state, kind:2 appends, kind:1 updates
 *  - VS Code JSON: timestamps on request objects
 *
 * When adding support for a new session format, extend this function rather than creating
 * a separate attribution implementation — this keeps all formats consistent.
 */

/**
 * A session's version for the view caches (the shared analysis memo and the enriched session
 * entry). For a file it is the file's stat. A DB-backed (virtual) session is stat'ed through its
 * shared database, whose mtime moves for every other session in it and may not move at all while
 * this session's writes sit in the WAL, so its adapter-reported last-activity time is part of
 * the version too: a write to this session invalidates its view data even when the database
 * mtime has not moved.
 */
export interface SessionVersion {
	mtimeMs: number;
	size: number;
	/** DB-backed sessions only: the adapter's last-activity time for this session, when known. */
	activityMs?: number;
}

export async function sessionVersion(
	filePath: string,
	stats: { mtimeMs: number; size: number },
	lastActivity: () => Promise<Date | null> = () => getSessionLastActivity(filePath),
): Promise<SessionVersion> {
	const base = { mtimeMs: stats.mtimeMs, size: stats.size };
	if (getSessionBackingPath(filePath) === filePath) { return base; }
	const last = await lastActivity().catch(() => null);
	return last ? { ...base, activityMs: last.getTime() } : base;
}

function sameSessionVersion(a: SessionVersion, b: SessionVersion): boolean {
	return a.mtimeMs === b.mtimeMs && a.size === b.size && a.activityMs === b.activityMs;
}

/** Completed analyses kept for reuse; bounded because a long-lived host (the desktop app) walks many files. */
const ANALYSIS_MEMO_LIMIT = 1000;
const analysisMemo = new Map<string, Promise<{ analysis: SessionUsageAnalysis; failed: boolean }>>();

/** The analysis memo's key for one version of a session. */
function analysisMemoKey(filePath: string, version: SessionVersion): string {
	return `${filePath}\0${version.mtimeMs}\0${version.size}\0${version.activityMs ?? ''}`;
}

/**
 * analyzeSessionUsage() for one file version, shared by every caller in this process.
 *
 * The view enrichment (processSessionFileForViews) and calculateUsageAnalysisStats() both need
 * the full analysis of recent sessions, and `cli all` / the desktop Efficiency build run them
 * together. The session cache only stores the slim enriched data, so without this each recent
 * session would be analyzed twice. Keyed by path + mtime + size, so a changed file is analyzed
 * afresh; concurrent callers share one in-flight pass. Completed results are kept only while
 * the session cache is enabled (`--no-cache` means uncached), and a failed analysis is never
 * kept, so the next caller retries it.
 */
export function analyzeSessionUsageShared(
	filePath: string,
	version: SessionVersion | undefined,
	content?: string,
	/** The caller reads `firstUserPrompt`, which the disk cache does not keep. */
	needsPrompt = false,
): Promise<{ analysis: SessionUsageAnalysis; failed: boolean }> {
	const key = version ? analysisMemoKey(filePath, version) : undefined;
	const hit = key ? analysisMemo.get(key) : undefined;
	if (key && hit && !needsPrompt) {
		// Refresh its recency so the bound evicts the least recently used entry.
		analysisMemo.delete(key);
		analysisMemo.set(key, hit);
		return hit;
	}
	const stamp = version ? `${version.mtimeMs}:${version.size}:${version.activityMs ?? ''}` : undefined;
	const persisted = stamp && !needsPrompt ? getCachedAnalysis(filePath, stamp) : null;
	let failed = false;
	const run = persisted ? Promise.resolve({ analysis: persisted, failed }) : analyzeSessionUsage(
		{ warn, onAnalysisError: () => { failed = true; }, tokenEstimators, modelPricing, toolNameMap, ecosystems: getEcosystems() },
		filePath,
		content,
	).then(analysis => {
		if (!failed && version && stamp) { setCachedAnalysis(filePath, stamp, version.activityMs ?? version.mtimeMs, analysis); }
		return { analysis, failed };
	});
	if (key) {
		analysisMemo.set(key, run);
		while (analysisMemo.size > ANALYSIS_MEMO_LIMIT) {
			const oldest = analysisMemo.keys().next().value;
			if (oldest === undefined) { break; }
			analysisMemo.delete(oldest);
		}
		const forget = () => { if (analysisMemo.get(key) === run) { analysisMemo.delete(key); } };
		run.then(r => { if (r.failed || !getCacheStats().enabled) { forget(); } }, forget);
	}
	return run;
}

/**
 * Records an analysis another host already made of this exact file version (see
 * importExtensionSessionCache), so analyzeSessionUsageShared() serves it instead of re-analyzing.
 * Never replaces an analysis already known for that version.
 */
function primeSessionUsageAnalysis(filePath: string, version: SessionVersion, analysis: SessionUsageAnalysis): void {
	const key = analysisMemoKey(filePath, version);
	if (analysisMemo.has(key) || analysisMemo.size >= ANALYSIS_MEMO_LIMIT) { return; }
	analysisMemo.set(key, Promise.resolve({ analysis, failed: false }));
}

/**
 * The per-session fields the Chart and Efficiency views split by (repository, task category,
 * lines of code, efficiency signals), derived through the same shared helpers the extension's
 * session analyzer and details pass use.
 *
 * Returns `null` when the analysis failed. analyzeSessionUsage() swallows read, parser and
 * adapter errors and returns an empty analysis, signalling them through `deps.onAnalysisError`.
 * An empty result from a failed read must not be marked resolved and cached, or the session
 * would show no task/LOC/efficiency data until it changes. Plain `deps.warn` notices (a
 * sub-step that failed, an unexpected format) leave a valid analysis and are not failures.
 * Likewise a repository that could not be resolved (unreadable file) is a failure, while a
 * session that names no repository resolves to `''` and is recorded as "Unknown".
 */
async function sessionViewAttributes(filePath: string, version: SessionVersion | undefined, walkCache?: SessionAttributesCache): Promise<Pick<SessionData, 'repository' | 'taskCategory' | 'taskCategoryShares' | 'linesAdded' | 'linesRemoved' | 'languageUsage' | 'usageAnalysis' | 'subAgentCalls'> | null> {
	try {
		// Read a file-based session once and hand the content to both passes; ecosystem
		// (DB-backed) sessions are read through their adapter instead. A failed read throws
		// here and is reported as a failure below.
		const ecosystems = getEcosystems();
		const content = ecosystems.some(e => e.handles(filePath)) ? undefined : await fs.promises.readFile(filePath, 'utf-8');
		const [{ analysis, failed }, sessionAttributes] = await Promise.all([
			analyzeSessionUsageShared(filePath, version, content),
			resolveSessionAttributes(ecosystems, filePath, content, walkCache),
		]);
		if (failed || sessionAttributes === undefined) { return null; }
		const { repository, title } = sessionAttributes;
		return {
			...(repository ? { repository } : {}),
			// With the session title, as the extension's analyzer passes it, so the heuristic
			// fallback (sessions whose analysis classified no turns) agrees across hosts.
			...resolveSessionTaskAttribution(analysis, title),
			...sessionLocFromUsageAnalysis(analysis),
			...(countSessionSubAgentCalls(analysis) > 0 ? { subAgentCalls: countSessionSubAgentCalls(analysis) } : {}),
			usageAnalysis: toEfficiencySessionAnalysis(analysis),
		};
	} catch {
		return null;
	}
}

/** The session's parse without any view attributes from an earlier (now outdated) enrichment. */
function withoutViewAttributes(data: SessionData): SessionData {
	const {
		repository: _repository, taskCategory: _taskCategory, taskCategoryShares: _taskCategoryShares,
		linesAdded: _linesAdded, linesRemoved: _linesRemoved, languageUsage: _languageUsage,
		usageAnalysis: _usageAnalysis, subAgentCalls: _subAgentCalls, viewAttributesResolved: _resolved, viewActivityMs: _activity,
		repositoryResolved: _repositoryResolved,
		...base
	} = data;
	return base;
}

/**
 * {@link processSessionFile} plus the view attributes (task category, lines of code, efficiency
 * signals) the Chart and Efficiency payloads need.
 *
 * The attributes cost a full usage-analysis pass, so they are added lazily here rather than in
 * processSessionFile(): token-only commands (`usage`, `environmental`, the prompt segment) keep
 * the lean parse. The enriched entry is written back to the session cache, so each session is
 * analyzed at most once per file version.
 *
 * Like every other cache write here, the entry is keyed by the stat taken *before* reading the
 * file. The base parse and the analysis are two reads, so the file is stat'ed again afterwards
 * and the entry is only cached when nothing changed in between — otherwise an actively-written
 * session would store data parsed from an older version under the newer mtime. A failed
 * analysis is neither marked resolved nor cached, so the next run retries it.
 */
export async function processSessionFileForViews(filePath: string, verbose = false, walkCache?: SessionAttributesCache): Promise<SessionData | null> {
	let before: SessionVersion | undefined;
	try { before = await sessionVersion(filePath, await statSessionFile(filePath)); } catch { /* processSessionFile reports the failure */ }
	// The base parse at this session's own version, so fresh attributes are never merged onto a
	// base parse left stale by a WAL-only write (see processSessionFileAtVersion).
	const data = await processSessionFileAtVersion(filePath, verbose, before);
	if (!data) { return data; }
	if (data.viewAttributesResolved && data.viewActivityMs === before?.activityMs) { return data; }
	const attributes = await sessionViewAttributes(filePath, before, walkCache);
	const base = withoutViewAttributes(data);
	if (!attributes) { return base; }
	const enriched: SessionData = {
		...base, ...attributes, viewAttributesResolved: true,
		...(before?.activityMs !== undefined ? { viewActivityMs: before.activityMs } : {}),
	};
	try {
		const after = await sessionVersion(filePath, await statSessionFile(filePath));
		if (before && sameSessionVersion(before, after)) {
			const stamp = sessionCacheStamp(before);
			setCached(filePath, stamp.mtimeMs, stamp.size, enriched);
		}
	} catch {
		// Not cacheable (file vanished): still return the enriched data for this run.
	}
	return enriched;
}

/**
 * {@link processSessionFile} at a session's {@link SessionVersion}. A regular file's cache entry
 * is keyed by its own stat, so the normal cached parse is current. A DB-backed session with a
 * known activity time is keyed by that time ({@link sessionCacheStamp}), not by the shared
 * database's stat, which a write still in the WAL leaves unchanged. Its base parse also records
 * the activity time it was parsed at (`baseActivityMs`) and is reused only while that still
 * matches, which guards entries written under the older database-stat key; otherwise (cold, or
 * derived for an older activity) the session is parsed afresh once — not twice — and stamped.
 * Used by every path that combines the base
 * parse with fresher, activity-aware data: the view walk and Usage Analysis.
 */
export async function processSessionFileAtVersion(filePath: string, verbose: boolean, version: SessionVersion | undefined): Promise<SessionData | null> {
	if (version?.activityMs === undefined) { return processSessionFile(filePath, verbose); }
	const stamp = sessionCacheStamp(version);
	const cached = getCached(filePath, stamp.mtimeMs, stamp.size);
	if (cached && cached.baseActivityMs === version.activityMs) {
		const refreshed = refreshCopilotSessionEditorSource(filePath, cached);
		if (refreshed !== cached) { setCached(filePath, stamp.mtimeMs, stamp.size, refreshed); }
		return refreshed;
	}
	const fresh = await processSessionFileWith(filePath, { verbose, cache: { get: () => null, set: setCached } });
	if (!fresh) { return fresh; }
	const stamped: SessionData = { ...fresh, baseActivityMs: version.activityMs };
	setCached(filePath, stamp.mtimeMs, stamp.size, stamped);
	return stamped;
}

/**
 * Process a single session file and extract its data, using the CLI's disk-backed cache.
 * The parsing itself lives in sessionProcessing.ts so the library entry point can reuse it
 * without the CLI's console/chalk dependencies.
 */
export async function processSessionFile(filePath: string, verbose = false): Promise<SessionData | null> {
	return processSessionFileWith(filePath, { verbose, cache: cliSessionCache });
}

/**
 * One session in the `SessionFileCache` shape the shared team-server rollup builder
 * (src/teamServer/dailyRollupBuilder.ts) reads, built from the CLI's own parse so every
 * ecosystem adapter is covered. Per-day rollups come from the session's `dailyFractions`, the
 * same `extractDailyFractions()` attribution the extension's analyzer uses for its cache, and
 * the full usage analysis supplies the team-safe activity counters.
 *
 * Throws when the session cannot be parsed, so the builder counts it as failed rather than
 * reporting an unreadable file as a genuinely empty one.
 */
export async function getSessionFileCacheForRollups(filePath: string, mtime: number, size: number): Promise<SessionFileCache> {
	const data = await processSessionFile(filePath);
	if (!data) { throw new Error(`could not parse session ${filePath}`); }
	const { analysis, failed } = await analyzeSessionUsageShared(filePath, { mtimeMs: mtime, size });
	const interactions = Math.max(0, data.interactions);
	const dailyRollups = dailyRollupsFromCliData(data);
	return {
		tokens: data.tokens,
		interactions,
		modelUsage: data.modelUsage,
		mtime,
		size,
		dailyRollups,
		...(failed ? {} : { usageAnalysis: analysis }),
	};
}

/**
 * The git remote of the repository a session worked in, for the shared team-server rollup
 * builder. Served from the session cache once resolved; else what the session itself recorded.
 */
export async function getSessionRepositoryForRollups(filePath: string, walkCache: SessionAttributesCache): Promise<string | undefined> {
	const resolved = (await processSessionFileWithRepository(filePath, false, walkCache))?.repository;
	return repositoryOrRecorded(resolved, getEcosystems(), filePath);
}

/**
 * A session's parse and its repository from one read, as {@link getSessionRepositoryForRollups}
 * after {@link processSessionFile} parses twice when the session cache is off. A failed repository
 * lookup leaves it out.
 */
export async function processSessionFileAndRepository(filePath: string, walkCache: SessionAttributesCache): Promise<{ data: SessionData; repository?: string } | null> {
	const data = await processSessionFileWithRepository(filePath, false, walkCache);
	if (!data) { return null; }
	return { data, repository: await repositoryOrRecorded(data.repository, getEcosystems(), filePath).catch(() => undefined) };
}

/** What `sync` uploads of a session beyond its numbers; without `activity` when the analysis failed. Throws when its adapter cannot read it. */
async function readSyncDetails(filePath: string, version: SessionVersion | undefined): Promise<NonNullable<SessionData['syncDetails']>> {
	const adapter = getEcosystems().find(e => e.handles(filePath));
	const [meta, { analysis, failed }] = await Promise.all([adapter?.getMeta(filePath), analyzeSessionUsageShared(filePath, version)]);
	return {
		...syncSessionDetails(adapter?.id, filePath, meta),
		...(failed ? {} : { activity: syncActivity(analysis, meta?.title) }),
		...(version?.activityMs !== undefined ? { activityMs: version.activityMs } : {}),
	};
}

/**
 * {@link processSessionFileAndRepository} plus the session's title, last activity and what it did, for `sync`.
 * They need another read of the file, so they are kept in the session cache under the version
 * stat'ed before reading, as in {@link processSessionFileForViews}. A failed read is not cached.
 */
export async function processSessionFileForSync(filePath: string, walkCache: SessionAttributesCache): Promise<{ data: SessionData; repository?: string } | null> {
	let before: SessionVersion | undefined;
	try { before = await sessionVersion(filePath, await statSessionFile(filePath)); } catch { /* the parse reports the failure */ }
	const session = await processSessionFileAndRepository(filePath, walkCache);
	const known = session?.data.syncDetails;
	if (!session || (known?.activity && known.activityMs === before?.activityMs)) { return session; }
	try {
		const data: SessionData = { ...session.data, syncDetails: await readSyncDetails(filePath, before) };
		const after = await sessionVersion(filePath, await statSessionFile(filePath));
		if (data.syncDetails?.activity && before && sameSessionVersion(before, after)) {
			const stamp = sessionCacheStamp(before);
			setCached(filePath, stamp.mtimeMs, stamp.size, data);
		}
		return { ...session, data };
	} catch {
		return session;
	}
}

/** What {@link importExtensionSessionCache} did. */
export interface ExtensionCacheImportResult {
	/** Per snapshot looked at: used (with its entry count and cache version) or why it was skipped. */
	snapshots: Array<{ path: string; used: boolean; reason?: string; entries?: number; cacheVersion?: number }>;
	/** Session files with an entry in a usable snapshot. */
	candidates: number;
	/** Entries imported into the session cache. */
	imported: number;
	/** Entries whose file changed since the extension parsed it (or that were placeholders). */
	stale: number;
	/** Files this cache already had a current, view-enriched entry for. */
	alreadyCached: number;
	elapsedMs: number;
}

/**
 * Seeds the session cache from the VS Code extension's parse cache (stable and Insiders), so a
 * first run parses only the sessions the extension has not parsed in their current state.
 *
 * Read-only towards the extension: its snapshots are read, never written. Only regular session
 * files are imported; DB-backed sessions are stamped differently in the two caches and are cheap
 * to read anyway. An entry is used only when its mtime and size match the file now (see
 * isExtensionEntryCurrent()), so a changed file is still parsed afresh. Recent sessions' full
 * usage analyses also prime the in-process analysis memo, which spares calculateUsageAnalysisStats()
 * a second pass over them. The conversion itself is shared (src/extensionSessionCache.ts).
 */
export async function importExtensionSessionCache(
	sessionFiles: string[],
	options: { snapshotPaths?: string[]; minCacheVersion?: number; now?: Date } = {},
): Promise<ExtensionCacheImportResult> {
	const startedAt = Date.now();
	const result: ExtensionCacheImportResult = { snapshots: [], candidates: 0, imported: 0, stale: 0, alreadyCached: 0, elapsedMs: 0 };
	if (!getCacheStats().enabled) { result.elapsedMs = Date.now() - startedAt; return result; }
	const snapshotPaths = options.snapshotPaths ?? getExtensionSessionCacheSnapshotPaths({
		platform: process.platform, homedir: os.homedir(), appData: process.env.APPDATA, xdgConfigHome: process.env.XDG_CONFIG_HOME,
	});
	const snapshots: ExtensionSessionCacheSnapshot[] = [];
	for (const snapshotPath of snapshotPaths) {
		const read = await readExtensionSessionCacheSnapshot(snapshotPath, { minCacheVersion: options.minCacheVersion });
		if (read.ok) {
			snapshots.push(read.snapshot);
			result.snapshots.push({ path: snapshotPath, used: true, entries: read.snapshot.entries.size, cacheVersion: read.snapshot.cacheVersion });
		} else {
			result.snapshots.push({ path: snapshotPath, used: false, reason: read.detail ? `${read.reason} (${read.detail})` : read.reason });
		}
	}
	// The most recently written snapshot first, so the freshest parse of a file wins.
	snapshots.sort((a, b) => b.generatedAt - a.generatedAt);
	if (snapshots.length === 0) { result.elapsedMs = Date.now() - startedAt; return result; }

	const analysisCutoff = recentAnalysisCutoff(options.now ?? new Date()).getTime();
	const candidates = sessionFiles.filter(file => getSessionBackingPath(file) === file && snapshots.some(s => s.entries.has(file)));
	result.candidates = candidates.length;
	await runWithConcurrency(candidates, async (file) => {
		let stats: fs.Stats;
		try { stats = await fs.promises.stat(file); } catch { return; }
		const existing = getCached(file, stats.mtimeMs, stats.size);
		if (existing?.viewAttributesResolved) { result.alreadyCached++; return; }
		const entry = snapshots.map(s => s.entries.get(file)).find(candidate => isExtensionEntryCurrent(candidate, stats));
		if (!entry) { result.stale++; return; }
		const { data, usageAnalysis } = convertExtensionSessionEntry(entry, stats.mtime);
		setCached(file, stats.mtimeMs, stats.size, { ...data, file, lastModified: stats.mtime, editorSource: getEditorSourceFromPath(file) });
		if (stats.mtimeMs >= analysisCutoff) { primeSessionUsageAnalysis(file, { mtimeMs: stats.mtimeMs, size: stats.size }, usageAnalysis); }
		result.imported++;
	});
	result.elapsedMs = Date.now() - startedAt;
	return result;
}

/**
 * Calculate detailed statistics across all time periods.
 */
export async function calculateDetailedStats(
	sessionFiles: string[],
	progressCallback?: (completed: number, total: number) => void
): Promise<DetailedStats> {
	const now = new Date();

	// All period boundaries use local calendar dates so that "today" reflects
	// the user's local clock rather than resetting at UTC midnight.
	const todayKey = toLocalDayKey(now);

	const y = now.getFullYear();
	const m = now.getMonth(); // 0-indexed
	const monthStartKey = toLocalDayKey(new Date(y, m, 1));

	// Last month: the month before the current local month
	const lastMonthLastDay = new Date(y, m, 0); // day 0 = last day of previous month
	const lastMonthStartKey = toLocalDayKey(new Date(lastMonthLastDay.getFullYear(), lastMonthLastDay.getMonth(), 1));
	// lastMonthEndKey is the day before monthStartKey — string comparison handles this naturally
	// (any date >= lastMonthStartKey && < monthStartKey is in last month)

	const last30DaysStartKey = sharedLast30DaysStartKey(now);

	const periods: {
		today: PeriodStats;
		month: PeriodStats;
		lastMonth: PeriodStats;
		last30Days: PeriodStats;
	} = {
		today: createEmptyPeriodStats(),
		month: createEmptyPeriodStats(),
		lastMonth: createEmptyPeriodStats(),
		last30Days: createEmptyPeriodStats(),
	};
	const copilotPeriods: Record<keyof typeof periods, CopilotCostAccumulator> = {
		today: { exactCopilotCostDollars: 0, modelUsageNoExact: {} },
		month: { exactCopilotCostDollars: 0, modelUsageNoExact: {} },
		lastMonth: { exactCopilotCostDollars: 0, modelUsageNoExact: {} },
		last30Days: { exactCopilotCostDollars: 0, modelUsageNoExact: {} },
	};

	// Only sessions with a day on or after the start of last month count (below), so sessions
	// whose own last activity is before the earliest window are not parsed at all.
	const parseCutoff = recentAnalysisCutoff(now);
	let processed = 0;
	const sessionResults = await runWithConcurrency(sessionFiles, async (file) => {
		const data = await mayHaveActivitySince(file, parseCutoff) ? await processSessionFileForViews(file) : null; // views parse: also yields subAgentCalls
		if (progressCallback) { progressCallback(++processed, sessionFiles.length); }
		return data;
	});

	for (const data of sessionResults) {
		// A file without tokens or interactions is not a session (shared rule: src/sessionCounting.ts).
		if (!data || !sessionContributesToTotals({ tokens: data.tokens, interactions: data.interactions, file: data.file })) {
			continue;
		}

		// Skip sessions that have no relevant days (all older than last month)
		const hasRelevantDay = Object.keys(activityDays(data)).some(k => k >= lastMonthStartKey);
		if (!hasRelevantDay) { continue; }

		const exactCostDollars = data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined;
		const { rollups: dailyRollups, dated } = dailyRollupsFromCliDataWithSource(data, exactCostDollars);
		const rollupsWhere = (inPeriod: (dateKey: string) => boolean): Record<string, DailyRollupEntry> =>
			Object.fromEntries(Object.entries(dailyRollups).filter(([dateKey]) => inPeriod(dateKey)));

		// Accumulate per-period fractions from the session's daily breakdown
		let todayFrac = 0;
		let monthFrac = 0;
		let lastMonthFrac = 0;
		let last30DaysFrac = 0;

		for (const [dateKey, fraction] of Object.entries(data.dailyFractions)) {
			if (dateKey === todayKey) { todayFrac += fraction; }
			if (dateKey >= monthStartKey) { monthFrac += fraction; }
			if (dateKey >= lastMonthStartKey && dateKey < monthStartKey) { lastMonthFrac += fraction; }
			if (dateKey >= last30DaysStartKey) { last30DaysFrac += fraction; }
		}

		// Token-share fractions (usage-record sessions) come with each day's counted turns.
		const turnsWhere = (inPeriod: (dateKey: string) => boolean): number | undefined => data.dailyInteractions
			? Object.entries(data.dailyInteractions).reduce((sum, [dateKey, n]) => sum + (inPeriod(dateKey) ? n : 0), 0)
			: undefined;
		const aggregatePeriod = (period: PeriodStats, periodKey: keyof typeof periods, fraction: number, inPeriod: (dateKey: string) => boolean): void => {
			const periodRollups = rollupsWhere(inPeriod);
			// A compaction-only day is not a day the session was used.
			const hasDatedRollups = dated && Object.values(periodRollups).some(day => !isEventOnlyRollup(day));
			const periodTurns = turnsWhere(inPeriod);
			// A period with turns and no tokens still counts its turns and the session, not tokens.
			if (fraction <= 0 && !hasDatedRollups && !((periodTurns ?? 0) > 0)) { return; }
			aggregateIntoPeriod(period, data, fraction, periodTurns, {
				dailyRollups: periodRollups,
				useDailyModelUsage: dated,
				copilotCostAccumulator: copilotPeriods[periodKey],
			});
		};
		aggregatePeriod(periods.today, 'today', todayFrac, k => k === todayKey);
		aggregatePeriod(periods.month, 'month', monthFrac, k => k >= monthStartKey);
		aggregatePeriod(periods.lastMonth, 'lastMonth', lastMonthFrac, k => k >= lastMonthStartKey && k < monthStartKey);
		aggregatePeriod(periods.last30Days, 'last30Days', last30DaysFrac, k => k >= last30DaysStartKey);
	}

	// Compute derived stats
	for (const periodKey of Object.keys(periods) as Array<keyof typeof periods>) {
		const period = periods[periodKey];
		if (period.sessions > 0) {
			period.avgTokensPerSession = Math.round(period.tokens / period.sessions);
		}
		const environmentalImpact = calculateEnvironmentalImpact(period.modelUsage, period.tokens);
		period.co2 = environmentalImpact.co2;
		period.treesEquivalent = environmentalImpact.treesEquivalent;
		period.waterUsage = environmentalImpact.waterUsage;
		period.estimatedCost = calculateEstimatedCost(period.modelUsage, modelPricing);
		const copilotAccumulator = copilotPeriods[periodKey];
		const copilotCost = copilotAccumulator.exactCopilotCostDollars
			+ calculateEstimatedCost(copilotAccumulator.modelUsageNoExact, modelPricing, 'copilot');
		period.estimatedCostCopilot = copilotCost;
		period.billingGroupCosts = computeBillingGroupCosts(
			period.editorModelUsage,
			copilotCost,
			(modelUsage, pricingSource) => calculateEstimatedCost(modelUsage, modelPricing, pricingSource),
		);
		const unpricedTokens = computeUnpricedTokens(period.editorModelUsage, copilotAccumulator.modelUsageNoExact, model => hasKnownPrice(model, modelPricing));
		if (unpricedTokens) { period.unpricedTokens = unpricedTokens; }
	}

	return {
		...periods,
		month: withUntrackedCopilotCost(periods.month, await readStoredCopilotQuotaUsedUsd(getDataDirPath(), now)),
		lastUpdated: now,
	};
}

/** One row of the Usage Analysis session tables (Today and Recent Sessions), from a parsed and analysed session. */
async function buildSessionListSummary(file: string, data: SessionData, analysis: SessionUsageAnalysis, activeAt: Date): Promise<TodaySessionSummary> {
	// The adapter's own title and workspace; without them every desktop-app row read "Untitled session" with no workspace.
	const meta = await getSessionMeta(file);
	const workspace = meta?.repository ?? (meta?.workspacePath ? getRepoNameFromWorkspacePath(meta.workspacePath) : undefined);
	let inputTokens = 0, outputTokens = 0, cachedTokens = 0;
	for (const usage of Object.values(data.modelUsage)) {
		inputTokens += usage.inputTokens;
		outputTokens += usage.outputTokens;
		cachedTokens += usage.cachedReadTokens ?? 0;
	}
	return {
		title: resolveSessionDisplayTitle(meta?.title, analysis.firstUserPrompt),
		filePath: file,
		interactions: data.interactions,
		toolCalls: analysis.toolCalls.total,
		inputTokens,
		outputTokens,
		thinkingTokens: data.thinkingTokens ?? 0,
		cachedTokens,
		totalTokens: data.tokens,
		estimatedCost: calculateEstimatedCost(data.modelUsage, modelPricing),
		editor: data.editorSource,
		models: collectSessionModelIds(data.modelUsage, analysis.modelEfficiency),
		// The same activity time the period buckets use, so a WAL-backed session
		// counted in today's totals is also shown, and bucketed, as active today.
		lastActivity: activeAt.toISOString(),
		...(workspace ? { workspace } : {}),
		...(countSessionSubAgentCalls(analysis) > 0 ? { subAgentCalls: countSessionSubAgentCalls(analysis) } : {}),
		...(analysis.sessionDuration?.totalDurationMs !== undefined ? { durationMs: analysis.sessionDuration.totalDurationMs } : {}),
		...(analysis.sessionDuration?.activeDurationMs !== undefined ? { activeDurationMs: analysis.sessionDuration.activeDurationMs } : {}),
	};
}

/**
 * Session rows for a Recent Sessions look-back that `calculateUsageAnalysisStats` does not bucket
 * (it keeps last 7 days, last 30 days and the current month): every session whose events end on or
 * after the start of `period`, most interactions first, selected by the same rule as the buckets.
 * The extension answers its `loadRecentSessions` request with the same rows.
 */
export async function calculateRecentSessionSummaries(
	sessionFiles: string[], period: ChartTimeWindow, now: Date = new Date(),
	options: Pick<UsageAnalysisOptions, 'loadCopilotProjectSources'> = {},
): Promise<TodaySessionSummary[]> {
	const start = getTimeWindowStartDate(period, now);
	if (!start) { return []; }
	const startKey = getTimeWindowStartDayKey(period, now);
	const items: RecentSessionBucketItem<TodaySessionSummary>[] = [];
	// Project sessions (Copilot app, Claude Code, Vibe coordinators) show only the look-back's slice, as in the other buckets.
	const projectSources = await (options.loadCopilotProjectSources ?? (() => loadProjectSourcesFor(sessionFiles)))();
	const projectSessionsById = new Map<string, AnalysedProjectSession>();
	for (const file of sessionFiles) {
		try {
			const stats = await statSessionFile(file);
			const activity = createSessionActivityLookup(file);
			const activeAt = await sessionActivityTime(activity, stats.mtime);
			if (activeAt < start) { continue; }
			const version = await sessionVersion(file, stats, () => activity.lastActivity());
			const { analysis } = await analyzeSessionUsageShared(file, version);
			const data = await processSessionFileAtVersion(file, false, version);
			if (!data || data.interactions <= 0) { continue; }
			const dayKey = lastActiveDayKey(Object.keys(activityDays(data))) ?? toLocalDayKey(activeAt);
			if (dayKey < startKey) { continue; }
			const projectRow = projectLookbackRow({ file, data, analysis, lastActivity: activeAt.toISOString() }, startKey, projectSources, projectSessionsById, modelPricing);
			if (projectRow === null) { continue; }
			const value = projectRow ?? await buildSessionListSummary(file, data, analysis, activeAt);
			items.push({ activityKey: dayKey, interactions: value.interactions, value });
		} catch {
			// Skip files that can't be processed
		}
	}
	return linkProjectLatestChildren(items.sort((a, b) => b.interactions - a.interactions).map(item => item.value), projectSources, projectSessionsById);
}

/** Options for calculateUsageAnalysisStats. */
export interface UsageAnalysisOptions {
	/**
	 * Also cluster the analysed sessions' first prompts into a repeated-task
	 * (Skill Suggestions) report. Off by default: the report carries prompt text.
	 */
	includeRepeatedTasks?: boolean;
	/**
	 * Scheduled-task data: session UUID → GitHub Copilot automation name (so automation
	 * runs are reported as scheduled tasks), and both apps' scheduled-task inventory.
	 * Defaults to reading ~/.copilot/data.db and the Claude desktop app's data; tests pass a stub.
	 */
	loadScheduledTaskSources?: () => Promise<ScheduledTaskSources>;
	/**
	 * GitHub Copilot app Projects (session memberships and records) from ~/.copilot/data.db, plus
	 * Claude Code projects from the Claude desktop app's session metadata.
	 * Project sessions are counted per period from their daily attribution; tests pass a stub.
	 */
	loadCopilotProjectSources?: () => Promise<CopilotProjectSources>;
}

/**
 * Calculate usage analysis stats for fluency scoring.
 * This is a simplified version that uses the shared usageAnalysis module.
 */
export async function calculateUsageAnalysisStats(sessionFiles: string[], options: UsageAnalysisOptions = {}): Promise<UsageAnalysisStats> {
	const now = new Date();
	// Windows are decided by the day keys of a session's own events (the one rule every view uses,
	// src/sessionCounting.ts), not by its file mtime: a file touched recently that only holds old
	// events is not recent activity.
	const todayKey = toLocalDayKey(now);
	const last30DaysKey = sharedLast30DaysStartKey(now);
	const monthKey = toLocalDayKey(new Date(now.getFullYear(), now.getMonth(), 1));
	const lastMonthKey = toLocalDayKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
	const cutoffStart = recentAnalysisCutoff(now);

	const todayPeriod = createEmptyUsageAnalysisPeriod();
	const last30DaysPeriod = createEmptyUsageAnalysisPeriod();
	const monthPeriod = createEmptyUsageAnalysisPeriod();
	const lastMonthPeriod = createEmptyUsageAnalysisPeriod();
	const toolCallsByEditor = new Map<string, Map<string, number>>();
	const todaySessions: TodaySessionSummary[] = [];
	const recentSessionItems: RecentSessionBucketItem<TodaySessionSummary>[] = [];
	const repeatedTaskSources: RepeatedTaskSessionSource[] = [];
	// Sessions active in the last-30-days window, as multi-agent candidate rows (file + day key).
	const multiAgentRows: { sessionFile: string; dayKey: string }[] = [];
	// Day keys of sessions classified as Delegation in the window (for the daily Agentic trend).
	const delegationDayKeys: string[] = [];
	let agenticDailyTrend: AgenticTrendPoint[] | undefined;
	// GitHub Copilot automation runs, so scheduled runs are reported as scheduled tasks, not suggestions.
	const { automationRuns, definitions: scheduledTaskDefinitions } = options.includeRepeatedTasks
		? await (options.loadScheduledTaskSources ?? loadScheduledTaskSources)()
		: { automationRuns: new Map<string, string>(), definitions: [] };
	// data.db is only read when a Copilot CLI session is in the set, the Claude desktop app's session
	// metadata only when a Claude Code transcript is, Vibe coordinators only when a Vibe
	// unified-store session is: only those can be project sessions.
	const projectSources = await (options.loadCopilotProjectSources ?? (() => loadProjectSourcesFor(sessionFiles)))();
	const projectStats: CliProjectStats = {
		sources: projectSources,
		sessionsById: new Map(),
		periods: {
			today: { period: todayPeriod, window: { startKey: todayKey, endKey: todayKey } },
			last30Days: { period: last30DaysPeriod, window: { startKey: last30DaysKey } },
			month: { period: monthPeriod, window: { startKey: monthKey } },
			lastMonth: { period: lastMonthPeriod, window: { startKey: lastMonthKey, endKey: toLocalDayKey(new Date(now.getFullYear(), now.getMonth(), 0)) } },
		},
		todaySessions, recentSessionItems, multiAgentRows, delegationDayKeys, toolCallsByEditor,
	};

	for (const file of sessionFiles) {
		try {
			const stats = await statSessionFile(file);
			const modified = stats.mtime;

			// The session's own activity time. A DB-backed session's file mtime can lag its real
			// activity (writes still in the SQLite WAL), so when the mtime alone says "older than
			// the window" the adapter's last-activity time is asked — the rule the Chart/Efficiency
			// view walk uses too (isSessionActiveSince), so the Efficiency view combines the same
			// sessions from both. The lookup reads the adapter at most once per session and is
			// reused below; regular files are decided by their mtime with no lookup.
			const activity = createSessionActivityLookup(file);
			const activeAt = await sessionActivityTime(activity, modified);
			if (activeAt < cutoffStart) { continue; }

			// Shared with the view enrichment, so `cli all` and the desktop Efficiency build do not
			// analyze each recent session twice.
			const version = await sessionVersion(file, stats, () => activity.lastActivity());
			const { analysis } = await analyzeSessionUsageShared(file, version, undefined, options.includeRepeatedTasks);
			const repeatedTaskSource = options.includeRepeatedTasks
				? await addRepeatedTaskSource(repeatedTaskSources, activity, analysis, stats.mtimeMs, cutoffStart, automationRuns)
				: undefined;
			// Period stats bucket by the same activity time.
			let sessionSummary: TodaySessionSummary | undefined;
			// At the session's own version: a DB-backed session admitted by its fresh adapter
			// activity must not be summarised from a base parse the WAL has left stale.
			const data = await processSessionFileAtVersion(file, false, version);
			// The day the session's events end on; a session with no dated events falls back to its activity time.
			const dayKey = lastActiveDayKey(data ? Object.keys(activityDays(data)) : []) ?? toLocalDayKey(activeAt);
			if (repeatedTaskSource) {
				// So a failed scheduled run can show what its session cost. Scheduled runs are parsed
				// even when older than the 30-day stats window: there are few of them.
				const runData = data;
				if (runData) {
					repeatedTaskSource.tokens = runData.tokens;
					// Exact Copilot billing when the session has it, like every other cost of the same session.
					repeatedTaskSource.costUsd = runData.copilotNanoAiu > 0 ? runData.copilotNanoAiu * NANO_AIU_TO_DOLLARS : calculateEstimatedCost(runData.modelUsage, modelPricing);
					repeatedTaskSource.activeDays = Object.values(runData.dailyFractions).filter(f => f > 0).length;
					repeatedTaskSource.compactions = runData.compactionCount ?? 0;
				}
			}
			// A Copilot app Project session (coordinator or child) lives for weeks: count each period
			// only its own days, so one project does not put its whole life under "Today".
			if (data && addProjectSessionToStats({ file, data, analysis, dayKey, lastActivity: activeAt.toISOString(), editor: getEditorSourceFromPath(file) }, projectStats, modelPricing)) {
				continue;
			}
			if (data && data.interactions > 0) {
				sessionSummary = await buildSessionListSummary(file, data, analysis, activeAt);
				recentSessionItems.push({
					activityKey: dayKey,
					interactions: data.interactions,
					value: sessionSummary,
				});
			}

			const editor = getEditorSourceFromPath(file);
			// A file without tokens or interactions is not a session, anywhere (src/sessionCounting.ts).
			if (!data || !sessionContributesToTotals({ tokens: effectiveTokens(data), interactions: data.interactions, file })) { continue; }
			// A sub-agent transcript adds its usage to the period but is folded into its parent session.
			const countsAsSession = sessionCountsAsSession({ tokens: effectiveTokens(data), interactions: data.interactions, file });
			const taskAttribution = resolveSessionTaskAttribution(analysis);
			const taskCostInput = {
				tokens: effectiveTokens(data), modelUsage: data.modelUsage,
				taskCategory: taskAttribution.taskCategory, taskCategoryShares: taskAttribution.taskCategoryShares,
				exactCostDollars: data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined,
				sessionWeight: countsAsSession ? 1 : 0,
			};
			if (dayKey >= last30DaysKey) {
				accumulateToolCallsByEditor(toolCallsByEditor, analysis, editor);
				mergeUsageAnalysis(last30DaysPeriod, analysis, editor);
				mergeTaskCategoryCost(last30DaysPeriod, taskCostInput, modelPricing);
				if (countsAsSession) { last30DaysPeriod.sessions++; }
				if (countsAsSession && taskAttribution.taskCategory === 'Delegation') {
					last30DaysPeriod.delegationSessions = (last30DaysPeriod.delegationSessions ?? 0) + 1;
					delegationDayKeys.push(dayKey);
				}
				if (countsAsSession) { multiAgentRows.push({ sessionFile: file, dayKey }); }
			}
			if (dayKey >= monthKey) {
				mergeUsageAnalysis(monthPeriod, analysis, editor);
				mergeTaskCategoryCost(monthPeriod, taskCostInput, modelPricing);
				if (countsAsSession) { monthPeriod.sessions++; }
			}
			if (dayKey === todayKey) {
				mergeUsageAnalysis(todayPeriod, analysis, editor);
				mergeTaskCategoryCost(todayPeriod, taskCostInput, modelPricing);
				if (countsAsSession) { todayPeriod.sessions++; }
				if (sessionSummary) { todaySessions.push(sessionSummary); }
			}
			if (dayKey >= lastMonthKey && dayKey < monthKey) {
				mergeUsageAnalysis(lastMonthPeriod, analysis, editor);
				mergeTaskCategoryCost(lastMonthPeriod, taskCostInput, modelPricing);
				if (countsAsSession) { lastMonthPeriod.sessions++; }
			}
		} catch {
			// Skip files that can't be processed
		}
	}

	await attachProjectLatestChildren(projectStats);

	// Multi-agent parent sessions for the last-30-days period plus the daily Agentic trend,
	// from the same shared MultiAgentSource list the extension uses (Hermes state.db, Vibe
	// meta.json). Optional enrichment — errors are suppressed.
	try {
		const sources = createMultiAgentSources(getDataAccessInstances());
		const candidates = await collectMultiAgentCandidates(sources, multiAgentRows);
		const parentCount = await countMultiAgentParents(candidates);
		if (parentCount > 0) { last30DaysPeriod.multiAgentParentSessions = parentCount; }
		const byDay = new Map<string, AgenticDayBucket>();
		await bucketMultiAgentParentsByDay(candidates, byDay);
		for (const dayKey of delegationDayKeys) {
			const bucket = byDay.get(dayKey) ?? { multiAgentParentSessions: 0, delegationSessions: 0 };
			bucket.delegationSessions++;
			byDay.set(dayKey, bucket);
		}
		if (byDay.size > 0) {
			agenticDailyTrend = [...byDay.entries()]
				.map(([date, v]) => ({ date, ...v }))
				.sort((a, b) => a.date.localeCompare(b.date));
		}
	} catch { /* optional enrichment — suppress */ }

	return {
		today: todayPeriod,
		last30Days: last30DaysPeriod,
		month: monthPeriod,
		lastMonth: lastMonthPeriod,
		toolCallsByEditor: toolCallsByEditorToRecord(toolCallsByEditor),
		lastUpdated: now,
		todaySessions: todaySessions.sort((a, b) => b.interactions - a.interactions),
		recentSessions: buildRecentSessionBuckets(recentSessionItems, now),
		...(agenticDailyTrend ? { agenticDailyTrend } : {}),
		...withCopilotProjects(buildCliCopilotProjectInsights(projectSources, projectStats.sessionsById, modelPricing, now, projectStats.childFiles)),
		...(options.includeRepeatedTasks ? { repeatedTasks: buildRepeatedTaskReport(repeatedTaskSources, { scheduledTaskDefinitions }) } : {}),
	};
}

function withCopilotProjects(copilotProjects: UsageAnalysisStats['copilotProjects']): Pick<UsageAnalysisStats, 'copilotProjects'> {
	return copilotProjects && copilotProjects.length > 0 ? { copilotProjects } : {};
}

/** Adapter lookups a SessionActivityLookup uses; injectable for tests. */
export interface SessionActivitySources {
	getLastActivity(file: string): Promise<Date | null>;
	getMeta(file: string): Promise<SessionMeta | null>;
	getBackingPath(file: string): string;
}

const defaultActivitySources: SessionActivitySources = {
	getLastActivity: getSessionLastActivity,
	getMeta: getSessionMeta,
	getBackingPath: getSessionBackingPath,
};

/** Memoized per-session adapter reads: each underlying lookup runs at most once. */
export interface SessionActivityLookup {
	readonly file: string;
	/** A DB-backed (virtual) session, stat'ed through a database shared with other sessions. */
	readonly isVirtual: boolean;
	meta(): Promise<SessionMeta | null>;
	/**
	 * The session's own last activity, for DB-backed (virtual) sessions only: the
	 * adapter's cheap `getLastActivity()`, else the metadata's `lastInteraction`.
	 * Null for regular files and when unknown; the file mtime is then the signal.
	 */
	lastActivity(): Promise<Date | null>;
}

export function createSessionActivityLookup(file: string, sources: SessionActivitySources = defaultActivitySources): SessionActivityLookup {
	let meta: Promise<SessionMeta | null> | undefined;
	let lastActivity: Promise<Date | null> | undefined;
	const isVirtual = sources.getBackingPath(file) !== file;
	const lookup: SessionActivityLookup = {
		file,
		isVirtual,
		meta: () => (meta ??= sources.getMeta(file)),
		lastActivity: () => (lastActivity ??= (async () => {
			// Regular files: the file mtime is the session's own; no adapter lookup needed.
			if (!isVirtual) { return null; }
			const cheap = await sources.getLastActivity(file);
			if (cheap) { return cheap; }
			const fromMeta = (await lookup.meta())?.lastInteraction;
			const parsed = fromMeta ? new Date(fromMeta) : null;
			return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
		})()),
	};
	return lookup;
}

/**
 * Session context for the repeated-task report, from the owning adapter when it has one.
 * DB-backed sessions share their database's mtime, so the adapter's per-session
 * last interaction (or last activity) is what places a session in the window.
 */
async function toRepeatedTaskSource(
	activity: SessionActivityLookup, firstUserPrompt: string, spawnedPromptKeys: readonly string[] | undefined,
	mtimeMs: number, automationRuns: ReadonlyMap<string, string>,
): Promise<RepeatedTaskSessionSource> {
	const meta = await activity.meta();
	const lastInteraction = meta?.lastInteraction ?? (await activity.lastActivity())?.toISOString() ?? null;
	return {
		file: activity.file,
		firstUserPrompt,
		spawnedPromptKeys,
		title: meta?.title ?? null,
		lastInteraction,
		mtime: mtimeMs,
		repository: meta?.repository ?? null,
		editor: getEditorSourceFromPath(activity.file),
		copilotAutomation: automationRunName(activity.file, automationRuns),
	};
}

/** Scheduled-task data the repeated-task report needs; see UsageAnalysisOptions.loadScheduledTaskSources. */
export interface ScheduledTaskSources {
	automationRuns: Map<string, string>;
	definitions: ScheduledTaskDefinition[];
}

/** Copilot automations and runs from ~/.copilot/data.db plus Claude desktop scheduled tasks; empty parts when an app is not installed. */
async function loadScheduledTaskSources(): Promise<ScheduledTaskSources> {
	const claude = await readClaudeScheduledTasks().catch(() => []);
	const dbPath = getCopilotAppDataDbPath();
	if (!fs.existsSync(dbPath)) { return { automationRuns: new Map(), definitions: claude }; }
	const access = new CopilotAutomationRunsAccess(dbPath);
	try {
		return { automationRuns: await access.getAutomationRuns(), definitions: [...claude, ...await access.getAutomations()] };
	} catch {
		return { automationRuns: new Map(), definitions: claude };
	} finally {
		access.dispose();
	}
}

/** Add a session with a first prompt to the repeated-task sources (and return it) when its own activity is in the window. */
async function addRepeatedTaskSource(
	sources: RepeatedTaskSessionSource[], activity: SessionActivityLookup,
	analysis: Pick<SessionUsageAnalysis, 'firstUserPrompt' | 'spawnedSessionPromptKeys'>, mtimeMs: number, cutoff: Date, automationRuns: ReadonlyMap<string, string>,
): Promise<RepeatedTaskSessionSource | undefined> {
	if (!analysis.firstUserPrompt) { return undefined; }
	const source = await toRepeatedTaskSource(activity, analysis.firstUserPrompt, analysis.spawnedSessionPromptKeys, mtimeMs, automationRuns);
	if (repeatedTaskActivityMs(source) < cutoff.getTime()) { return undefined; }
	sources.push(source);
	return source;
}

/**
 * Whether a session was active on or after `cutoff`: by its file mtime, or by the
 * adapter's per-session last activity when the file mtime is stale.
 */
export function isActiveSince(fileMtime: Date, sessionLastActivity: Date | null, cutoff: Date): boolean {
	return fileMtime >= cutoff || (sessionLastActivity !== null && sessionLastActivity >= cutoff);
}

/**
 * A repeated-task source's own activity time in epoch ms: its last interaction
 * when known and parseable, otherwise the file mtime.
 */
export function repeatedTaskActivityMs(source: Pick<RepeatedTaskSessionSource, 'lastInteraction' | 'mtime'>): number {
	const parsed = source.lastInteraction ? Date.parse(source.lastInteraction) : NaN;
	return Number.isNaN(parsed) ? source.mtime : parsed;
}

/** Thrown by {@link calculateViewStats} when its caller cancelled the walk. */
export class ViewStatsCancelledError extends Error {
	constructor() {
		super('View stats walk cancelled');
		this.name = 'ViewStatsCancelledError';
	}
}

/**
 * The Chart and Efficiency views' session-derived inputs, from **one** walk over the files.
 *
 * Both need every session's enriched parse (processSessionFileForViews). Walking twice would
 * parse and analyze each cold session twice — the session cache cannot be relied on to absorb
 * that, since it holds a bounded number of entries and has no in-flight de-duplication.
 *
 * `isCancelled` lets a long-lived host stop the walk when nobody is waiting for it any more
 * (for example when its data was replaced): once it returns true the remaining
 * files are skipped and the walk throws {@link ViewStatsCancelledError} instead of returning a
 * partial result, so nothing incomplete is cached.
 *
 * `enrichSince` bounds the enrichment as {@link DailyStatsOptions.enrichSince} does for the
 * Chart: older sessions take the lean parse. Pass {@link efficiencyEnrichCutoff} (or earlier),
 * so every session inside the `weeksBack` behaviour window is still enriched. Unlike the Chart
 * walk, an older session also drops any view attributes an earlier, wider run left in the
 * session cache: the Efficiency ratios divide a day's cost by its measured lines and turns, so
 * a day where only some sessions happen to be measured would read as better than it was.
 */
export async function calculateViewStats(sessionFiles: string[], verbose = false, weeksBack = EFFICIENCY_BEHAVIOR_WEEKS, options: { isCancelled?: () => boolean; enrichSince?: Date } = {}): Promise<{
	dailyStats: DailyTokenStats[];
	efficiencySessionInputs: EfficiencySessionInput[];
}> {
	// Latched: once any check sees cancellation, the walk stays cancelled. The caller's predicate
	// can flip back (the user returns to Chart before the walk ends), and files skipped while it
	// was true must not be returned — or cached — as a complete history.
	let cancelled = false;
	const isCancelled = () => (cancelled ||= options.isCancelled?.() ?? false);
	if (isCancelled()) { throw new ViewStatsCancelledError(); }
	const walkCache = createSessionAttributesCache();
	const sessions = await runWithConcurrency(sessionFiles, async (file) => (isCancelled() ? null : processSessionFileWithinWindow(file, verbose, options.enrichSince, walkCache, true)));
	if (isCancelled()) { throw new ViewStatsCancelledError(); }
	return {
		dailyStats: dailyStatsFromSessions(sessions),
		efficiencySessionInputs: efficiencyInputsFromSessions(sessions, weeksBack),
	};
}

/**
 * Days covered by the widest window the Efficiency view's Models and Compare tabs offer
 * ("Last 90 days", resolveModelCompareWindow's `last90`).
 */
export const EFFICIENCY_COMPARE_MAX_DAYS = 90;

/**
 * Start of the window the bounded Efficiency walk enriches: local midnight at the start of the
 * `weeksBack` behaviour window ({@link calculateViewStats} keeps session inputs from that day)
 * or of the Models/Compare tabs' 90-day window, whichever is earlier. Enriching only sessions
 * active since then leaves the default 12-week trends, month-vs-month, attribution and every
 * model/editor comparison window complete; older days keep exact tokens, cost and sessions
 * (for the 6-month and 1-year ranges) but carry no behaviour signals (lines, retries, apply
 * rate, per-model efficiency).
 */
export function efficiencyEnrichCutoff(now: Date = new Date(), weeksBack = EFFICIENCY_BEHAVIOR_WEEKS): Date {
	return new Date(now.getFullYear(), now.getMonth(), now.getDate() - Math.max(weeksBack * 7, EFFICIENCY_COMPARE_MAX_DAYS));
}

/**
 * Start of the window Usage Analysis analyzes: the start of last month or 30 days ago,
 * whichever is earlier.
 */
export function recentAnalysisCutoff(now: Date = new Date()): Date {
	const last30DaysStart = getTimeWindowStartDate('last30', now)!;
	const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
	return lastMonthStart < last30DaysStart ? lastMonthStart : last30DaysStart;
}

export interface DailyStatsOptions {
	/**
	 * Only sessions modified since this date get the view enrichment (task category, lines of
	 * code, efficiency signals); older ones use the lean parse, whose tokens, models and editors
	 * are still exact, plus a repository lookup. Omit it to enrich the whole history.
	 *
	 * The enrichment costs a usage-analysis pass per session, and
	 * the session cache is bounded, so on a large history a full walk repeats on every new
	 * process. Hosts that wait on a CLI command with a timeout (`all --json` for Visual
	 * Studio) pass {@link recentAnalysisCutoff}: those sessions are analyzed for Usage
	 * Analysis anyway, and the analysis is shared, so the extra cost is bounded.
	 */
	enrichSince?: Date;
}

/**
 * Process session files into per-day stats over the whole history, in the
 * `DailyTokenStats[]` shape the shared `buildChartData()` takes. Aggregation goes through
 * the shared `addSessionToDailyStats()` — see AGENTS.md, "CLI Must Reuse Shared Functions".
 * Use {@link calculateViewStats} when the Efficiency inputs are needed too.
 */
export async function calculateDailyStats(sessionFiles: string[], verbose = false, options: DailyStatsOptions = {}): Promise<DailyTokenStats[]> {
	const walkCache = createSessionAttributesCache();
	return dailyStatsFromSessions(await runWithConcurrency(sessionFiles, async (file) => processSessionFileWithinWindow(file, verbose, options.enrichSince, walkCache)));
}

/**
 * The lean parse plus the session's repository, so the "By Repository" split covers the whole
 * history (#3166) without the usage-analysis pass. The result is cached under the version
 * stat'ed before reading, and only when the session did not change meanwhile, as in
 * {@link processSessionFileForViews}. A failed lookup is not cached, so the next run retries it.
 */
async function processSessionFileWithRepository(filePath: string, verbose: boolean, walkCache: SessionAttributesCache): Promise<SessionData | null> {
	let before: SessionVersion | undefined;
	try { before = await sessionVersion(filePath, await statSessionFile(filePath)); } catch { /* processSessionFile reports the failure */ }
	const data = await processSessionFileAtVersion(filePath, verbose, before);
	if (!data || data.repositoryResolved || (data.viewAttributesResolved && data.viewActivityMs === before?.activityMs)) { return data; }
	const repository = await resolveSessionRepository(getEcosystems(), filePath, walkCache);
	if (repository === undefined) { return data; }
	const resolved: SessionData = { ...data, ...(repository ? { repository } : {}), repositoryResolved: true };
	try {
		const after = await sessionVersion(filePath, await statSessionFile(filePath));
		if (before && sameSessionVersion(before, after)) {
			const stamp = sessionCacheStamp(before);
			setCached(filePath, stamp.mtimeMs, stamp.size, resolved);
		}
	} catch {
		// Not cacheable (file vanished): still return the repository for this run.
	}
	return resolved;
}

/**
 * The view parse for a session modified since `enrichSince` (or always, without it), else the
 * lean parse plus its repository. That can come back from the session cache still carrying view
 * attributes from an earlier enrichment; `stripOlder` returns it without them (keeping the
 * repository), so what an out-of-window session contributes does not depend on which commands
 * ran before.
 */
async function processSessionFileWithinWindow(filePath: string, verbose: boolean, enrichSince: Date | undefined, walkCache: SessionAttributesCache, stripOlder = false): Promise<SessionData | null> {
	if (enrichSince) {
		let modified: Date | undefined;
		try { modified = (await statSessionFile(filePath)).mtime; } catch { /* processSessionFile reports it */ }
		if (!modified || !(await isSessionActiveSince(createSessionActivityLookup(filePath), modified, enrichSince))) {
			const lean = await processSessionFileWithRepository(filePath, verbose, walkCache);
			if (!lean || !stripOlder) { return lean; }
			return { ...withoutViewAttributes(lean), ...(lean.repository ? { repository: lean.repository } : {}) };
		}
	}
	return processSessionFileForViews(filePath, verbose, walkCache);
}

/**
 * A session's own last-activity time. A regular file's mtime is its own. A DB-backed (virtual)
 * session shares its database's mtime, which moves whenever any session in it changes (and may
 * lag its own writes in the SQLite WAL), so it is judged by its own adapter-reported activity —
 * the rule sessionActiveSince() documents — even when the database mtime is recent: otherwise
 * one write would admit and date every historical session in that database. Only when the
 * adapter reports nothing does the database mtime stand in, so such sessions still count as
 * they did before. One rule for Usage Analysis and the Chart/Efficiency view walk, so the
 * Efficiency view combines the same sessions from both.
 */
export async function sessionActivityTime(activity: Pick<SessionActivityLookup, 'lastActivity' | 'isVirtual'>, fileMtime: Date): Promise<Date> {
	if (!activity.isVirtual) { return fileMtime; }
	return (await activity.lastActivity()) ?? fileMtime;
}

/** Whether a session was active since `cutoff`, by {@link sessionActivityTime}; regular files need no lookup. */
export async function isSessionActiveSince(activity: Pick<SessionActivityLookup, 'lastActivity' | 'isVirtual'>, fileMtime: Date, cutoff: Date): Promise<boolean> {
	if (!activity.isVirtual) { return fileMtime >= cutoff; }
	return (await sessionActivityTime(activity, fileMtime)) >= cutoff;
}

/**
 * Pre-parse filter for windowed walks: false only when the session certainly had no activity
 * on or after `cutoff`, so skipping it cannot change the result. A regular file is judged by
 * its mtime (nothing in it can be newer). A DB-backed (virtual) session is judged by its own
 * adapter-reported activity, never by the database mtime: that moves with every other session
 * in the database and can lag its own writes in the WAL. A virtual session whose activity is
 * unknown, and any file that cannot be stat'ed (processSessionFile reports it), is kept.
 */
export async function mayHaveActivitySince(file: string, cutoff: Date, activity: Pick<SessionActivityLookup, 'lastActivity' | 'isVirtual'> = createSessionActivityLookup(file)): Promise<boolean> {
	if (activity.isVirtual) {
		const own = await activity.lastActivity();
		return own === null || own >= cutoff;
	}
	try {
		return (await statSessionFile(file)).mtime >= cutoff;
	} catch {
		return true;
	}
}

function dailyStatsFromSessions(sessions: Array<SessionData | null | undefined>): DailyTokenStats[] {
	const dailyStatsMap = new Map<string, DailyTokenStats>();
	for (const data of sessions) {
		if (!data || !sessionContributesToTotals({ tokens: data.tokens, interactions: data.interactions, file: data.file })) { continue; }
		const dailyBreakdown = exactDailyBreakdown(data);
		addSessionToDailyStats(dailyStatsMap, {
			editorType: data.editorSource,
			repository: data.repository,
			tokens: effectiveTokens(data),
			interactions: data.interactions,
			modelUsage: data.modelUsage,
			dailyFractions: data.dailyFractions,
			...(data.dailyInteractions ? { dailyInteractions: data.dailyInteractions } : {}),
			...dailyBreakdown,
			file: data.file,
			taskCategory: data.taskCategory,
			taskCategoryShares: data.taskCategoryShares,
			linesAdded: data.linesAdded,
			linesRemoved: data.linesRemoved,
			languageUsage: data.languageUsage,
		});
		addSessionEfficiencyToDailyStats(dailyStatsMap, {
			editorType: data.editorSource,
			modelUsage: data.modelUsage,
			dailyFractions: data.dailyFractions,
			linesAdded: data.linesAdded,
			linesRemoved: data.linesRemoved,
			usageAnalysis: data.usageAnalysis,
			copilotExactCostDollars: data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined,
			...(data.dailyInteractions ? { dailyInteractions: data.dailyInteractions } : {}),
			...dailyBreakdown,
		}, modelPricing);
	}
	return sortedDailyStats(dailyStatsMap);
}

/**
 * Per-session inputs for the Efficiency view's behaviour trends over the trailing
 * `weeksBack` weeks — the Node-side counterpart of the extension's
 * collectEfficiencySessionInputs(). Use {@link calculateViewStats} when the daily stats are
 * needed too, so the files are walked once.
 */
export async function calculateEfficiencySessionInputs(sessionFiles: string[], weeksBack = EFFICIENCY_BEHAVIOR_WEEKS): Promise<EfficiencySessionInput[]> {
	const walkCache = createSessionAttributesCache();
	return efficiencyInputsFromSessions(await runWithConcurrency(sessionFiles, async (file) => processSessionFileForViews(file, false, walkCache)), weeksBack);
}

function efficiencyInputsFromSessions(sessions: Array<SessionData | null | undefined>, weeksBack: number): EfficiencySessionInput[] {
	const now = new Date();
	const cutoffKey = toLocalDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - weeksBack * 7));
	const inputs: EfficiencySessionInput[] = [];
	for (const data of sessions) {
		if (!data || data.interactions === 0) { continue; }
		// The session's last active day, as the extension derives it from its daily rollups.
		const dayKey = activeSessionDays(data.dailyFractions).at(-1)?.[0] ?? toLocalDayKey(data.lastModified);
		if (dayKey < cutoffKey) { continue; }
		inputs.push(toEfficiencySessionInput(data, dayKey, data.editorSource));
	}
	return inputs;
}

/** Environmental impact constants export for use in commands */
export { ENVIRONMENTAL } from './constants';

/** Model pricing data export */
export { modelPricing, tokenEstimators, toolNameMap };

/** Cache lifecycle — re-export for use in commands */
export { loadCache, saveCache, saveCacheOnSignals, disableCache, getCacheStats } from './cliCache';
