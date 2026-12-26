import { app, BrowserWindow, Tray, Menu, clipboard, ipcMain, nativeTheme, protocol, shell, utilityProcess, Notification } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { buildDiagnosticReport, buildPanelHtml as buildPanelPage, buildPanelUpdate as buildPanelUpdatePayload, computeFluencyScore, evaluateHostInsights, teamServerDiagnostics, sessionEditorName, VSCODE_THEME_VARS, PANEL_ASSET_PREFIX, type PanelHost, type PanelDataSource, type PanelId } from './panelPage';
import { canPushPanelUpdate, panelPageUrl } from './panelUpdate';
import { readPanelSnapshot, serializePanelSnapshot, writePanelSnapshot } from './panelSnapshot';
import { panelReadiness, slotStateOf, type DataSlot, type PanelReadiness } from './panelReadiness';
import { handlePanelWindowOpen, openExternalIfAllowed, shouldBlockPanelNavigation } from './navigationPolicy';
import { checkLocalPath, checkOpenFilePath, checkOpenFilePaths, collectConfigFilePaths, isFromWindowMainFrame, parseCopyText, parseInsightAction, parseRecentSessionsPeriod, parseWebviewMessage, type RecentSessionsPeriod } from './ipcGuards';
import { readHostState, sanitizeDetailsSortSettings, sanitizeSessionColumnSettings, withDismissedTip, writeHostState, type HostState } from './hostState';
import { canDeliverUsageTabImmediately, insightCommandTarget, usageTabMessage } from './insightCommands';
import { countUnknownToolNotificationLaunch, shouldShowUnknownToolNotification, UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT, UNKNOWN_TOOLS_SECTION_ANCHOR } from './unknownToolNotifications';
import { createUnknownToolNotifier } from './unknownToolNotifier';
import { getUnknownToolNames } from '../../src/utils/toolUtils';
import toolNamesData from '../../src/toolNames.json';
import { SHARE_TEXT, parsePngDataUrl, saveShareCard, shareUrlFor } from './shareCard';
import { applyInsightAction } from '../../src/insightsEngine';
import { checkForUpdates, getUpdateState, installUpdate, startUpdateChecks } from './updater';
import { buildAboutPageHtml } from './aboutPage';
import { getAboutSnapshot, pushAboutUpdateState, registerAboutIpc } from './aboutIpc';
import { DesktopTeamServerSync, isGitHubSignInConfigured, type TeamServerStatus } from './teamServer';
import { buildTeamServerPageHtml } from './teamServerPage';
import { DISPLAY_SETTING_KEYS, readDisplaySettings, writeDisplaySettings, type DisplaySettings } from './displaySettings';
import { statusBarMessage } from './statusBar';
import { buildTrayStatus } from './trayStatus';
import {
    discoverSessionFiles,
    calculateDetailedStats,
    buildChartPayload,
    buildEfficiencyPayload,
    getSessionBackingPath,
    importExtensionSessionCache,
    loadCache,
    saveCache,
} from '../../cli/src/helpers';
import { JobCancelledError, createJobQueue, type JobChild, type JobName, type JobRequest, type JobResults } from './jobProtocol';
import { REPO_HEATMAP_CACHE_FILE } from './repoHeatmapJob';
import { startEventLoopMonitor, type EventLoopMonitor } from '../../src/utils/eventLoopMonitor';
import { createBusyTracker } from '../../src/utils/busyTracker';
import { CLICK_LATENCY_LOG_THRESHOLD_MS, clickLatencyMs, createResponsivenessStats, formatStall, parseInputDelayReport, parseInputObserverStatus } from './responsiveness';
import { setCopilotCliOtelLogger, setCopilotCliOtelSnapshotPath } from '../../src/copilotCliOtel';
import { getExtensionOtelIndexSnapshotPaths, type ExtensionStorageEnv } from '../../src/extensionSessionCache';
import * as os from 'os';
import type { DailyTokenStats, DetailedStats, TodaySessionSummary, UsageAnalysisStats, WorkspaceCustomizationMatrix } from '../../src/types';
import type { EfficiencySessionInput } from '../../src/efficiencyAnalysis';
import { getEnvironmentalMethodologySourceUrl } from '../../src/environmentalImpact';
import { toLocalDayKey } from '../../src/utils/dayKeys';
import {
    getLoadingHtmlCssBase,
    getLoadingHtmlCssSteps,
    getLoadingHtmlBody,
} from '../../src/loadingHtml';
import { getEditorIconByName } from '../../src/editorIcons';
import { resolvedLocale } from '../../cli/src/l10n';
import { beginMachineParse } from '../../src/machineParseLock';
import type { LockOwner } from '../../src/fileLock';

const showUnknownToolNotification = createUnknownToolNotifier({
    isSupported: () => Notification.isSupported(),
    create: options => new Notification(options),
});

// In dev mode use a local userData directory so cache files never conflict
// between hot-reload restarts (the default %APPDATA%\Electron is shared with
// all Electron dev apps and gets locked by the dying old process).
if (!app.isPackaged) {
    app.setPath('userData', path.join(__dirname, '..', '.dev-profile'));
}

// Register the app:// scheme as privileged BEFORE app is ready
protocol.registerSchemesAsPrivileged([
    {
        scheme: 'app',
        privileges: { secure: true, standard: true, supportFetchAPI: true, corsEnabled: false },
    },
]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------


// Mirrors build.appId in package.json. Used as the Windows AppUserModelID so the
// OS associates the taskbar button (and its icon) with this app rather than the
// generic electron.exe identity it would otherwise inherit when run unpackaged.
const APP_ID = 'com.rajbos.ai-engineering-fluency';
// Prefix of this process's identities in the machine-wide parse lock; each parse turn gets its own
// id, so a stats load and a refresh overlapping in this process take turns like two hosts would.
const PARSE_LOCK_ID_PREFIX = `desktop-${process.pid}-${randomBytes(6).toString('hex')}`;
let parseTurnCounter = 0;

/**
 * Run a full session parse inside a machine-wide parse turn shared with VS Code stable/Insiders
 * (src/machineParseLock.ts): wait briefly for a host already parsing the same session files instead
 * of competing with it, and report progress so a hung parse here is taken over by them. The desktop
 * fills its own cli-cache.json (a different format from the VS Code snapshot); its first parse is
 * seeded from the extension's snapshot by importExtensionCacheOnce(), converted on import.
 */
async function inMachineParseTurn<T>(parse: (noteProgress: () => void) => Promise<T>): Promise<T> {
    const owner: LockOwner = { id: `${PARSE_LOCK_ID_PREFIX}-${++parseTurnCounter}`, pid: process.pid, host: 'desktop' };
    const turn = await beginMachineParse(owner, { log: (m) => console.log(`[parse-lock] ${m}`) });
    try {
        return await parse(() => turn.noteProgress());
    } finally {
        await turn.end();
    }
}

// What the main process was busy with, and the responsiveness numbers the Diagnostics report shows
// (see responsiveness.ts). A stall is logged with the work that was running while it happened.
const busy = createBusyTracker();
const responsiveness = createResponsivenessStats();
let eventLoopMonitor: EventLoopMonitor | undefined;

/** Starts logging main-process event-loop stalls, tagged with the work running during each. */
function startResponsivenessMonitor(): void {
    eventLoopMonitor = startEventLoopMonitor({
        onStall: (report) => {
            const at = Date.now();
            const stall = { ...report, at, busy: busy.labelsDuring(at - report.windowMs, at) };
            responsiveness.recordStall(stall);
            console.warn(`[responsiveness] main process stalled: ${formatStall(stall)} — clicks were delayed by up to that long`);
        },
    });
}

let mainWindow: BrowserWindow | null = null;
let aboutWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let currentPanel: PanelId = 'details';
let pendingUsageNavigation: { tab: string; anchor?: string } | undefined;
let usagePageReady = false;
let cachedStats: DetailedStats | null = null;
let cachedSessionFiles: string[] | null = null;
let cachedUsageStats: UsageAnalysisStats | null = null;
// Customization matrix for the fluency score; `undefined` is a valid result (no recent workspaces).
let cachedCustomizationMatrix: { value: WorkspaceCustomizationMatrix | undefined } | null = null;
let cachedChartPayload: object | null = null;
// Session-derived inputs behind both the Chart and Efficiency payloads, from one session walk.
let cachedViewStats: ViewStats | null = null;
let cachedEfficiencyPayload: object | null = null;
// Work Items and Repository Heatmap data, built in the job worker. Not held across a refresh: their
// views have no "still loading" banner, so a panel opened after one rebuilds behind the loader.
let cachedWorkItemsPayload: object | null = null;
let cachedRepoHeatmapPayload: object | null = null;
// The last complete whole-history results, kept when a refresh clears the caches above. A panel
// opened while they are rebuilt shows these at once under the "still loading" banner, like the
// VS Code extension, instead of the full-screen loader (panelReadiness.ts). A launch starts from
// the ones saved by the last run (panelSnapshot.ts). The day-scoped ones are dropped on a new day.
let heldStats: DetailedStats | null = null;
let heldUsageStats: UsageAnalysisStats | null = null;
let heldCustomizationMatrix: { value: WorkspaceCustomizationMatrix | undefined } | null = null;
let heldChartPayload: object | null = null;
let heldEfficiencyPayload: object | null = null;
// Set when a panel's data walk was stopped because the window was hidden to the tray;
// showing the window again resumes that navigation (behind the loading screen).
let resumePanelOnShow = false;
// Local day the cached stats, usage and chart data were computed for. All three
// have "today" / "this month" windows baked in, so a tray app left running
// overnight must rebuild them rather than keep showing yesterday as today.
let cachedDataDay = '';
let isRefreshing = false;
/** How often the background re-scan runs after the startup scan. */
const SCAN_INTERVAL_MS = 5 * 60 * 1000;
let scanTimer: NodeJS.Timeout | undefined;
// Bumped whenever a refresh replaces the session-file list. A computation that
// started against an older list must not cache its result over the newer data.
let dataGeneration = 0;

// ---------------------------------------------------------------------------
// Static asset path
// ---------------------------------------------------------------------------

/** Directory from which the IIFE webview bundles are served. */
function getWebviewDir(): string {
    return path.join(__dirname, 'webview');
}

/** Resolve the app icon, preferring the dist-bundled icon then falling back to source assets. */
function resolveAppIcon(): string {
    const candidates = [
        // Bundled into dist/ by esbuild — the only path that exists in a packaged build.
        path.join(__dirname, 'tray-icon.png'),
        // Dev fallbacks: the generated source asset, then the extension's robot icon.
        path.join(__dirname, '..', 'assets', 'tray-icon.png'),
        path.join(__dirname, '..', '..', 'vscode-extension', 'media', 'robot-icon.png'),
    ];
    return candidates.find(fs.existsSync) ?? candidates[candidates.length - 1];
}

/** The higher-resolution logo used by the About window, bundled beside the tray icon. */
function resolveAboutIcon(): string {
    const candidates = [
        path.join(__dirname, 'about-logo.png'),
        path.join(__dirname, '..', 'assets', 'icon.png'),
        resolveAppIcon(),
    ];
    return candidates.find(fs.existsSync) ?? resolveAppIcon();
}

// ---------------------------------------------------------------------------
// Stats loading
// ---------------------------------------------------------------------------

// Computations currently running, by name. These walk the whole session history,
// so a second caller (opening Usage Analysis while startup is still pre-warming it, or
// reloading a view) must join the run in progress instead of starting another.
const inFlight = new Map<string, Promise<unknown>>();

function shareInFlight<T>(name: string, run: () => Promise<T>): Promise<T> {
    // Keyed by data generation as well as name: a reader that starts after a
    // refresh has committed must not join a promise from before it, which may
    // already hold the old result and be waiting only for its cleanup to run.
    const key = `${name}:${dataGeneration}`;
    const running = inFlight.get(key) as Promise<T> | undefined;
    if (running) { return running; }
    const started = run().finally(() => { inFlight.delete(key); });
    inFlight.set(key, started);
    return started;
}

async function getSessionFiles(): Promise<string[]> {
    // Read the committed list first. Joining an in-flight discovery when a list
    // is already cached could hand back the list that promise was started for,
    // which a refresh may have replaced since.
    if (cachedSessionFiles) { return cachedSessionFiles; }
    return shareInFlight('sessionFiles', () => busy.track('discover session files', loadSessionFiles));
}

async function loadSessionFiles(): Promise<string[]> {
    while (!cachedSessionFiles) {
        const generation = dataGeneration;
        const files = await discoverSessionFiles();
        // A refresh that landed meanwhile already stored a newer list; keep that one.
        if (generation === dataGeneration && !cachedSessionFiles) { cachedSessionFiles = files; }
    }
    return cachedSessionFiles;
}

/**
 * Runs `compute` over the current session files and hands the result to `commit`,
 * retrying if a refresh replaced the file list while it was running.
 *
 * The generation check and `commit` run in the same synchronous step on purpose:
 * returning the result for the caller to cache would resume the caller a tick
 * later, and a refresh landing in that gap would have its newer data overwritten
 * by this older result.
 */
async function computeForCurrentFiles<T>(compute: (files: string[]) => Promise<T>, commit: (result: T) => void): Promise<void> {
    for (;;) {
        const generation = dataGeneration;
        const files = await getSessionFiles();
        // The list itself must be the committed one, not just the generation:
        // a refresh can commit while the list was being awaited.
        if (files !== cachedSessionFiles) { continue; }
        const result = await compute(files);
        if (generation === dataGeneration && files === cachedSessionFiles) {
            commit(result);
            return;
        }
    }
}

/** Post a progress message to the loading screen (bridged to window messages by the preload). */
function sendLoadingMessage(message: Record<string, unknown>): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('loading-message', message);
    }
}


/**
 * Map discovered session file paths to the editor pills shown by the loading
 * screen. Uses the CLI's detector first — the same labels that end up in the
 * desktop's stats tables — and falls back to the shared path detector for
 * editors the CLI mapping doesn't cover (e.g. Pi).
 */
function detectLoadingEditors(files: string[]): { icon: string; name: string }[] {
    const editorSet = new Set<string>();
    for (const file of files) {
        const editor = sessionEditorName(file);
        if (editor !== 'Unknown') { editorSet.add(editor); }
    }
    return [...editorSet].map(name => ({ icon: getEditorIconByName(name), name }));
}

/**
 * Drives the shared loading screen while session files are parsed. Mirrors the
 * extension's buildProgressCallback: a one-time 'parsing' step transition, then
 * progress ticks throttled to 500ms, then 'computing' once parsing finishes.
 * Editors ride along on every message so the pills pop in as parsing advances.
 */
function buildLoadingProgressCallback(editors: { icon: string; name: string }[]): (completed: number, total: number) => void {
    let parsingNotified = false;
    let lastSentMs = 0;
    return (completed, total) => {
        if (!parsingNotified) {
            parsingNotified = true;
            sendLoadingMessage({ command: 'loadingStep', step: 'parsing', total, editors });
        }
        const now = Date.now();
        if (now - lastSentMs >= 500 || completed === total) {
            lastSentMs = now;
            const percentage = Math.round((completed / total) * 100);
            sendLoadingMessage({ command: 'loadingProgress', completed, total, percentage, editors });
        }
        if (completed === total) {
            sendLoadingMessage({ command: 'loadingStep', step: 'computing' });
        }
    };
}

function getStats(): Promise<DetailedStats> {
    return shareInFlight('stats', () => busy.track('session stats', loadStats));
}

/** Where the VS Code extension keeps its files on this machine (read only; see below). */
function extensionStorageEnv(): ExtensionStorageEnv {
    return { platform: process.platform, homedir: os.homedir(), appData: process.env.APPDATA, xdgConfigHome: process.env.XDG_CONFIG_HOME };
}

let extensionCacheImport: Promise<void> | null = null;

/**
 * Once per process, before the first full parse: seed the session cache from what an installed
 * VS Code / VS Code Insiders copy of the extension already parsed (read only, entries checked
 * against each file's current mtime and size), so a first launch parses only what is new or
 * changed since. Later loads find those entries in the desktop's own cache.
 */
function importExtensionCacheOnce(files: string[]): Promise<void> {
    extensionCacheImport ??= (async () => {
        try {
            const result = await importExtensionSessionCache(files);
            for (const snapshot of result.snapshots) {
                console.log(`[cache-import] ${snapshot.path}: ${snapshot.used ? `${snapshot.entries} entries (cache v${snapshot.cacheVersion})` : `skipped, ${snapshot.reason}`}`);
            }
            console.log(`[cache-import] imported ${result.imported} of ${result.candidates} sessions (${result.stale} changed since, ${result.alreadyCached} already cached) in ${result.elapsedMs}ms`);
            if (result.imported > 0) { saveCache(); }
        } catch (err) {
            // Only an optimization: a failure means the sessions are parsed as before.
            console.warn('[cache-import] failed:', err);
        }
    })();
    return extensionCacheImport;
}

async function loadStats(): Promise<DetailedStats> {
    expireCachesOnDateChange();
    while (!cachedStats) {
        sendLoadingMessage({ command: 'loadingStep', step: 'discovering' });
        await computeForCurrentFiles(
            async files => {
                await importExtensionCacheOnce(files);
                const onProgress = buildLoadingProgressCallback(detectLoadingEditors(files));
                return inMachineParseTurn(noteProgress => calculateDetailedStats(files, (done, total) => {
                    noteProgress();
                    onProgress(done, total);
                }));
            },
            // A refresh may have stored fresher stats while this ran; prefer those.
            (stats) => { cachedStats ??= stats; refreshTrayStatus(); },
        );
    }
    return cachedStats;
}

function getUsageStats(): Promise<UsageAnalysisStats> {
    return shareInFlight('usage', loadUsageStats).then(stats => {
        countUnknownToolLaunch();
        // A later successful load retries after a failed or cancelled startup walk.
        void maybeShowUnknownToolsNotification(stats);
        return stats;
    });
}

async function loadUsageStats(): Promise<UsageAnalysisStats> {
    expireCachesOnDateChange();
    // Loops because a refresh can clear the cache again between the commit and
    // this function resuming; the next pass then computes against the new data.
    while (!cachedUsageStats) {
        await computeForCurrentFiles(
            // Runs in the job worker (jobWorker.ts), off this process.
            files => runJobInChild('usage-analysis', files),
            (usageStats) => { cachedUsageStats ??= usageStats; },
        );
    }
    return cachedUsageStats;
}

function getCustomizationMatrix(): Promise<WorkspaceCustomizationMatrix | undefined> {
    return shareInFlight('customization', loadCustomizationMatrix);
}

async function loadCustomizationMatrix(): Promise<WorkspaceCustomizationMatrix | undefined> {
    expireCachesOnDateChange();
    while (!cachedCustomizationMatrix) {
        await computeForCurrentFiles(
            files => runJobInChild('customization-matrix', files),
            (matrix) => { cachedCustomizationMatrix ??= matrix; },
        );
    }
    return cachedCustomizationMatrix.value;
}

/**
 * Chart payload, computed once and reused. Building it walks every session file,
 * which on a large history blocks the main process for a long time — doing that
 * on every open of the Chart view left the window black until it finished.
 */
function getChartPayload(): Promise<object> {
    return shareInFlight('chart', () => busy.track('chart payload', loadChartPayload));
}

async function loadChartPayload(): Promise<object> {
    expireCachesOnDateChange();
    while (!cachedChartPayload) {
        // Inputs are read inside the computation, so a refresh that lands meanwhile
        // fails its generation check and the payload is rebuilt from the new data.
        await computeForCurrentFiles(
            async () => buildChartPayload((await getViewStats()).dailyStats),
            (payload) => { cachedChartPayload ??= payload; },
        );
    }
    return cachedChartPayload;
}

type ViewStats = { dailyStats: DailyTokenStats[]; efficiencySessionInputs: EfficiencySessionInput[] };

/**
 * Full-history daily stats plus the Efficiency session inputs, built in one walk over the
 * session files and shared by the Chart and Efficiency payloads, so a cold Efficiency open
 * does not parse and analyze every session twice.
 */
function getViewStats(): Promise<ViewStats> {
    return shareInFlight('viewStats', loadViewStats);
}

/** Delay before the startup warm-up, so the app is fully responsive right after launch. */
const CHART_WARM_DELAY_MS = 30_000;

/**
 * Builds the Chart (and Efficiency) data in the background, like the VS Code extension does at
 * startup, so opening Chart does not sit behind "Building Activity Index". A panel opened
 * meanwhile joins this walk through shareInFlight. Failures are ignored: opening the panel
 * retries on demand behind the loading screen.
 */
async function warmChartData(): Promise<void> {
    if (cachedChartPayload !== null) { return; }
    try {
        // A Chart open waiting on this same walk loads its page itself once it finishes.
        await getChartPayload();
        // Persist the enriched sessions so the next launch's warm-up only parses what changed.
        await saveCache();
        await savePanelSnapshot();
    } catch { /* retried on demand */ }
}

/** Where the Copilot CLI OTel index snapshot lives (and the other hosts' snapshots a cold start may begin from). */
function otelSnapshotConfig(): { file: string; seedFrom: string[] } {
    return {
        file: path.join(app.getPath('userData'), 'copilot-cli-otel-index.json'),
        seedFrom: getExtensionOtelIndexSnapshotPaths(extensionStorageEnv()),
    };
}

/**
 * The heavy whole-history jobs (view stats, usage analysis, customization matrix) run one at a
 * time in a utility process (jobWorker.ts), so parsing thousands of sessions never blocks this
 * process, whichever panel is showing and whether or not the window is hidden.
 *
 * Each child works on the session cache file, not this process's memory: it is saved right before
 * the child starts, so the child begins from what this process already parsed, and reloaded after
 * it finishes, so the sessions the child parsed are not dropped by this process's next save. (An
 * entry this process parsed in between is simply parsed again later.) Jobs are serialised because
 * two children saving that file at once would drop each other's entries.
 */
const jobQueue = createJobQueue(
    () => utilityProcess.fork(path.join(__dirname, 'jobWorker.js'), [], { serviceName: 'Session jobs' }) as unknown as JobChild,
    {
        // track() runs its callback synchronously, so the save has finished before the child forks.
        beforeStart: () => { busy.track('session cache save', () => saveCache()).catch(() => { /* best effort */ }); },
        afterFinish: () => { busy.track('session cache reload', () => loadCache()).catch(() => { /* best effort */ }); },
    },
);

function runJobInChild<N extends JobName>(job: N, files: string[], extra: Pick<JobRequest, 'repoHeatmapCachePath'> = {}): Promise<JobResults[N]> {
    const otel = otelSnapshotConfig();
    return jobQueue.run({ type: 'run', job, files, otelSnapshotPath: otel.file, otelSeedPaths: otel.seedFrom, ...extra }).promise;
}

/** Stops every queued and running job: its data was replaced (a refresh) or the app is quitting. */
function cancelJobs(): void {
    jobQueue.cancelAll();
}

async function loadViewStats(): Promise<ViewStats> {
    expireCachesOnDateChange();
    while (!cachedViewStats) {
        await computeForCurrentFiles(
            // Runs in the job worker. A refresh that replaces the data this walk was computed
            // for cancels it (refreshStats), so the old walk does not keep going while
            // computeForCurrentFiles() retries; the cancellation also ends the retry loop for the
            // obsolete caller. Nothing partial is cached.
            files => runJobInChild('view-stats', files),
            (viewStats) => { cachedViewStats ??= viewStats; },
        );
    }
    return cachedViewStats;
}

/**
 * Efficiency payload, built by the same shared builder as the extension's
 * (src/efficiencyViewBuilder.ts). Its session inputs come from the same walk as the
 * Chart's daily stats; the usage analysis (a separate, recent-files pass) runs alongside.
 */
function getEfficiencyPayload(): Promise<object> {
    return shareInFlight('efficiency', () => busy.track('efficiency payload', loadEfficiencyPayload));
}

async function loadEfficiencyPayload(): Promise<object> {
    expireCachesOnDateChange();
    while (!cachedEfficiencyPayload) {
        await computeForCurrentFiles(
            async () => {
                const [viewStats, usage] = await Promise.all([getViewStats(), getUsageStats()]);
                return buildEfficiencyPayload({ dailyStats: viewStats.dailyStats, usage, sessionInputs: viewStats.efficiencySessionInputs });
            },
            (payload) => { cachedEfficiencyPayload ??= payload; },
        );
    }
    return cachedEfficiencyPayload;
}

/**
 * Work Items data: the last weeks' sessions grouped into pull requests, issues and branches by the
 * shared collector and view builder (src/workItemCollector.ts, src/workItemsViewBuilder.ts) the
 * CLI's `work-items` command and the extension use. Built in the job worker, off this process.
 */
function getWorkItemsPayload(): Promise<object> {
    return shareInFlight('workItems', () => busy.track('work items payload', loadWorkItemsPayload));
}

async function loadWorkItemsPayload(): Promise<object> {
    expireCachesOnDateChange();
    while (!cachedWorkItemsPayload) {
        await computeForCurrentFiles(
            files => runJobInChild('work-items', files),
            (payload) => { cachedWorkItemsPayload ??= payload; },
        );
    }
    return cachedWorkItemsPayload;
}

/**
 * Repository Heatmap data from the shared scan and builder (src/repoHeatmapCollector.ts,
 * src/repoHeatmapViewBuilder.ts) the extension's panel uses. The scan reads every session log, so it
 * runs in the job worker with a persistent per-session cache in userData: an unchanged log is not
 * read again, so only the first open is slow.
 */
function getRepoHeatmapPayload(): Promise<object> {
    return shareInFlight('repoHeatmap', () => busy.track('repository heatmap payload', loadRepoHeatmapPayload));
}

async function loadRepoHeatmapPayload(): Promise<object> {
    expireCachesOnDateChange();
    const repoHeatmapCachePath = path.join(app.getPath('userData'), REPO_HEATMAP_CACHE_FILE);
    while (!cachedRepoHeatmapPayload) {
        await computeForCurrentFiles(
            files => runJobInChild('repo-heatmap', files, { repoHeatmapCachePath }),
            (payload) => { cachedRepoHeatmapPayload ??= payload; },
        );
    }
    return cachedRepoHeatmapPayload;
}

/** Whether a panel can render straight away, i.e. without a long computation first. */
/**
 * Drops the day-scoped caches when the local date has changed since they were
 * built. Called before every read, so the next getter recomputes.
 */
function expireCachesOnDateChange(): void {
    const today = toLocalDayKey(new Date());
    if (cachedDataDay === today) { return; }
    if (cachedDataDay !== '') {
        // The Chart and Efficiency history stays valid on a new day: keep showing it while it is rebuilt.
        heldChartPayload = cachedChartPayload ?? heldChartPayload;
        heldEfficiencyPayload = cachedEfficiencyPayload ?? heldEfficiencyPayload;
        cachedStats = null;
        cachedUsageStats = null;
        cachedCustomizationMatrix = null;
        cachedChartPayload = null;
        cachedViewStats = null;
        cachedEfficiencyPayload = null;
        cachedWorkItemsPayload = null;
        cachedRepoHeatmapPayload = null;
        heldStats = null;
        heldUsageStats = null;
        heldCustomizationMatrix = null;
        refreshTrayStatus(); // yesterday's totals must not stay in the tray as today's
        // A calculation that started yesterday must not cache yesterday's
        // totals under today's day: make its generation check fail so it retries.
        dataGeneration++;
        cancelJobs();
    }
    cachedDataDay = today;
}

function dataSlotState(slot: DataSlot) {
    switch (slot) {
        case 'stats': return slotStateOf(cachedStats, heldStats);
        case 'sessionFiles': return slotStateOf(cachedSessionFiles, null);
        case 'usage': return slotStateOf(cachedUsageStats, heldUsageStats);
        case 'customization': return slotStateOf(cachedCustomizationMatrix, heldCustomizationMatrix);
        case 'chart': return slotStateOf(cachedChartPayload, heldChartPayload);
        case 'efficiency': return slotStateOf(cachedEfficiencyPayload, heldEfficiencyPayload);
        case 'workItems': return slotStateOf(cachedWorkItemsPayload, null);
        case 'repoHeatmap': return slotStateOf(cachedRepoHeatmapPayload, null);
    }
}

function getPanelReadiness(panel: PanelId): PanelReadiness {
    expireCachesOnDateChange();
    return panelReadiness(panel, dataSlotState);
}

/** Whether a panel can render straight away, on current or held data, i.e. without a long computation first. */
function isPanelDataReady(panel: PanelId): boolean {
    return getPanelReadiness(panel) !== 'none';
}

/** Whether the panel's page shows held data that is being rebuilt: its "still loading" banner is on. */
function isPanelProvisional(panel: PanelId): boolean {
    return getPanelReadiness(panel) === 'held';
}

/** Switches the open page's "still loading" banner (src/webview/shared/statsLoading.ts). */
function sendStatsLoading(win: BrowserWindow, loading: boolean): void {
    if (!win.isDestroyed()) { win.webContents.send('host-message', { command: 'statsLoading', loading }); }
}

/** Keeps the last complete whole-history results for the panels to show while a refresh rebuilds them. */
function holdPanelData(): void {
    heldStats = cachedStats ?? heldStats;
    heldUsageStats = cachedUsageStats ?? heldUsageStats;
    heldCustomizationMatrix = cachedCustomizationMatrix ?? heldCustomizationMatrix;
    heldChartPayload = cachedChartPayload ?? heldChartPayload;
    heldEfficiencyPayload = cachedEfficiencyPayload ?? heldEfficiencyPayload;
}

function panelSnapshotPath(): string { return path.join(app.getPath('userData'), 'panel-snapshot.json'); }

/** Starts this launch from the panel data the last run saved, so panels open on it instead of the loader. */
async function restorePanelSnapshot(): Promise<void> {
    const today = toLocalDayKey(new Date());
    const snapshot = await readPanelSnapshot(panelSnapshotPath(), { appVersion: app.getVersion(), today });
    if (!snapshot) { return; }
    cachedDataDay = today;
    heldStats = (snapshot.stats as DetailedStats | undefined) ?? null;
    heldUsageStats = (snapshot.usageStats as UsageAnalysisStats | undefined) ?? null;
    heldCustomizationMatrix = (snapshot.customizationMatrix as { value: WorkspaceCustomizationMatrix | undefined } | undefined) ?? null;
    heldChartPayload = snapshot.chartPayload ?? null;
    heldEfficiencyPayload = snapshot.efficiencyPayload ?? null;
}

let lastPanelSnapshotText = '';

/** Saves the last complete panel data for the next launch; skipped when nothing changed since the last save. */
async function savePanelSnapshot(): Promise<void> {
    if (!cachedDataDay) { return; }
    try {
        const text = serializePanelSnapshot(app.getVersion(), cachedDataDay, {
            stats: cachedStats ?? heldStats ?? undefined,
            usageStats: cachedUsageStats ?? heldUsageStats ?? undefined,
            customizationMatrix: cachedCustomizationMatrix ?? heldCustomizationMatrix ?? undefined,
            chartPayload: cachedChartPayload ?? heldChartPayload ?? undefined,
            efficiencyPayload: cachedEfficiencyPayload ?? heldEfficiencyPayload ?? undefined,
        });
        if (text === lastPanelSnapshotText) { return; }
        await writePanelSnapshot(panelSnapshotPath(), text);
        lastPanelSnapshotText = text;
    } catch (err) {
        // Only an optimization: the next launch then opens behind the loader as before.
        console.warn('[panel-snapshot] save failed:', err);
    }
}

/** The current value when there is one, else the held one, else computed now. */
function currentOrHeld<T>(current: T | null, held: T | null, compute: () => Promise<T>): Promise<T> {
    if (current === null && held !== null) { return Promise.resolve(held); }
    return compute();
}

/** Runs the computation a panel depends on, so the panel request itself returns quickly. */
async function loadPanelData(panel: PanelId): Promise<void> {
    switch (panel) {
        case 'details':
        case 'environmental':
            await getStats();
            break;
        case 'chart':
            await getChartPayload();
            break;
        case 'efficiency':
            await getEfficiencyPayload();
            break;
        case 'work-items':
            await getWorkItemsPayload();
            break;
        case 'repo-heatmap':
            await getRepoHeatmapPayload();
            break;
        case 'usage':
            await getUsageStats();
            break;
        case 'maturity':
            await Promise.all([getUsageStats(), getCustomizationMatrix()]);
            break;
        case 'diagnostics':
            await getSessionFiles();
            break;
        default:
            break;
    }
}

function refreshStats(): Promise<void> {
    return busy.track('background refresh', refreshStatsNow);
}

async function refreshStatsNow(): Promise<void> {
    if (isRefreshing) { return; }
    isRefreshing = true;
    try {
        const files = await discoverSessionFiles();
        const stats = await inMachineParseTurn(noteProgress => calculateDetailedStats(files, noteProgress));
        // Swap everything in one synchronous step, so no reader can pair the new
        // file list with stats, usage or chart data computed from the old one.
        dataGeneration++;
        cancelJobs(); // it was walking the old file list
        holdPanelData();
        cachedSessionFiles = files;
        cachedStats = stats;
        // The day these stats describe is the one their period boundaries were
        // built from, not the day the refresh finished — they can differ when a
        // refresh spans midnight, and the next read must then expire them.
        cachedDataDay = toLocalDayKey(stats.lastUpdated);
        cachedUsageStats = null; // reset so it recomputes on next access
        cachedCustomizationMatrix = null;
        cachedChartPayload = null;
        cachedViewStats = null;
        cachedEfficiencyPayload = null;
        cachedWorkItemsPayload = null;
        cachedRepoHeatmapPayload = null;
        refreshTrayStatus();
        await saveCache();
    } finally {
        isRefreshing = false;
    }
}

// ---------------------------------------------------------------------------
// Display settings (display-settings.json in userData)
// ---------------------------------------------------------------------------

let displaySettings: DisplaySettings | null = null;

function displaySettingsPath(): string { return path.join(app.getPath('userData'), 'display-settings.json'); }

function getDisplaySettings(): DisplaySettings {
    displaySettings ??= readDisplaySettings(displaySettingsPath());
    return displaySettings;
}

/** Menu labels of the display settings, in the order DISPLAY_SETTING_KEYS lists them. */
const DISPLAY_SETTING_LABELS: Record<keyof DisplaySettings, string> = {
    compactNumbers: 'Compact numbers (1.2M)',
    use24HourTime: '24-hour clock',
    hideAutomaticToolCalls: 'Hide automatic tool calls',
};

/**
 * The display settings checkboxes, shared by the tray menu, the View menu and the popup the
 * Diagnostics view's "Open Display Settings" button opens. All read the same stored settings.
 */
function displaySettingMenuItems(): Electron.MenuItemConstructorOptions[] {
    const current = getDisplaySettings();
    return DISPLAY_SETTING_KEYS.map((key) => ({
        label: DISPLAY_SETTING_LABELS[key],
        type: 'checkbox',
        checked: current[key],
        click: (item) => setDisplaySetting(key, item.checked),
    }));
}

/** Save the choice, sync the menus' checkboxes and re-render the open panel with it. */
function setDisplaySetting(key: keyof DisplaySettings, enabled: boolean): void {
    displaySettings = { ...getDisplaySettings(), [key]: enabled };
    try {
        writeDisplaySettings(displaySettingsPath(), displaySettings);
    } catch (err) {
        console.error('[desktop] Could not save display settings:', err);
    }
    refreshMenus();
    if (mainWindow?.isVisible()) {
        navigateToPanel(currentPanel);
    }
}

// ---------------------------------------------------------------------------
// What the app remembers for its views (view-state.json in userData): insight card states,
// dismissed Fluency Score tips, and the Details / Usage table choices.
// ---------------------------------------------------------------------------

let hostState: HostState | null = null;
let unknownToolLaunchCounted = false;
let unknownToolNotificationInFlight = false;

function hostStatePath(): string { return path.join(app.getPath('userData'), 'view-state.json'); }

function getHostState(): HostState {
    hostState ??= readHostState(hostStatePath());
    return hostState;
}

/** Merge `change` into the remembered state and save it. A failed save keeps the choice for this run. */
function updateHostState(change: Partial<HostState>): void {
    const next = { ...getHostState(), ...change };
    // The Details view posts its sort choices on every render: skip the write when nothing changed.
    if (JSON.stringify(next) === JSON.stringify(getHostState())) { return; }
    hostState = next;
    try {
        writeHostState(hostStatePath(), hostState);
    } catch (err) {
        console.error('[desktop] Could not save view state:', err);
    }
}

/** Shows the Usage Analysis insight cards the saved state now yields, in the open page, without a reload. */
async function pushInsightsToUsagePanel(): Promise<void> {
    const win = mainWindow;
    const stats = cachedUsageStats ?? heldUsageStats;
    if (!win || win.isDestroyed() || !stats || currentPanel !== 'usage' || !canPushPanelUpdate('usage', win.webContents.getURL())) { return; }
    win.webContents.send('host-message', { command: 'updateInsights', insights: evaluateHostInsights(stats, currentPanelHost(), getHostState()) });
}

/** Sessions of the last 90 days, kept for the data generation and day they were walked for. */
let cachedRecentSessionsLast90: { generation: number; day: string; sessions: TodaySessionSummary[] } | null = null;

async function loadRecentSessions(period: RecentSessionsPeriod): Promise<TodaySessionSummary[]> {
    if (period !== 'last90') { return (await getUsageStats()).recentSessions?.[period] ?? []; }
    const day = toLocalDayKey(new Date());
    for (;;) {
        // The generation is read before the file list is awaited, and the list must still be the committed one after.
        const generation = dataGeneration;
        const files = await getSessionFiles();
        if (files !== cachedSessionFiles) { continue; }
        if (cachedRecentSessionsLast90?.generation === generation && cachedRecentSessionsLast90.day === day) { return cachedRecentSessionsLast90.sessions; }
        // Switching away and back joins the walk in progress instead of queueing a second full-history job.
        const sessions = await shareInFlight(`recentSessionsLast90:${day}`, () => runJobInChild('recent-sessions-last90', files));
        // A refresh while the walk ran replaced the files it covered; keep the answer for this request only.
        if (generation !== dataGeneration || files !== cachedSessionFiles) { return sessions; }
        cachedRecentSessionsLast90 = { generation, day, sessions };
        return sessions;
    }
}

/**
 * Answers the Recent Sessions look-back selector. Always replies (an empty list on a failure), so
 * the table never stays on "Loading…"; only a walk a refresh cancelled gets no reply, as the page
 * is reloaded with the new data anyway.
 */
async function sendRecentSessions(period: RecentSessionsPeriod): Promise<void> {
    let sessions: TodaySessionSummary[] = [];
    try {
        sessions = await busy.track(`recent sessions ${period}`, () => loadRecentSessions(period));
    } catch (err) {
        if (err instanceof JobCancelledError) { return; }
        console.warn(`[usage] could not load recent sessions for ${period}:`, err);
    }
    const win = mainWindow;
    if (win && !win.isDestroyed() && currentPanel === 'usage') {
        win.webContents.send('host-message', { command: 'recentSessionsLoaded', period, sessions });
    }
}

/**
 * Fluency Score sharing: saves the card the page rendered, puts the caption on the clipboard, opens
 * the platform's fixed share address and shows the saved card, so the user can attach it. The page
 * supplies only the platform (checked against a fixed list) and a size-bounded PNG.
 */
function shareFluencyCard(platform: unknown, dataUrl: unknown): void {
    const url = shareUrlFor(platform);
    const png = parsePngDataUrl(dataUrl);
    if (!url || !png) {
        console.warn('[ipc] shareToSocial: refused a share request with an unknown platform or an unusable image');
        return;
    }
    try {
        const file = saveShareCard(path.join(app.getPath('userData'), 'share-cards'), png);
        clipboard.writeText(SHARE_TEXT);
        openExternalIfAllowed(url, shell.openExternal);
        shell.showItemInFolder(file);
    } catch (err) {
        console.warn('[ipc] shareToSocial: could not save the share card:', err);
    }
}

/** Opens the customization files an `openFileFromList` message names; with several, a menu picks one. */
function openConfigFilesFromList(files: string[]): void {
    if (files.length === 0) { return; }
    if (files.length === 1 || !mainWindow || mainWindow.isDestroyed()) { void shell.openPath(files[0]); return; }
    Menu.buildFromTemplate(files.map(file => ({
        label: `${path.basename(path.dirname(file))}/${path.basename(file)}`,
        sublabel: file,
        click: () => { void shell.openPath(file); },
    }))).popup({ window: mainWindow });
}

/** The panel's page, built from this app's cached data. */
function buildPanelHtml(panel: PanelId): Promise<string> {
    return buildPanelPage(panel, currentPanelHost(), panelDataSource(), app.getVersion());
}

function currentPanelHost(): PanelHost {
    return { locale: app.getLocale(), isDark: nativeTheme.shouldUseDarkColors, statusBarText: currentTrayStatus().menuLabel, ...getDisplaySettings() };
}

function panelDataSource(): PanelDataSource {
    return {
        getStats: () => currentOrHeld(cachedStats, heldStats, getStats),
        getSessionFiles,
        // The panels open on held data while a refresh rebuilds it (isPanelProvisional).
        getChartPayload: () => currentOrHeld(cachedChartPayload, heldChartPayload, getChartPayload),
        getEfficiencyPayload: () => currentOrHeld(cachedEfficiencyPayload, heldEfficiencyPayload, getEfficiencyPayload),
        getWorkItemsPayload,
        getRepoHeatmapPayload,
        getUsageStats: () => currentOrHeld(cachedUsageStats, heldUsageStats, getUsageStats),
        getCustomizationMatrix: async () => (await currentOrHeld(cachedCustomizationMatrix, heldCustomizationMatrix, async () => ({ value: await getCustomizationMatrix() }))).value,
        isProvisional: (panel) => isPanelProvisional(panel),
        getTeamServerSnapshot: () => teamServerSync?.getSnapshot(),
        getResponsivenessLines: () => responsiveness.describe(),
        getHostState,
    };
}

/**
 * Shows fresh data in the open panel without reloading its page (so scroll position, selected tab
 * and expanded sections stay), by posting the same update message the VS Code extension does.
 * False when this panel cannot be updated in place right now; the caller then reloads it.
 */
async function pushPanelUpdate(win: BrowserWindow, panel: PanelId): Promise<boolean> {
    if (win.isDestroyed() || !canPushPanelUpdate(panel, win.webContents.getURL())) { return false; }
    try {
        const update = await busy.track(`build ${panel} update`, () => buildPanelUpdatePayload(panel, currentPanelHost(), panelDataSource()));
        // The user may have moved on while it was built; the page that is open now must still be this panel's.
        if (!update || win.isDestroyed() || currentPanel !== panel || !canPushPanelUpdate(panel, win.webContents.getURL())) { return false; }
        win.webContents.send('host-message', update);
        return true;
    } catch (err) {
        console.warn(`[panel:${panel}] in-place update failed, reloading instead:`, err);
        return false;
    }
}

/** App icon as a data URI so data: pages can embed it without another origin. */
function getIconDataUri(iconPath: string): string | undefined {
    try {
        const png = fs.readFileSync(iconPath);
        return `data:image/png;base64,${png.toString('base64')}`;
    } catch {
        return undefined;
    }
}

function getLoadingIconDataUri(): string | undefined {
    return getIconDataUri(resolveAppIcon());
}

function getAboutIconDataUri(): string | undefined {
    return getIconDataUri(resolveAboutIcon());
}

/**
 * The extension's animated "Building Activity Index" loading screen, reused via
 * the shared src/loadingHtml.ts module. Progress messages are
 * sent over the 'loading-message' IPC channel and bridged to window messages by
 * the preload, so the shared script works exactly as it does in VS Code.
 */
function buildLoadingHtml(): string {
    const nonce = randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="${resolvedLocale(app.getLocale())}">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:;" />
    <title>AI Engineering Fluency — Loading</title>
    <style>
${VSCODE_THEME_VARS}
${getLoadingHtmlCssBase()}
${getLoadingHtmlCssSteps()}
    </style>
</head>
${getLoadingHtmlBody(nonce, getLoadingIconDataUri())}
</html>`;
}

function buildErrorHtml(panel: string, err: unknown): string {
    const message = err instanceof Error ? (err.stack || err.message) : String(err);
    const escaped = message.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `<!DOCTYPE html>
<html lang="${resolvedLocale(app.getLocale())}">
<head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
    <title>Error</title>
    <style>
        ${VSCODE_THEME_VARS}
        body { margin: 0; padding: 24px; background: var(--vscode-editor-background);
               color: var(--vscode-editor-foreground); font-family: -apple-system, 'Segoe UI', sans-serif; }
        h2 { font-weight: 400; color: var(--vscode-errorForeground); }
        pre { white-space: pre-wrap; font-size: 12px; opacity: 0.8; }
    </style>
</head>
<body>
    <h2>Couldn't load the “${panel}” view</h2>
    <pre>${escaped}</pre>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Protocol handler
// ---------------------------------------------------------------------------

const STATIC_MIME_TYPES: Record<string, string> = {
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.ttf': 'font/ttf',
};


async function serveStaticFile(encodedFilename: string): Promise<Response> {
    let filename: string;
    try {
        filename = decodeURIComponent(encodedFilename);
    } catch {
        // Malformed percent-encoding: an ordinary bad request, not a handler failure.
        return new Response('Not Found', { status: 404 });
    }
    const webviewDir = path.resolve(getWebviewDir());
    const filePath = path.resolve(webviewDir, filename);
    // Never serve anything outside the bundled webview directory. Compared as a
    // relative path rather than a string prefix, so case and separator
    // differences cannot slip a path past the check.
    const relative = path.relative(webviewDir, filePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        return new Response('Not Found', { status: 404 });
    }
    try {
        const content = await fs.promises.readFile(filePath);
        const mimeType = STATIC_MIME_TYPES[path.extname(filename)] ?? 'application/octet-stream';
        return new Response(content, { headers: { 'Content-Type': mimeType } });
    } catch {
        return new Response('Not Found', { status: 404 });
    }
}

function registerProtocol(): void {
    protocol.handle('app', async (request) => {
        const url = new URL(request.url);

        if (url.host === 'panel' && url.pathname.startsWith('/' + PANEL_ASSET_PREFIX)) {
            return serveStaticFile(url.pathname.slice(1 + PANEL_ASSET_PREFIX.length));
        }

        if (url.host === 'panel') {
            const panel = url.pathname.slice(1) as PanelId;
            try {
                const html = await busy.track(`build ${panel} page`, () => buildPanelHtml(panel));
                return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            } catch (err) {
                // Surface failures instead of leaving a blank window.
                console.error(`[panel:${panel}] failed to build:`, err);
                return new Response(buildErrorHtml(panel, err), {
                    status: 500,
                    headers: { 'Content-Type': 'text/html; charset=utf-8' },
                });
            }
        }

        if (url.host === 'static') {
            return serveStaticFile(url.pathname.slice(1));
        }

        return new Response('Not Found', { status: 404 });
    });
}

// ---------------------------------------------------------------------------
// Window management
// ---------------------------------------------------------------------------

function createWindow(): BrowserWindow {
    const win = new BrowserWindow({
        width: 960,
        height: 700,
        minWidth: 600,
        minHeight: 400,
        show: false,
        title: 'AI Engineering Fluency',
        icon: resolveAppIcon(),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            // The preload is built without the Node banner (esbuild.js) so it loads sandboxed;
            // scripts/validate-desktop-preloads.js asserts these three on every window.
            sandbox: true,
        },
    });

    // Show loading state immediately so the window appears quickly
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildLoadingHtml()));

    win.once('ready-to-show', () => win.show());
    win.webContents.on('did-start-loading', () => { usagePageReady = false; });
    win.webContents.on('did-finish-load', () => {
        usagePageReady = !win.webContents.isLoading() && win.webContents.getURL() === panelPageUrl('usage');
        flushPendingUsageNavigation();
        // The stats may have changed between building this page and its listener being there.
        pushStatusBarText();
    });

    // Prevent navigating away from the app (e.g. if a link is clicked). Only http/https
    // links reach the OS browser (DK-03, navigationPolicy.ts); other schemes are dropped.
    win.webContents.setWindowOpenHandler(({ url }) => handlePanelWindowOpen(url, shell.openExternal));
    win.webContents.on('will-navigate', (event, navUrl) => {
        if (shouldBlockPanelNavigation(navUrl, shell.openExternal)) { event.preventDefault(); }
    });

    // A data walk stopped while the window was hidden resumes when it is shown again.
    win.on('show', () => {
        if (!resumePanelOnShow) { return; }
        resumePanelOnShow = false;
        // Already on the panel's own page with held data (a launch): rebuild behind it, no reload.
        if (isPanelProvisional(currentPanel) && win.webContents.getURL() === panelPageUrl(currentPanel)) {
            void reloadVisiblePanelQuietly();
            return;
        }
        navigateToPanel(currentPanel);
    });

    // Hide to tray on close instead of quitting
    win.on('close', (event) => {
        if (!isQuitting) {
            event.preventDefault();
            win.hide();
        }
    });

    return win;
}

/**
 * Open the About window once and reuse it afterwards. Opening (or refocusing)
 * it always starts an update check; the page receives the same state snapshots
 * that drive the tray menu. The window is shown at once: neither its page load
 * nor the check may hold it back, or the click on About seems to do nothing.
 */
function showAboutWindow(): void {
    if (aboutWindow && !aboutWindow.isDestroyed()) {
        if (aboutWindow.isMinimized()) { aboutWindow.restore(); }
        aboutWindow.show();
        aboutWindow.focus();
        void checkForUpdates();
        pushAboutUpdateState(aboutWindow);
        return;
    }

    const win = new BrowserWindow({
        width: 500,
        height: 650,
        minWidth: 390,
        minHeight: 540,
        // Painted until the page is in, so the window does not flash white (aboutPage.ts --bg).
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#111722' : '#f4f7fb',
        title: 'About AI Engineering Fluency',
        icon: resolveAboutIcon(),
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'aboutPreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    aboutWindow = win;

    // The repository link is fixed by the page, but still pass every navigation
    // through the shared http/https allowlist. Never open another Electron window.
    win.webContents.setWindowOpenHandler(({ url }) => handlePanelWindowOpen(url, shell.openExternal));
    win.webContents.on('will-navigate', (event, navUrl) => {
        event.preventDefault();
        openExternalIfAllowed(navUrl, shell.openExternal);
    });
    win.on('closed', () => {
        // A previous window's close event must not clear a newer About window.
        if (aboutWindow === win) { aboutWindow = null; }
    });

    // The page starts the update check itself once it runs (about:load, aboutIpc.ts).
    const html = buildAboutPageHtml(getAboutSnapshot(), getAboutIconDataUri());
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
        .catch((err) => { console.warn('[about] could not load page:', err); });
}

/** Whether the About window, which shows the update state, is on screen. */
function isAboutWindowVisible(): boolean {
    return !!aboutWindow && !aboutWindow.isDestroyed() && aboutWindow.isVisible() && !aboutWindow.isMinimized();
}

function showPanel(panel: PanelId): void {
    if (panel !== 'usage') { pendingUsageNavigation = undefined; }
    currentPanel = panel;
    if (!mainWindow) { return; }
    mainWindow.show();
    mainWindow.focus();
    navigateToPanel(panel);
}

/** Open Usage Analysis on the Tools tab, preserving a deep link while its page loads. */
function showUsageAnalysisOnToolsTab(anchor: string): void {
    // Queue before showing: showing a hidden Usage page can start a reload.
    pendingUsageNavigation = { tab: 'tools', anchor };
    const win = mainWindow;
    if (win && !win.isDestroyed() && canDeliverUsageTabImmediately({
        currentPanel,
        url: win.webContents.getURL(),
        expectedUrl: panelPageUrl('usage'),
        visible: win.isVisible(),
        ready: usagePageReady,
        loading: win.webContents.isLoading(),
    })) {
        win.show();
        win.focus();
        flushPendingUsageNavigation();
        return;
    }
    showPanel('usage');
}

/** Deliver a pending tab switch after the Usage Analysis page and its message listener exist. */
function flushPendingUsageNavigation(): void {
    const pending = pendingUsageNavigation;
    const win = mainWindow;
    if (!pending || !win || win.isDestroyed() || currentPanel !== 'usage'
        || !usagePageReady || win.webContents.isLoading()
        || win.webContents.getURL() !== panelPageUrl('usage')) { return; }
    win.webContents.send('host-message', usageTabMessage({ kind: 'usageTab', tab: pending.tab, anchor: pending.anchor }));
    pendingUsageNavigation = undefined;
}

/**
 * Loads a panel, putting the loading screen up first when its data still has to be
 * computed. Every navigation goes through here — including the reload after a refresh
 * or the startup warm-up, which clear or have not yet built the caches — because a
 * cache miss can mean a multi-minute walk on this main process (the Chart/Efficiency
 * enrichment), and loading `app://panel/...` directly would block on it with the old
 * page, or nothing, on screen.
 */
/** Bumped by every navigateToPanel() call; a pending navigation that sees a newer value was superseded. */
let navigationGeneration = 0;

function navigateToPanel(panel: PanelId): void {
    if (!mainWindow || mainWindow.isDestroyed()) { return; }
    if (panel !== 'usage') { pendingUsageNavigation = undefined; }
    usagePageReady = false;
    const win = mainWindow;
    const generation = ++navigationGeneration;
    const isCurrent = () => generation === navigationGeneration && currentPanel === panel && !win.isDestroyed();
    if (isPanelDataReady(panel)) {
        win.loadURL(`app://panel/${panel}`);
        // Opened on held data: rebuild it behind the page and swap the fresh data in. A hidden
        // window rebuilds when it is shown again, like a walk stopped for the tray.
        if (isPanelProvisional(panel)) {
            if (win.isVisible()) { void reloadVisiblePanelQuietly(); } else { resumePanelOnShow = true; }
        }
        return;
    }
    // The data behind this panel is still being computed, which can take a while
    // and keeps the main process busy. Put the loading screen up first — and let
    // it paint — so the window is never left blank while that runs.
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildLoadingHtml()))
        .then(() => true, () => false)
        .then(async (painted) => {
            // Superseded while the loading page went up (another panel, a refresh, or the window
            // closed): never start this panel's computation — on a cold Chart/Efficiency cache
            // that is a multi-minute walk on this main process nobody is waiting for. The later
            // navigation owns the window.
            if (!isCurrent()) { return; }
            if (painted) {
                try { await loadPanelData(panel); } catch { /* surfaced by the panel's own error page below */ }
            }
            // Re-checked after the wait: the user may have moved on while the data was computed.
            if (!isCurrent()) { return; }
            // The walk stops while the window is hidden to the tray. Loading the panel now would
            // start it again, unseen; resume when the window is shown instead.
            if (!win.isVisible() && !isPanelDataReady(panel)) { resumePanelOnShow = true; return; }
            // A loading page that failed for another reason falls through to the panel itself.
            win.loadURL(`app://panel/${panel}`);
        });
}

/**
 * After a background refresh, or a panel opened on held data: rebuild the visible panel's data
 * while its current page stays on screen with the "still loading" banner, then swap in the new
 * data. navigateToPanel() alone would put the loading screen up, because the refresh cleared the
 * caches the panel reads, and that flashed "Building Activity Index" every few minutes over a
 * page that was fine.
 */
/** Bumped by every reloadVisiblePanelQuietly() call; only the latest one may switch the banner or the page. */
let quietReloadGeneration = 0;

async function reloadVisiblePanelQuietly(): Promise<void> {
    const win = mainWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) { return; }
    const generation = ++quietReloadGeneration;
    const panel = currentPanel;
    const provisional = isPanelProvisional(panel);
    if (provisional) { sendStatsLoading(win, true); }
    let failed = false;
    try { await loadPanelData(panel); } catch { failed = true; /* without held data, the navigation below surfaces it on the panel's error page */ }
    // Superseded: a later refresh or navigation started its own rebuild (and cancelled this one's
    // job), and owns the banner and the page now. Switching them here could turn its banner off.
    if (generation !== quietReloadGeneration) { return; }
    // The user may have switched panel meanwhile.
    if (win.isDestroyed() || currentPanel !== panel) { return; }
    // Hidden to the tray meanwhile: show the fresh page when the window comes back.
    if (!win.isVisible()) { if (provisional) { resumePanelOnShow = true; } return; }
    if (provisional && isPanelProvisional(panel)) {
        // The rebuild failed: keep the held data on show without claiming more is coming. The
        // next background refresh (every SCAN_INTERVAL_MS) tries again.
        if (failed) { sendStatsLoading(win, false); }
        return;
    }
    if (provisional) { sendStatsLoading(win, false); }
    // In place where the panel's view can take it; otherwise (Efficiency, Diagnostics, ...) reload the page.
    if (await pushPanelUpdate(win, panel)) { return; }
    if (win.isDestroyed() || !win.isVisible() || currentPanel !== panel) { return; }
    navigateToPanel(panel);
}

/** Panels in the order they appear in the tray and Go menus. */
const PANEL_MENU: { label: string; panel: PanelId }[] = [
    { label: 'Details', panel: 'details' },
    { label: 'Environmental Impact', panel: 'environmental' },
    { label: 'Token Usage Chart', panel: 'chart' },
    { label: 'Efficiency', panel: 'efficiency' },
    { label: 'Work Items', panel: 'work-items' },
    { label: 'Repository Heatmap', panel: 'repo-heatmap' },
    { label: 'Usage Analysis', panel: 'usage' },
    { label: 'Fluency Score', panel: 'maturity' },
    { label: 'Scoring Guide', panel: 'fluency-level-viewer' },
    { label: 'Diagnostics', panel: 'diagnostics' },
];

function panelMenuItems(): Electron.MenuItemConstructorOptions[] {
    return PANEL_MENU.map(({ label, panel }) => ({ label, click: () => showPanel(panel) }));
}

// ---------------------------------------------------------------------------
// System tray
// ---------------------------------------------------------------------------

function createTray(): Tray {
    const t = new Tray(resolveAppIcon());
    updateTrayMenu(t);

    t.on('double-click', () => showPanel(currentPanel));
    return t;
}

/** Tray item reflecting the updater state: a ready update stays one click away until installed. */
function updateMenuItem(): Electron.MenuItemConstructorOptions {
    const state = getUpdateState();
    switch (state.status) {
        case 'checking':
            return { label: 'Checking for updates…', enabled: false };
        case 'downloading':
            return { label: `Downloading ${state.version}… ${state.percent}%`, enabled: false };
        case 'downloaded':
            return { label: `Restart to install ${state.version}`, click: () => installUpdate() };
        case 'error':
            return { label: 'Update check failed — retry', click: () => { void checkForUpdates(true); } };
        default:
            return { label: 'Check for updates', click: () => { void checkForUpdates(true); } };
    }
}

/** Shared by the tray and the window's File menu; toggling it re-syncs both checkboxes. */
function launchAtStartupMenuItem(): Electron.MenuItemConstructorOptions {
    return {
        label: 'Launch at startup',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: (item) => {
            app.setLoginItemSettings({ openAtLogin: item.checked });
            refreshMenus();
        },
    };
}

/** Rebuild the window menu bar and the tray menu, so state-dependent items stay current in both. */
function refreshMenus(): void {
    Menu.setApplicationMenu(buildAppMenu());
    if (tray) { updateTrayMenu(tray); }
}

const RELEASES_URL = 'https://github.com/rajbos/ai-engineering-fluency/releases';
const NEW_ISSUE_URL = 'https://github.com/rajbos/ai-engineering-fluency/issues/new';

/**
 * The tray's counterpart of the VS Code status bar item (trayStatus.ts): today's and the last
 * 30 days' tokens, from the current stats or, while they are rebuilt, the last complete ones.
 */
function currentTrayStatus() {
    return buildTrayStatus(cachedStats ?? heldStats, { compactNumbers: getDisplaySettings().compactNumbers, locale: app.getLocale() });
}

/** Repaints the usage line in the tray and in the window's status bar after the stats change. */
function refreshTrayStatus(): void {
    if (tray) { updateTrayMenu(tray); }
    pushStatusBarText();
}

/** Send the current usage line to the open page's status bar (statusBar.ts). */
function pushStatusBarText(): void {
    if (!mainWindow || mainWindow.isDestroyed()) { return; }
    mainWindow.webContents.send('host-message', statusBarMessage(currentTrayStatus().menuLabel));
}

/** Count this launch once, before any startup walk can fail or be cancelled. */
function countUnknownToolLaunch(): void {
    if (unknownToolLaunchCounted) { return; }
    unknownToolLaunchCounted = true;
    const state = getHostState();
    const next = countUnknownToolNotificationLaunch({
        openCount: state.unknownMcpOpenCount,
        dismissedVersion: state.unknownMcpDismissedVersion,
    }, app.getVersion());
    if (next.openCount !== state.unknownMcpOpenCount) {
        updateHostState({ unknownMcpOpenCount: next.openCount });
    }
}

/** Offer to report tool/MCP ids missing friendly names after a successful usage load. */
async function maybeShowUnknownToolsNotification(stats: UsageAnalysisStats): Promise<void> {
    countUnknownToolLaunch();
    if (unknownToolNotificationInFlight) { return; }
    try {
        const state = getHostState();
        const version = app.getVersion();
        if (state.unknownMcpDismissedVersion === version || state.unknownMcpOpenCount < UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT) { return; }
        const unknownTools = getUnknownToolNames(stats, toolNamesData as Record<string, string>, []);
        if (!shouldShowUnknownToolNotification({
            openCount: state.unknownMcpOpenCount,
            dismissedVersion: state.unknownMcpDismissedVersion,
        }, version, unknownTools.length)) { return; }
        unknownToolNotificationInFlight = true;
        try {
            const shown = await showUnknownToolNotification(unknownTools.length, {
                iconPath: resolveAppIcon,
                onOpen: () => { showUsageAnalysisOnToolsTab(UNKNOWN_TOOLS_SECTION_ANCHOR); },
            });
            if (shown) { updateHostState({ unknownMcpDismissedVersion: version }); }
        } finally {
            unknownToolNotificationInFlight = false;
        }
    } catch {
        // A failed delivery is retryable on the next successful usage load.
    }
}

function updateTrayMenu(t: Tray): void {
    const status = currentTrayStatus();
    t.setToolTip(status.tooltip);
    const menu = Menu.buildFromTemplate([
        // Like a click on the status bar item in VS Code, the usage line opens Details.
        { label: status.menuLabel, click: () => showPanel('details') },
        { type: 'separator' },
        ...panelMenuItems(),
        { type: 'separator' },
        {
            label: 'Refresh',
            click: async () => {
                await refreshStats();
                if (mainWindow?.isVisible()) {
                    navigateToPanel(currentPanel);
                }
            },
        },
        { type: 'separator' },
        ...teamServerMenuItems(),
        { type: 'separator' },
        ...displaySettingMenuItems(),
        launchAtStartupMenuItem(),
        { type: 'separator' },
        { label: `Version ${app.getVersion()}`, enabled: false },
        updateMenuItem(),
        { type: 'separator' },
        {
            label: 'Quit',
            click: () => {
                isQuitting = true;
                app.quit();
            },
        },
    ]);
    t.setContextMenu(menu);
}

// ---------------------------------------------------------------------------
// Team Server upload
// ---------------------------------------------------------------------------

let teamServerSync: DesktopTeamServerSync | null = null;
let teamServerWindow: BrowserWindow | null = null;

function teamServerStatusLabel(status: TeamServerStatus): string {
    switch (status.state) {
        case 'syncing': return 'Team Server: uploading…';
        case 'ok': return `Team Server: uploaded ${status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleTimeString() : ''}`.trim();
        case 'error': return 'Team Server: last upload failed';
        case 'signed-out': return 'Team Server: sign in required';
        case 'idle': return 'Team Server: waiting for first upload';
        default: return 'Team Server: off';
    }
}

function teamServerMenuItems(): Electron.MenuItemConstructorOptions[] {
    const status = teamServerSync?.getStatus() ?? { state: 'disabled' as const };
    const items: Electron.MenuItemConstructorOptions[] = [
        { label: 'Team Server…', click: () => showTeamServerWindow() },
    ];
    if (status.state !== 'disabled') {
        items.push({ label: teamServerStatusLabel(status), enabled: false });
        items.push({
            label: 'Upload to team server now',
            enabled: status.state !== 'syncing' && status.state !== 'signed-out',
            click: () => { void teamServerSync?.syncNow(); },
        });
    }
    return items;
}

function showTeamServerWindow(): void {
    if (teamServerWindow && !teamServerWindow.isDestroyed()) {
        teamServerWindow.show();
        teamServerWindow.focus();
        return;
    }
    const win = new BrowserWindow({
        width: 620,
        height: 760,
        title: 'Team Server — AI Engineering Fluency',
        icon: resolveAppIcon(),
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'teamServerPreload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildTeamServerPageHtml(nativeTheme.shouldUseDarkColors)));
    win.on('closed', () => { teamServerWindow = null; });
    teamServerWindow = win;
}

/** Only the Team Server settings window may call these handlers. */
function fromTeamServerWindow(event: Electron.IpcMainInvokeEvent): boolean {
    return !!teamServerWindow && !teamServerWindow.isDestroyed() && event.sender === teamServerWindow.webContents;
}

function registerTeamServerIpc(sync: DesktopTeamServerSync): void {
    const loadPayload = () => ({
        settings: sync.getSettings(),
        status: sync.getStatus(),
        signedIn: sync.isSignedIn(),
        signInConfigured: isGitHubSignInConfigured(),
        // Only whether one is set: the token itself never goes back to the renderer.
        uploadTokenSet: sync.hasUploadToken(),
    });
    ipcMain.handle('team-server:load', (event) => fromTeamServerWindow(event) ? loadPayload() : undefined);
    ipcMain.handle('team-server:save', (event, settings: unknown) => {
        if (!fromTeamServerWindow(event)) { return { error: 'Not allowed.' }; }
        return { error: sync.saveSettings(settings) };
    });
    // The renderer can only copy the device code main handed out, never arbitrary text.
    let lastDeviceCode = '';
    ipcMain.handle('team-server:sign-in', async (event) => {
        if (!fromTeamServerWindow(event)) { throw new Error('Not allowed.'); }
        const prompt = await sync.beginSignIn((url) => { openExternalIfAllowed(url, shell.openExternal); });
        lastDeviceCode = prompt.userCode;
        return prompt;
    });
    ipcMain.handle('team-server:copy-device-code', (event) => {
        if (!fromTeamServerWindow(event) || !lastDeviceCode) { return false; }
        clipboard.writeText(lastDeviceCode);
        return true;
    });
    ipcMain.handle('team-server:sign-out', (event) => { if (fromTeamServerWindow(event)) { sync.signOut(); } });
    ipcMain.handle('team-server:set-upload-token', (event, token: unknown) => {
        if (!fromTeamServerWindow(event)) { return { error: 'Not allowed.' }; }
        return sync.setUploadToken(token);
    });
    ipcMain.handle('team-server:clear-upload-token', (event) => { if (fromTeamServerWindow(event)) { sync.clearUploadToken(); } });
    ipcMain.handle('team-server:sync-now', async (event) => fromTeamServerWindow(event) ? sync.syncNow() : undefined);
}

function onTeamServerStatus(status: TeamServerStatus): void {
    if (tray) { updateTrayMenu(tray); }
    if (teamServerWindow && !teamServerWindow.isDestroyed()) {
        teamServerWindow.webContents.send('team-server:status', status);
    }
    pushTeamServerStateToDiagnostics();
}

/**
 * Keep an open Diagnostics view's GitHub and Backend tabs current (a sign-in that finishes while
 * it is open), with the same messages the extension posts to that view.
 */
function pushTeamServerStateToDiagnostics(): void {
    if (currentPanel !== 'diagnostics' || !teamServerSync || !mainWindow || mainWindow.isDestroyed()) { return; }
    const { githubAuth, backendStorageInfo } = teamServerDiagnostics(
        { getTeamServerSnapshot: () => teamServerSync?.getSnapshot() },
        cachedSessionFiles?.length ?? 0,
    );
    mainWindow.webContents.send('host-message', { command: 'backendStorageInfoLoaded', backendStorageInfo, githubAuth });
    mainWindow.webContents.send('host-message', { command: 'githubAuthUpdated', githubAuth });
}

// ---------------------------------------------------------------------------
// IPC — messages from webview panels
// ---------------------------------------------------------------------------

function registerIpcHandlers(): void {
    // Whether the page's input-delay observer is running (reported once per page load), so a quiet
    // report can be told apart from an observer that never worked.
    ipcMain.on('input-observer-status', (event, value: unknown) => {
        if (!isFromWindowMainFrame(event, mainWindow)) { return; }
        const status = parseInputObserverStatus(value);
        if (!status) { return; }
        responsiveness.recordInputObserverStatus(status);
        const detail = status.state === 'failed' ? `: ${status.message}` : '';
        console.log(`[responsiveness] page input-delay observer on "${currentPanel}": ${status.state}${detail}`);
    });

    // The page's own input delay (a busy page, not a busy main process), reported by the preload.
    ipcMain.on('input-delay', (event, value: unknown) => {
        if (!isFromWindowMainFrame(event, mainWindow)) { return; }
        const report = parseInputDelayReport(value);
        if (!report) { return; }
        responsiveness.recordInputDelay(report, currentPanel);
        console.warn(`[responsiveness] page on "${currentPanel}" took ${report.delayMs} ms to start handling a ${report.name} event`);
    });

    // Every argument is checked here (DK-02, ipcGuards.ts): only the panel window may send, and a
    // field the page supplies never names an arbitrary file, URL or clipboard payload.
    ipcMain.on('webview-message', async (event, rawMessage: unknown, meta?: unknown) => {
        if (!isFromWindowMainFrame(event, mainWindow)) { return; }
        const message = parseWebviewMessage(rawMessage);
        if (!message) { return; }
        // The preload stamps each click's message. A large gap means the main process was busy when it
        // arrived; the same click shows as input delay instead when the page itself was busy.
        const latency = clickLatencyMs(meta, Date.now());
        if (latency !== null) {
            responsiveness.recordClick(String(message.command), latency);
            if (latency >= CLICK_LATENCY_LOG_THRESHOLD_MS) {
                console.warn(`[responsiveness] "${String(message.command)}" reached the main process ${latency} ms after the click`);
            }
        }
        switch (message.command) {
            case 'refresh':
                await refreshStats();
                navigateToPanel(currentPanel);
                break;

            case 'showDetails':
                showPanel('details');
                break;

            case 'queryStatsLoading':
                // A view asks on load whether its numbers are still being rebuilt (the banner).
                if (mainWindow) { sendStatsLoading(mainWindow, isPanelProvisional(currentPanel)); }
                break;

            case 'showEnvironmental':
                showPanel('environmental');
                break;

            case 'showChart':
                showPanel('chart');
                break;

            case 'showEfficiency':
                showPanel('efficiency');
                break;

            case 'showUsageAnalysis':
                showPanel('usage');
                break;

            case 'showDiagnostics':
                showPanel('diagnostics');
                break;

            case 'openSessionFile':
            case 'revealPath': {
                // Reveal rather than open: the path comes from the page, and
                // showing it in Explorer never executes anything. Session entries
                // from DB-backed editors are virtual paths (`opencode.db#<id>`),
                // so resolve to the file that actually exists on disk first.
                const requested = checkLocalPath(message.command === 'openSessionFile' ? message.file : message.path, message.command, console.warn);
                if (!requested) { break; }
                const target = getSessionBackingPath(requested);
                if (fs.existsSync(target)) {
                    shell.showItemInFolder(target);
                }
                break;
            }

            case 'copyText':
                {
                    const text = parseCopyText(message.text);
                    if (text !== undefined) { clipboard.writeText(text); }
                }
                break;

            case 'copyReport':
                // Built on demand, so the copy never depends on which views were opened first.
                clipboard.writeText(buildDiagnosticReport((await getSessionFiles()).length, app.getVersion(), responsiveness.describe()));
                break;

            case 'openIssue':
                // Fixed address: the page never supplies the URL.
                openExternalIfAllowed(NEW_ISSUE_URL, shell.openExternal);
                break;

            case 'showMaturity':
            case 'showDashboard':
                showPanel('maturity');
                break;

            case 'showFluencyLevelViewer':
                showPanel('fluency-level-viewer');
                break;


            case 'openFile': {
                // Only a config or skill file the app found for Usage Analysis (its tool-curation
                // links); any other path the page names is refused.
                const discovered = collectConfigFilePaths(cachedUsageStats ?? heldUsageStats);
                const target = checkOpenFilePath(message.path, discovered, 'openFile', console.warn);
                if (target) { void shell.openPath(target); }
                break;
            }

            // Diagnostics' GitHub and Team Server buttons. Sign-in is the Team Server window's
            // device flow, so "Authenticate" and "Configure" both open that window; the view
            // re-renders from the status change (pushTeamServerStateToDiagnostics).
            case 'authenticateGitHub':
            case 'configureTeamServer':
                showTeamServerWindow();
                break;

            case 'signOutGitHub':
                teamServerSync?.signOut();
                break;

            // Diagnostics' "Open Display Settings" (Number Formatting card): the desktop's
            // settings are menu checkboxes, so show the same ones as a popup.
            case 'openDisplaySettings':
                if (mainWindow && !mainWindow.isDestroyed()) {
                    Menu.buildFromTemplate(displaySettingMenuItems()).popup({ window: mainWindow });
                }
                break;

            case 'openMethodologySource': {
                // Fixed id -> URL lookup: the webview never supplies the address itself.
                const url = getEnvironmentalMethodologySourceUrl(message.source);
                if (url) { openExternalIfAllowed(url, shell.openExternal); }
                break;
            }

            // Usage Analysis: a card's seen / dismiss / snooze / done. Saved, then the open page
            // shows the cards the new state yields. `seen` is posted for every new card on render
            // and changes nothing on screen, so it is saved without a refresh.
            case 'insightAction': {
                const insightAction = parseInsightAction(message);
                if (!insightAction) { break; }
                const insightStates = { ...getHostState().insightStates };
                if (!applyInsightAction(insightStates, insightAction.id, insightAction.action, new Date().toISOString())) { break; }
                updateHostState({ insightStates });
                // Every change is pushed, seen included, so the cards and the Insights tab badge drop their new marker.
                await pushInsightsToUsagePanel();
                break;
            }

            // Usage Analysis: the Recent Sessions look-back selector (last 7 days, last 30 days,
            // current month and last 90 days; Today is part of the page).
            case 'loadRecentSessions': {
                const period = parseRecentSessionsPeriod(message.period);
                if (period) { void sendRecentSessions(period); }
                break;
            }

            // Usage Analysis: the Open button of a tool's config files; only files the app itself
            // discovered for this view are opened.
            case 'openFileFromList':
                openConfigFilesFromList(checkOpenFilePaths(message.paths, collectConfigFilePaths(cachedUsageStats ?? heldUsageStats), 'openFileFromList', console.warn));
                break;

            // Fluency Score: the page has no live-update handler, so it is reloaded to show the change.
            case 'dismissTips':
                updateHostState({ dismissedFluencyTips: withDismissedTip(getHostState().dismissedFluencyTips, message.category) });
                if (currentPanel === 'maturity') { navigateToPanel('maturity'); }
                break;

            case 'resetDismissedTips':
                updateHostState({ dismissedFluencyTips: [] });
                if (currentPanel === 'maturity') { navigateToPanel('maturity'); }
                break;

            case 'shareToSocial':
                shareFluencyCard(message.platform, message.dataUrl);
                break;

            // The Details tables' sort and filter choices and the Usage session columns: kept for
            // the next time the view opens, so the open page is left as it is.
            case 'saveSortSettings': {
                const detailsSortSettings = sanitizeDetailsSortSettings(message.settings);
                if (detailsSortSettings) { updateHostState({ detailsSortSettings }); }
                break;
            }

            case 'saveSessionColumnSettings': {
                const sessionColumnSettings = sanitizeSessionColumnSettings(message.settings);
                if (sessionColumnSettings) { updateHostState({ sessionColumnSettings }); }
                break;
            }

            // A Usage Analysis insight card button: it posts the extension's command id, which this
            // app answers when it only moves between its own views (insightCommands.ts).
            default: {
                const target = insightCommandTarget(message.command);
                if (target?.kind === 'panel') { showPanel(target.panel); }
                else if (target?.kind === 'usageTab' && mainWindow && !mainWindow.isDestroyed() && currentPanel === 'usage') {
                    mainWindow.webContents.send('host-message', usageTabMessage(target));
                }
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Application menu
// ---------------------------------------------------------------------------

/**
 * Build a trimmed-down menu bar. We drop Electron's default Edit menu and the
 * Reload / Force Reload items (this is a read-only data viewer — they only cause
 * confusion), but keep the Zoom controls, which are genuinely useful. Developer
 * tools stay available in unpackaged (dev) builds only.
 */
function buildAppMenu(): Menu {
    const viewSubmenu: Electron.MenuItemConstructorOptions[] = [
        ...displaySettingMenuItems(),
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
    ];
    if (!app.isPackaged) {
        viewSubmenu.push({ type: 'separator' }, { role: 'toggleDevTools' });
    }

    return Menu.buildFromTemplate([
        {
            label: 'File',
            submenu: [
                // Same window as the tray's Team Server… item; it reuses an open one.
                { label: 'Team Server…', click: () => showTeamServerWindow() },
                { type: 'separator' },
                launchAtStartupMenuItem(),
                { type: 'separator' },
                // The window 'close' handler hides to tray, so an explicit Quit
                // must flag a real quit first (same as the tray's Quit item).
                { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } },
            ],
        },
        {
            // Always-available way back to a known view, independent of the
            // in-page buttons — the way out if a panel fails to render.
            label: 'Go',
            submenu: [
                { label: 'Home', accelerator: 'Alt+Home', click: () => showPanel('details') },
                { type: 'separator' },
                ...panelMenuItems(),
                { type: 'separator' },
                { label: 'Reload View', accelerator: 'F5', click: () => showPanel(currentPanel) },
            ],
        },
        { label: 'View', submenu: viewSubmenu },
        { role: 'windowMenu' },
        {
            // Same version and update items as the tray, so they are findable from the window too.
            label: 'Help',
            submenu: [
                { label: 'About AI Engineering Fluency…', click: () => showAboutWindow() },
                { type: 'separator' },
                { label: `Version ${app.getVersion()}`, enabled: false },
                updateMenuItem(),
                { type: 'separator' },
                { label: 'Release Notes', click: () => { openExternalIfAllowed(RELEASES_URL, shell.openExternal); } },
                { label: 'Report an Issue…', click: () => { openExternalIfAllowed(NEW_ISSUE_URL, shell.openExternal); } },
                { type: 'separator' },
                { label: 'Diagnostics', click: () => showPanel('diagnostics') },
            ],
        },
    ]);
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

let isQuitting = false;

// A tray app must be single-instance: a second launch (Start menu, launch at
// startup racing a manual start) would otherwise add a second tray icon and a
// second process parsing the same session files.
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
    app.quit();
}
app.on('second-instance', () => {
    if (mainWindow) { showPanel(currentPanel); }
});

app.whenReady().then(async () => {
    if (!hasInstanceLock) { return; }
    countUnknownToolLaunch();

    // Set the AppUserModelID early so Windows shows our taskbar icon/identity.
    if (process.platform === 'win32') {
        app.setAppUserModelId(APP_ID);
    }

    registerProtocol();
    startResponsivenessMonitor();
    registerIpcHandlers();
    registerAboutIpc(() => aboutWindow);
    teamServerSync = new DesktopTeamServerSync({
        onStatusChange: onTeamServerStatus,
        trackBusy: (label, fn) => busy.track(label, fn),
        // The same score the Fluency Score panel shows, from the same cached usage stats.
        getFluencyScore: () => computeFluencyScore({ getUsageStats, getCustomizationMatrix }),
    });
    registerTeamServerIpc(teamServerSync);
    Menu.setApplicationMenu(buildAppMenu());

    // Keep the Copilot CLI OTel usage index between runs. The export it indexes is append-only and
    // can reach many GB, and without a saved index every start read all of it again (minutes, while
    // Copilot CLI sessions waited on it). A cold start begins from the index VS Code's extension
    // already saved, read only, when that one is further along.
    setCopilotCliOtelLogger((m) => console.log(`[otel] ${m}`));
    const otelSnapshot = otelSnapshotConfig();
    setCopilotCliOtelSnapshotPath(otelSnapshot.file, { seedFrom: otelSnapshot.seedFrom });

    // Pre-load the cache so the first panel render is fast
    await loadCache();
    // And the panel data the last run saved, so the first panel opens on it, not on the loader.
    await restorePanelSnapshot();

    mainWindow = createWindow();
    tray = createTray();
    const openedOnHeld = isPanelDataReady(currentPanel);
    if (openedOnHeld) { navigateToPanel(currentPanel); }

    // Warm the caches in the background, showing the loading page meanwhile.
    // Detailed stats power Details/Environmental; usage stats power Usage
    // Analysis and Fluency Score. Both are expensive (tens of seconds over large
    // histories) and run synchronously, so pre-warm BOTH at startup — otherwise
    // the first open of Usage Analysis / Fluency Score freezes the UI mid-click
    // and looks like the panel never loads.
    // The Chart/Efficiency walk (every historical session: usage analysis + repository
    // lookup) is warmed last, once the cheaper panels are ready, like the VS Code extension
    // does, so opening Chart does not wait behind "Building Activity Index". It is also
    // re-warmed after every refresh below, which clears it.
    getStats().then(() => {
        // A panel opened on held data swaps the fresh data in itself (reloadVisiblePanelQuietly).
        if (!openedOnHeld) { navigateToPanel(currentPanel); }
        return getUsageStats();
    }).then(async () => {
        await savePanelSnapshot();
    })
        .catch(() => { /* surfaced per-panel via the error page */ })
        // Deferred so the first minute after launch stays fully responsive.
        .finally(() => { setTimeout(() => { void warmChartData(); }, CHART_WARM_DELAY_MS).unref(); });

    // Keep the data fresh after the startup scan: re-scan every 5 minutes. refreshStats() is
    // a no-op while another refresh is running, and reuses the session cache, so only new or
    // changed session files are re-parsed.
    scanTimer = setInterval(() => {
        void refreshStats()
            .then(async () => {
                await reloadVisiblePanelQuietly();
                void warmChartData();
            })
            .catch(() => { /* a failed background scan is retried on the next tick */ });
    }, SCAN_INTERVAL_MS);
    scanTimer.unref();

    // Uploads run on their own timer; the first one waits a minute so the startup stats walk
    // has warmed the session cache it reuses.
    void teamServerSync.start();

    startUpdateChecks({
        onStateChange: () => {
            refreshMenus();
            pushAboutUpdateState(aboutWindow);
        },
        // The window's 'close' handler hides to tray; flag a real quit so the
        // updater can actually close the app and run the installer.
        beforeInstall: () => { isQuitting = true; },
        isStatusVisible: isAboutWindowVisible,
    });

    // Listen for system theme changes and reload the current panel
    nativeTheme.on('updated', () => {
        if (mainWindow?.isVisible()) {
            navigateToPanel(currentPanel);
        }
    });
});

app.on('window-all-closed', () => {
    // On Windows, keep the app alive in the tray even when all windows are closed
    if (process.platform !== 'darwin') {
        // Don't quit — the tray keeps it running
    }
});

app.on('activate', () => {
    if (!mainWindow) {
        mainWindow = createWindow();
    } else {
        mainWindow.show();
    }
});

app.on('before-quit', async () => {
    if (scanTimer) { clearInterval(scanTimer); scanTimer = undefined; }
    teamServerSync?.stop();
    cancelJobs();
    eventLoopMonitor?.dispose();
    await saveCache();
    await savePanelSnapshot();
});
