/**
 * The stats refresh: paints cached numbers at startup, elects one window to parse session files,
 * preloads them with bounded concurrency, and publishes the result to the status bar and open views.
 * A generation counter keeps a refresh that was overtaken from publishing. The pure decisions are in
 * `refreshPolicy.ts`.
 */
import type * as fs from 'fs';
import * as path from 'path';
import { getEditorIconByName } from '../../../src/editorIcons';
import type { EfficiencySessionInput } from '../../../src/efficiencyAnalysis';
import type { OpenCodeDataAccess } from '../../../src/opencode';
import { sessionContributesToTotals } from '../../../src/sessionCounting';
import type { SessionDiscovery } from '../../../src/sessionDiscovery';
import { computeUtcDateRanges } from '../../../src/statsHelpers';
import type { DailyTokenStats, DetailedStats, SessionFileCache, SessionFileDetails } from '../../../src/types';
import {
	dedupeByNormalizedKeyKeepGreatest as _dedupeByNormalizedKeyKeepGreatest,
	normalizePathForDedup as _normalizePathForDedup,
	primeSessionEditorVariant as _primeSessionEditorVariant,
	withoutEditorVariantReads as _withoutEditorVariantReads,
} from '../../../src/workspaceHelpers';
import type { AnalysisPriority } from '../analysis/analysisWorkerPool';
import type { BackendFacade } from '../backend/facade';
import { busy } from '../busy';
import type { CacheManager } from '../cacheManager';
import { isFullCacheHit } from '../detailsOnlyCache';
import { spliceSessionSample } from '../efficiencySessionSample';
import type { ChartPanel } from '../panels/chartPanel';
import type { DetailsPanel } from '../panels/detailsPanel';
import { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { EnvironmentalPanel } from '../panels/environmentalPanel';
import type { PanelSlots } from '../panels/panelSlots';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import {
	efficiencySampleCutoffMs,
	type EfficiencySessionSource,
	mergeDailyStatsIntoFullYear,
	type RefreshPublication,
	type SessionFilePreload,
} from '../refreshPolicy';
import type { StatsLoadingState } from '../statsLoadingState';
import {
	createSemaphore,
	createWakeupGate,
	type Semaphore,
	TimeoutError as _TimeoutError,
	withTimeout as _withTimeout,
	yieldToEventLoop,
} from '../utils/promises';
import type { GitHubActivityService } from './githubActivityService';
import type { InsightsService } from './insightsService';
import type { PeriodStatsService } from './periodStatsService';
import type { SessionLogReader } from './sessionLogReader';
import type { StartupNotices } from './startupNotices';
import type { StatusBarPresenter } from './statusBarPresenter';
import type { WorktreeService } from './worktreeService';
import { t as l10nT } from '../l10n';
import type { StatsStore } from './statsStore';
import type { SyncedTotals } from './syncedTotals';
import type { UsageUploader } from './usageUploader';

const l10n = { t: l10nT };

/** What {@link StatsRefresher} needs from the extension; `CopilotTokenTracker` provides it. */
export interface StatsRefresherHost {
	readonly stats: Pick<StatsStore, 'detailed' | 'forget' | 'fullDaily' | 'generation' | 'isCurrent' | 'record' | 'sessionSample'>;
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'chart'>;
	readonly openCode: OpenCodeDataAccess;
	readonly cacheManager: CacheManager;
	readonly sessionDiscovery: SessionDiscovery;
	readonly _disposed: boolean;
	_loadingEditors: { icon: string; name: string }[];
	readonly _cacheLoadPromise: Promise<void> | undefined;
	readonly _cacheFileLoadPromise: Promise<void> | undefined;
	/** Whether the numbers on show are still being filled in; see statsLoadingState.ts. */
	readonly statsLoading: StatsLoadingState<SessionFilePreload>;
	/** Repository PR statistics and cloud agent sessions, with their on-disk snapshots. */
	readonly githubActivity: Pick<GitHubActivityService, 'maybeRefreshAgentSessions' | 'maybeRefreshRepoPrStats'>;
	/** Finds, sizes and cleans up git worktrees for the Diagnostics view. */
	readonly worktrees: Pick<WorktreeService, 'maybeStartBackgroundWorktreeScan'>;
	/** Evaluates the usage insights and surfaces new ones. */
	readonly insights: Pick<InsightsService, 'evaluateAndSurfaceInsights'>;
	/** The status bar items and their tooltip. */
	readonly statusBar: Pick<StatusBarPresenter, 'setStatusBarText' | 'showLoadingTooltipForStep' | 'statusBarItem' | 'updateStatusBarAndTooltip'>;
	/** Onboarding and one-time news banners. */
	readonly startupNotices: Pick<StartupNotices, 'storeDiscoveredEditorsAndNotify'>;
	/** The Environmental Impact view. */
	readonly environmentalPanel: Pick<EnvironmentalPanel, 'updateEnvironmentalPanelIfOpen'>;
	/** The Details view. */
	readonly detailsPanel: Pick<DetailsPanel, '_detailsPanelIsLoading' | 'updateDetailsPanelIfOpen'>;
	/** The Chart view. */
	readonly chartPanel: Pick<ChartPanel, 'updateChartPanelIfOpen'>;
	/** The AI Efficiency Trends view. */
	readonly efficiencyPanel: Pick<EfficiencyPanel, 'toEfficiencySessionInputs'>;
	/** The Usage Analysis view. */
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, 'updateAnalysisPanelIfOpen'>;
	/** Reads one session file into the turns the Log Viewer shows. */
	readonly sessionLog: Pick<SessionLogReader, 'createEmptyContextRefs'>;
	/** Token, cost and activity totals per period and per day. */
	readonly periodStats: Pick<PeriodStatsService, 'calculateDailyStats' | 'calculateDetailedStats'>;
	readonly backend: BackendFacade | undefined;
	/** Uploads this machine's usage to the user's private repository, when that is turned on. */
	readonly usageUploader: Pick<UsageUploader, 'upload'>;
	/** Keeps the usage of the user's other environments current. */
	readonly syncedTotals: Pick<SyncedTotals, 'refresh'>;
	/** Stat a session file, handling virtual paths for both OpenCode and Crush. */
	statSessionFile(sessionFile: string): Promise<import('fs').Stats>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	/** Checks if the cache is valid for a file by comparing mtime and size. */
	getCachedSessionData(filePath: string): SessionFileCache | undefined;
	/** Synchronous, crash-safe logging for the session-file scan loop. */
	debugCrashLog(msg: string): void;
	isSampleDataModeActive(): boolean;
	/** Send a loading-screen message to every panel waiting on this same updateTokenStats()/_runRefreshCore() run. */
	sendLoadingPanelMessage(msg: object): void;
	computeAndUploadFluencyScore(silent: boolean, preloaded?: SessionFilePreload[], originGeneration?: number): Promise<void>;
	getSessionFileDataCached(sessionFilePath: string, mtime: number, fileSize: number, priority?: AnalysisPriority): Promise<SessionFileCache>;
	/** Add editor root and name information to session file details. */
	enrichDetailsWithEditorInfo(sessionFile: string, details: SessionFileDetails): void;
	/** Reconstruct SessionFileDetails from cached data without reading the file. */
	getSessionFileDetailsFromCache(sessionFile: string, stat: fs.Stats): Promise<SessionFileDetails | undefined>;
	/** Detect which editor the session file belongs to based on its path. */
	detectEditorSource(filePath: string): string;
	resolveStuckLoadingPanelsAsFailed(): void;
}

export class StatsRefresher {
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
	// In-flight updateTokenStats promise — coalesces concurrent callers onto the same run
	_updateTokenStatsInFlight: Promise<DetailedStats | undefined> | undefined;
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

	constructor(private readonly host: StatsRefresherHost) {}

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
	 * The `stats.generation` the in-flight run's results will belong to — registered when the run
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
	private readonly _deferredParseSemaphore: Semaphore = createSemaphore(StatsRefresher.MAX_CONCURRENT_DEFERRED_PARSES);
	/** See DEFERRED_PARSE_RESERVE_PERMITS — the bounded fallback for when the primary semaphore above is entirely stuck. */
	private readonly _deferredParseReserve: Semaphore = createSemaphore(StatsRefresher.DEFERRED_PARSE_RESERVE_PERMITS);
	_deferredSessionRefreshTimer: NodeJS.Timeout | undefined;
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
	_followerResyncTimer: NodeJS.Timeout | undefined;
	// Previous progress percentage used to animate the progress bar smoothly between tooltip updates
	_prevLoadingPercentage = 0;
	/**
	 * Set once a real (discover→parse→verify) refresh has published its results. Guards
	 * renderInstantStatsFromCache(): it runs fire-and-forget, concurrently with the real refresh
	 * that starts 3s later in scheduleInitialUpdate() — normally far faster (pure in-memory
	 * aggregation vs. filesystem discovery+parsing), but with no hard ordering guarantee. Without
	 * this check, an instant paint that happened to take longer than the real refresh could finish
	 * last and silently overwrite verified, freshly discovered stats with older cache-only ones.
	 */
	private _hasCompletedRealRefresh = false;
	/**
	 * OpenCode DB virtual session paths discovered at startup that are missing from the
	 * persisted cache. These paths bypass the mtime cutoff once so new DB sessions are
	 * picked up even when opencode.db's file mtime lags behind per-session updates.
	 */
	private readonly _startupOpenCodeDbMisses = new Set<string>();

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
		return _dedupeByNormalizedKeyKeepGreatest(this.host.cacheManager.cache, data => data.mtime);
	}

	/**
	 * What the instant paint shows: the cache or, right after an update that changed the cache version,
	 * the previous version's results. Without that the first start of an update showed no numbers at all
	 * until every session had been parsed again.
	 */
	private getInstantPaintEntries(): [string, SessionFileCache][] {
		const outdated = this.host.cacheManager.takeOutdatedEntries();
		return this.host.cacheManager.cache.size > 0 ? this.getDeduplicatedCacheEntries() : _dedupeByNormalizedKeyKeepGreatest(outdated, data => data.mtime);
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
		return this.host.isSampleDataModeActive() || this.host._disposed;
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
		if (this._hasCompletedRealRefresh || this.host._disposed || this.host.isSampleDataModeActive()) { return false; }
		if (this.host.stats.isCurrent(startedAtGeneration)) { return true; }
		this.host.log('⚡ Discarding the instant cache-only paint: the caches were cleared while it ran');
		return false;
	}

	async renderInstantStatsFromCache(): Promise<void> {
		// Captured before any await: what this paints is only as current as the cache it started
		// from, so a clearCache() landing mid-aggregation must leave the stamp behind it.
		const startedAtGeneration = this.host.stats.generation;
		try {
			// Sample-data mode (screenshot/regression fixtures, see runLocalViewRegression()
			// and the aiEngineeringFluency.sampleDataDirectory setting) intentionally bypasses
			// all adapters and shows only the fixture's files. Rendering from the real,
			// unrelated on-disk cache here would paint real user data over (or alongside) the
			// fixture before the real fixture-only pass runs. Skip entirely.
			if (this.host.isSampleDataModeActive()) { return; }
			// Await only the raw cache-file read, not the OpenCode DB probe chained onto
			// _cacheLoadPromise (queueMissingOpenCodeDbSessionsFromCache() does its own SQLite
			// I/O) — awaiting that would defeat the point of a no-filesystem-scan first paint.
			if (this.host._cacheFileLoadPromise) {
				try { await this.host._cacheFileLoadPromise; } catch { /* already logged in loadCacheFromStorage */ }
			}
			if (this.shouldAbandonInstantPaintAfterCacheLoad()) { return; }
			// _cacheFileLoadPromise settling only means loadCacheFromStorage() re-synchronized with
			// the epoch as of ITS OWN completion — a peer clear landing in the gap between that and
			// this line would leave the in-memory cache about to be read below stale, with nothing
			// having bumped stats.generation to make canPublishInstantPaint()'s check further down
			// catch it. This re-checks immediately before that read, the same way every other reader
			// of `cache` (loadSharedSnapshotIfChanged(), writeSharedSnapshot()) already does.
			await this.host.cacheManager.checkClearEpoch();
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

			const { stats, dailyStats } = await this.host.periodStats.calculateDetailedStats(undefined, preloaded, true);
			if (!this.canPublishInstantPaint(startedAtGeneration)) { return; }
			this.recordDetailedStats(stats, startedAtGeneration);
			this.host.statsLoading.hold(preloaded, startedAtGeneration);
			this.host.stats.record('daily', dailyStats, startedAtGeneration);
			this.mergeIntoFullDailyStats(dailyStats, startedAtGeneration);
			this.host.statusBar.updateStatusBarAndTooltip(stats);
			// A panel opened before this paint is on the loading screen, which ignores a silent update.
			this.host.detailsPanel.updateDetailsPanelIfOpen(stats, !this.host.detailsPanel._detailsPanelIsLoading);
			this.host.chartPanel.updateChartPanelIfOpen(true);
			this.host.log(`⚡ Instant first paint from ${preloaded.length} cached session file(s) (provisional — full scan still running)`);
		} catch (error) {
			this.host.warn(`Instant cache-only render failed, waiting for full scan instead: ${error}`);
		}
	}

	async queueMissingOpenCodeDbSessionsFromCache(): Promise<void> {
		try {
			const dbSessionIds = await this.host.openCode.discoverOpenCodeDbSessions();
			if (dbSessionIds.length === 0) { return; }
			const cachedOpenCodeIds = new Set<string>();
			for (const filePath of this.host.cacheManager.cache.keys()) {
				if (!this.host.openCode.isOpenCodeDbSession(filePath)) { continue; }
				const sessionId = this.host.openCode.getOpenCodeSessionId(filePath);
				if (sessionId) { cachedOpenCodeIds.add(sessionId); }
			}
			const dataDir = this.host.openCode.getOpenCodeDataDir();
			let queued = 0;
			for (const sessionId of dbSessionIds) {
				if (cachedOpenCodeIds.has(sessionId)) { continue; }
				this._startupOpenCodeDbMisses.add(path.join(dataDir, `opencode.db#${sessionId}`));
				queued++;
			}
			if (queued > 0) {
				this.host.log(`Queued ${queued} uncached OpenCode DB session(s) for startup refresh`);
				this.host.sessionDiscovery.clearCache();
			}
		} catch (error) {
			this.host.warn(`OpenCode startup DB check skipped: ${error}`);
		}
	}

	/**
	 * Start backend sync timer after initial token analysis completes.
	 * This avoids resource contention during extension startup.
	 */
	startBackendSyncAfterInitialAnalysis(): void {
		try {
			const backend = this.host.backend;
			if (backend && typeof backend.startTimerIfEnabled === 'function') {
				backend.startTimerIfEnabled();
			}
		} catch (error) {
			this.host.warn('Failed to start backend sync timer: ' + error);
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
				this.host.log('updateTokenStats already in progress, skipping background refresh');
				return undefined;
			}
			if (this._updateTokenStatsInFlightGeneration === this.host.stats.generation) {
				this.host.log('updateTokenStats already in progress, coalescing onto existing run');
				return inFlight;
			}
			this.host.log('updateTokenStats in progress but predates a cache clear; waiting it out before refreshing');
			const settled = await inFlight.catch(() => undefined);
			// Its owner clears the registration in its own finally. Clearing it here too is what
			// stops this loop spinning on a promise that has already settled.
			this.clearInFlightRefresh(inFlight);
			// That run was registered before this caller's generation, but it captures again once
			// past its cache-load/snapshot/lock preamble (beginRefreshGeneration()). A clear landing
			// inside that preamble therefore leaves it publishing valid post-clear data — and
			// starting a second full refresh here would double the work for one clear.
			if (settled !== undefined && this._lastPublishedRefreshGeneration === this.host.stats.generation) {
				this.host.log('updateTokenStats: the run we waited for already covered this generation; reusing its result');
				return settled;
			}
		}

		const startedAt = Date.now();
		this._updateTokenStatsStartedAt = startedAt;
		const run = this._runUpdateTokenStats(silent);
		this._updateTokenStatsInFlight = run;
		this._updateTokenStatsInFlightGeneration = this.host.stats.generation;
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
		if (this.host.isSampleDataModeActive()) { return 0; }
		const entries = this.getDeduplicatedCacheEntries().filter(([, data]) => data.mtime >= cutoffMs);
		let queued = 0;
		for (const [filePath, data] of entries) {
			seen.add(_normalizePathForDedup(filePath));
			const editor = editorSet ? _withoutEditorVariantReads(() => this.host.detectEditorSource(filePath)) : undefined;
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
		if (this.host.isSampleDataModeActive() || this.host.sessionDiscovery.lastDiscoveryHadError || sessionFiles.length === 0) { return preloaded; }
		const confirmedKeys = new Set(sessionFiles.map(f => _normalizePathForDedup(f)));
		const isConfirmed = (filePath: string): boolean => confirmedKeys.has(_normalizePathForDedup(filePath)) || isStoppedWsl(filePath);
		for (const rawPath of Array.from(this.host.cacheManager.cache.keys())) {
			if (!isConfirmed(rawPath)) { this.host.cacheManager.evictUndiscoveredSessionData(rawPath); }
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
		const isStoppedWsl = await this.host.cacheManager.createStoppedWslPathFilter();
		const seededCount = busy.trackSync('queueing cached sessions', () => this.seedPreloadQueueFromCache(queue, seen, cutoffMs, isStoppedWsl, preloaded, editorSet));
		totalDiscovered += seededCount;

		// Discovery fills the queue via onBatch callback
		const discoveryPromise = (async () => {
			try {
				return await this.host.sessionDiscovery.getCopilotSessionFilesStreaming((batch) => busy.trackSync('queueing found sessions', () => {
					if (editorSet) {
						for (const file of batch) {
							const editor = _withoutEditorVariantReads(() => this.host.detectEditorSource(file));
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
					this.host.debugCrashLog(`deferred ${sessionFile}`);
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
				if (progressCallback) { progressCallback(processed, discoveryDone ? totalDiscovered : Math.max(totalDiscovered, this.host.cacheManager.expectedSessionCount)); }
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
				if (processed % 25 === 0 && isLeader && !this.host.isSampleDataModeActive()) {
					this.host.cacheManager.maybeCheckpointCache();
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
		void Promise.resolve().then(() => this.host.cacheManager.clearExpiredCache());

		if (sessionFiles.length === 0) {
			// `sessionFiles` only reflects this run's adapter discovery — it does not include the
			// cache-seeded backlog (see seedPreloadQueueFromCache()). If adapters transiently
			// returned nothing (e.g. every adapter errored) while the cache still holds valid,
			// already-processed entries, `preloaded` can be non-empty here; returning it (instead
			// of hardcoding []) keeps those real, already-computed results instead of discarding
			// them and regressing the instant cache-only paint back to zero stats.
			if (preloaded.length === 0) {
				this.host.warn('⚠️ No session files found - Have you used GitHub Copilot Chat yet?');
			}
			return { sessionFiles, preloaded };
		}

		this.logPreloadSessionFileSummary(sessionFiles, preloaded, analyzeStartMs);

		return { sessionFiles, preloaded };
	}

	private logPreloadSessionFileSummary(sessionFiles: string[], preloaded: SessionFilePreload[], analyzeStartMs: number): void {
		this.host.log(`📊 Analyzed ${sessionFiles.length} session file(s)`);
		this.host.log(`📦 Preloaded ${preloaded.length}/${sessionFiles.length} session file(s) within date range in ${((Date.now() - analyzeStartMs) / 1000).toFixed(1)}s`);
		if (this._deferredSessionPreloadCount > 0) {
			this.host.warn(`⏳ Deferred ${this._deferredSessionPreloadCount} slow session parse(s) to the background`);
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
		this.host.debugCrashLog(`start ${sessionFile}`);
		const processing = this.processPreloadQueueFile(sessionFile, cutoffMs, preloaded, missBudget);
		const operation = `Parsing session "${sessionFile}"`;
		try {
			await _withTimeout(processing, StatsRefresher.SESSION_PRELOAD_TIMEOUT_MS, operation);
			this.host.debugCrashLog(`done  ${sessionFile}`);
			return false;
		} catch (e) {
			if (e instanceof _TimeoutError) {
				this.host.debugCrashLog(`deferred ${sessionFile}`);
				this._deferredSessionPreloadCount++;
				this.deferSessionPreloadRefresh(sessionFile, processing, release);
				return true;
			}
			this.host.debugCrashLog(`error ${sessionFile}: ${e}`);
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
			.then(() => this.host.debugCrashLog(`done(background)  ${sessionFile}`))
			.catch(error => this.host.debugCrashLog(`error(background) ${sessionFile}: ${error}`))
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

	/** Whether a refresh, backfill or parse is running that could still write a session into the cache. */
	hasRunningWork(): boolean {
		return this._updateTokenStatsInFlight !== undefined || this._deferredSessionPreloadPromises.size > 0 || this._pendingFullYearBackfills.size > 0;
	}

	/**
	 * Waits for the work {@link hasRunningWork} sees now. More can start meanwhile, so a caller that
	 * needs none left repeats this until `hasRunningWork()` is false.
	 */
	async waitForRunningWork(): Promise<void> {
		// Wait out a pre-existing refresh (a timer or an earlier manual Refresh, never the
		// clear's own — that one starts after it) that is still mid-
		// _preloadSessionFiles(): its foreground workers call setCachedSessionData() directly
		// for every file that hasn't hit the deferred-parse timeout yet, and
		// awaitAllDeferredParses() only knows about parses already registered as deferred — a
		// worker still on its first, ordinary (non-deferred) pass over a file is invisible to
		// it. Settling this promise doesn't require the run to actually finish quickly: its own
		// isRefreshSuperseded() check (against the generation the clear is about to bump) makes
		// it discard its results without publishing once it notices, exactly as a caller of
		// updateTokenStats() arriving after a clear already waits it out (see that method's own
		// "waiting it out before refreshing" branch).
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
		// a clear is about to empty. Snapshotted before awaiting: a backfill that
		// finishes deletes itself from the live set mid-loop, and a new one can start while
		// we wait — the caller's re-check catches that.
		const pendingBackfills = [...this._pendingFullYearBackfills];
		await Promise.all(pendingBackfills.map(backfill => backfill.catch(() => undefined)));

		// Wait out any deferred (backgrounded) parse still finishing from a refresh that
		// already returned — without this, its setCachedSessionData() call could land after
		// the clear and silently repopulate the cache a clear just
		// emptied. Run after the wait above: that run's own workers can defer new parses to
		// the background while this call was waiting on it, and those need to be covered too.
		await this.awaitAllDeferredParses();
	}

	private scheduleDeferredSessionRefresh(): void {
		if (this._deferredSessionRefreshTimer || this.host._disposed) { return; }
		this._deferredSessionRefreshTimer = setTimeout(() => {
			this._deferredSessionRefreshTimer = undefined;
			if (this.host._disposed) { return; }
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
		const fileStats = await this.host.statSessionFile(sessionFile);
		const mtime = fileStats.mtime.getTime();
		const fileSize = fileStats.size;
		const forceStartupOpenCodeLoad = this._startupOpenCodeDbMisses.has(sessionFile);
		if (mtime < cutoffMs && !forceStartupOpenCodeLoad) { return; }
		const cachedData = this.host.getCachedSessionData(sessionFile);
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
		await _primeSessionEditorVariant(sessionFile, mtime); // so the label lookups from here on need no synchronous read
		const sessionData = await this.host.getSessionFileDataCached(sessionFile, mtime, fileSize);
		// Avoid the expensive full getSessionFileDetails parse (which calls _reconstructJsonlStateAsync
		// for delta-based .jsonl files) during the hot preloading loop. Use the detail cache when
		// already populated (e.g. warm run), or fall back to a lightweight stub built from sessionData.
		// The details panel fetches full details on demand; repository is not needed for stats.
		const details = this.isSessionDataCountable(sessionFile, sessionData)
			? ((await this.host.getSessionFileDetailsFromCache(sessionFile, fileStats)) ?? this.buildMinimalPreloadDetails(sessionFile, fileStats, sessionData))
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
	isSessionDataCountable(sessionFile: string, sessionData: Pick<SessionFileCache, 'tokens' | 'actualTokens' | 'interactions'>): boolean {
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
			contextReferences: sessionData.usageAnalysis?.contextReferences ?? this.host.sessionLog.createEmptyContextRefs(),
			firstInteraction: sessionData.firstInteraction ?? null,
			lastInteraction: sessionData.lastInteraction ?? null,
			editorSource: this.host.detectEditorSource(sessionFile),
			title: sessionData.title,
			repository: sessionData.repository,
			...(sessionData.subAgentCalls ? { subAgentCalls: sessionData.subAgentCalls } : {}),
			...(sessionData.modelUsage && Object.keys(sessionData.modelUsage).length > 0 ? { modelUsage: sessionData.modelUsage } : {}),
		};
		this.host.enrichDetailsWithEditorInfo(sessionFile, details);
		return details;
	}

	/**
	 * Starts the once-daily worktree scan and the hourly cloud-agent and repository-PRs snapshots,
	 * piggybacking on the refresh-leader election: only the leader may start them, and they run detached.
	 * Called when a refresh has published or failed, since next to it they competed with the first
	 * parse for disk and CPU. A superseded refresh leaves it to the run that replaces it.
	 */
	private startLeaderBackgroundScans(): void {
		void this.host.worktrees.maybeStartBackgroundWorktreeScan();
		void busy.track('cloud agent snapshot', () => this.host.githubActivity.maybeRefreshAgentSessions());
		void busy.track('pull request snapshot', () => this.host.githubActivity.maybeRefreshRepoPrStats());
	}

	private async _runUpdateTokenStats(silent: boolean): Promise<DetailedStats | undefined> {
		// Ensure the initial cache load from disk has completed before parsing.
		if (this.host._cacheLoadPromise) {
			try { await this.host._cacheLoadPromise; } catch { /* already logged in loadCacheFromStorage */ }
		}

		// Warm the in-memory cache from any newer snapshot another window published,
		// so most files become cache hits and parsing is skipped.
		try { await this.host.cacheManager.loadSharedSnapshotIfChanged(); }
		catch (err) { this.host.warn(`Failed to warm cache from shared snapshot: ${err}`); }

		// Elect a refresh leader. The single window in a lone-window setup always
		// wins, so its behaviour is unchanged. With multiple windows, only the leader
		// performs the heavy parse and publishes the snapshot; followers parse at most
		// a small budget of newly-changed files and reload the leader's snapshot.
		let isLeader = false;
		try { isLeader = await this.host.cacheManager.acquireRefreshLock(); }
		catch (err) { this.host.warn(`Failed to acquire refresh lock, proceeding as leader: ${err}`); isLeader = true; }
		await this.beginRefreshTurn(isLeader);

		try {
			return await this._runRefreshCore(silent, isLeader);
		} catch (error) {
			this.host.error('Error updating token stats:', error);
			if (isLeader) { this.startLeaderBackgroundScans(); }
			this.endProvisionalStats();
			this.host.statusBar.setStatusBarText(l10n.t('statusBar.tokenError'));
			this.host.statusBar.statusBarItem.tooltip = l10n.t('statusBar.errorTooltip');
			// A genuine throw here (unlike publishRefreshResult() returning false for a
			// superseded run, which never reaches this catch) means no later refresh is already
			// under way to resolve a panel left waiting on this one — see showDetails()/
			// showEnvironmental()'s isRefreshSuperseded() branch, which deliberately leaves a
			// superseded run's panel registered for exactly such a replacement to publish into.
			// Without this, a panel whose refresh genuinely failed while it was in the "stay on
			// the loading screen, a replacement will handle it" state would never get one.
			this.host.resolveStuckLoadingPanelsAsFailed();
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
				await this.host.cacheManager.awaitInFlightCheckpoint();
				this.stopRefreshHeartbeat();
				try { await this.host.cacheManager.releaseRefreshLock(); }
				catch (err) { this.host.warn(`Failed to release refresh lock: ${err}`); }
			} else {
				this.stopRefreshHeartbeat();
			}
		}
	}

	/**
	 * No full-year data yet, none being built (stats.fullDaily stays empty until a walk ends, so on a cold cache
	 * every refresh meanwhile used to start another walk over every session file), and no open Chart building its own.
	 */
	private fullYearBackfillWanted(): boolean {
		return !this.host.stats.fullDaily && this._pendingFullYearBackfills.size === 0 && !this.host.panels.chart;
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
	 * `!!this.stats.fullDaily` / `?? this.stats.daily` checks would treat that as complete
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
		return this.host.sessionDiscovery.lastDiscoveryHadError
			|| (sessionFiles.length === 0 && (preloaded.length > 0 || this.host.cacheManager.cache.size > 0));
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
		this._updateTokenStatsInFlightGeneration = this.host.stats.generation;
		return this.host.stats.generation;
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
	 * This keys on `stats.generation` itself, not on the per-cache stamps, so a *scoped*
	 * invalidation trips it too: refreshAnalysisPanel() bumps the same global counter while
	 * meaning to invalidate usage-analysis state only, and carries the daily/full-year stamps
	 * across its bump for exactly that reason. A token refresh in flight across one of those is
	 * therefore discarded even though its inputs are fine — never wrong data, but a redundant
	 * parse, since that method's own trailing updateTokenStats() then starts a fresh run.
	 * Narrowing this wants a clear-generation the emptying writers (clearCache(),
	 * runLocalViewRegression()) bump and the scoped ones do not; deliberately not built here.
	 */
	isRefreshSuperseded(startedAtGeneration: number): boolean {
		if (this.host.stats.isCurrent(startedAtGeneration)) { return false; }
		this.host.log('Refresh superseded by a cache invalidation; discarding its results');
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
		return originGeneration === undefined || this.host.stats.isCurrent(originGeneration);
	}

	/** Publishes a detailed-stats result, stamped with the generation its inputs were gathered in. */
	private recordDetailedStats(stats: DetailedStats, originGeneration: number): void {
		this.host.stats.record('detailed', stats, originGeneration);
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
		this.host.statsLoading.set(result.partial);
		this.host.stats.record('daily', dailyStats, startedAtGeneration);
		// A partial (follower-budget) run did not read its whole window, so it cannot renew the
		// Efficiency sample; the merge then retires it as before.
		const { last30DaysStartMs, lastMonthStartMs } = computeUtcDateRanges(new Date());
		this.mergeIntoFullDailyStats(dailyStats, startedAtGeneration,
			result.partial ? undefined : { preloaded, discovered: result.discovered, cutoffMs: Math.min(last30DaysStartMs, lastMonthStartMs) });
		// Recorded *before* the panels publish, not after. _buildAnalysisUpdateData() and the
		// initial Usage Analysis payload both read monthBillingGroupCosts through
		// stats.detailed, and that accessor reads empty until this stamp lands — so
		// publishing first dropped the AI Billing Coverage section from the very refresh
		// that was holding the figure.
		this.recordDetailedStats(detailedStats, startedAtGeneration);

		this.host.statusBar.updateStatusBarAndTooltip(detailedStats);
		this.host.chartPanel.updateChartPanelIfOpen(silent);
		// Everything Details and Environmental show is known by now, so they are published before the
		// steps below: those took minutes on a machine with thousands of sessions (usage analysis and
		// fluency scoring run on every non-silent refresh, whether or not their panels are open), and
		// evaluateAndSurfaceInsights() can wait for the user to answer a toast. Until then both
		// panels sat on the loading screen, or on older numbers, while the status bar was already current.
		this.host.detailsPanel.updateDetailsPanelIfOpen(detailedStats, silent);
		this.host.environmentalPanel.updateEnvironmentalPanelIfOpen(detailedStats, silent);

		await this.host.usageAnalysisPanel.updateAnalysisPanelIfOpen(silent, preloaded, startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }
		await this.host.computeAndUploadFluencyScore(silent, preloaded, startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }

		// Before the insight pass, which can wait on a toast the user never answers.
		if (isLeader) { this.startLeaderBackgroundScans(); }
		await this.host.insights.evaluateAndSurfaceInsights(startedAtGeneration);
		if (this.isRefreshSuperseded(startedAtGeneration)) { return false; }

		this.host.log(`Updated stats - Today: ${detailedStats.today.tokens}, Last 30 Days: ${detailedStats.last30Days.tokens}`);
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
		await this.host.cacheManager.awaitInFlightCheckpoint();
		if (this.host.cacheManager.hasUnflushedCheckpointWork()) {
			await this.host.cacheManager.forceCheckpointCache();
		}
		if (this.host.cacheManager.hasUnflushedCheckpointWork()) {
			this.host.log('Pending cache checkpoint from a previous cycle could not be flushed; leaving checkpoint counters intact so this cycle retries it');
			return;
		}
		this.host.cacheManager.resetCheckpointCounters();
	}

	/** Core discover → parse → compute → render → persist pass for one refresh. */
	private async _runRefreshCore(silent: boolean, isLeader: boolean): Promise<DetailedStats | undefined> {
		this.host.log(isLeader ? 'Updating token stats (leader)...' : 'Updating token stats (follower)...');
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

		this.host._loadingEditors = [];
		this.host.sendLoadingPanelMessage({ command: 'loadingStep', step: 'discovering' });
		this.host.statusBar.showLoadingTooltipForStep('discovering', silent);

		// Streaming pipeline: discovery and parsing run concurrently.
		// Workers start processing files as each adapter batch arrives.
		const discoveredEditorSet = new Set<string>();
		const progressCallback = this.buildProgressCallback(silent, () =>
			[...discoveredEditorSet].map(name => ({ icon: this.getEditorIconForLoader(name), name }))
		);
		const missBudget = isLeader ? undefined : { remaining: StatsRefresher.FOLLOWER_MISS_BUDGET };
		const { sessionFiles, preloaded } = await busy.track('finding and reading sessions', () => this._preloadSessionFiles(fileLoadCutoffMs, progressCallback, discoveredEditorSet, missBudget, isLeader));
		if (!isLeader && preloaded.length < sessionFiles.length) {
			this.host.log(`Follower with cold cache: stats below are partial (${preloaded.length}/${sessionFiles.length} files within date range parsed within the follower budget). Will resync once the leader publishes its snapshot.`);
		}
		try {
			await this.host.startupNotices.storeDiscoveredEditorsAndNotify(discoveredEditorSet);
		} catch (error) {
			this.host.warn(`Failed to update seen-editor state: ${error}`);
		}

		this.host.sendLoadingPanelMessage({
			command: 'loadingStep', step: 'computing',
			percentage: EfficiencyPanel.REFRESH_STATS_STEP_PCT, label: l10n.t('loading.refresh.calculatingStats'),
		});
		this.host.statusBar.showLoadingTooltipForStep('computing', silent);

		// No per-file progress from here to the end of the save: keep the leader's locks alive meanwhile.
		const endBusy = this.host.cacheManager.beginRefreshBusy();
		const { stats: detailedStats, dailyStats } = await this.host.periodStats.calculateDetailedStats(undefined, preloaded);
		const published = await this.publishRefreshResult(
			{ detailedStats, dailyStats, preloaded, silent, isLeader, partial: (missBudget?.remaining ?? 0) < 0, discovered: sessionFiles }, startedAtGeneration,
		);
		endBusy();
		if (!published) { return undefined; }

		const refreshElapsedSec = ((Date.now() - refreshStartMs) / 1000).toFixed(1);
		this.host.log(`⏱️ Full refresh (${isLeader ? 'leader' : 'follower'}) completed in ${refreshElapsedSec}s: ${sessionFiles.length} session file(s) discovered, ${preloaded.length} loaded`);

		// Leader-only: a follower can still hold an older parse of a session, and would upload that.
		if (isLeader) { void this.host.usageUploader.upload(sessionFiles).then(() => this.host.syncedTotals.refresh()); }

		// Skip the one-time full-year backfill when this run's discovery can't be trusted to be
		// complete — see isDiscoveryUntrustworthyForBackfill() for why. Leader-only: unlike the
		// regular refresh above, calculateDailyStats() has no missBudget/follower awareness at all —
		// it reparses every discovered session file unconditionally. Running it on every follower
		// window's first refresh would launch a full, unbounded reparse in parallel with the leader's
		// own preload, defeating FOLLOWER_MISS_BUDGET's stampede protection and the very cold-boot
		// cost this PR exists to cut. A follower that skips this still renders correctly: every
		// full-year stats read elsewhere already fall back to the daily ones or computes its own
		// full-year data lazily on demand (e.g. when Chart is opened).
		if (isLeader && this.fullYearBackfillWanted() && !this.isDiscoveryUntrustworthyForBackfill(sessionFiles, preloaded)) {
			// Tracked (not just detached) so clearCache() can wait it out — see
			// _pendingFullYearBackfills' own doc comment.
			this.trackFullYearBackfill(this.host.periodStats.calculateDailyStats(365, sessionFiles));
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
	 * stats. The regression tool only needs its results in memory (the stats store) for
	 * that one verification pass, never on disk.
	 */
	private persistRefreshResult(isLeader: boolean): void {
		if (isLeader) {
			if (this.host.isSampleDataModeActive()) { return; }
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
				try { await this.host.cacheManager.saveAndAccountForRefresh(); }
				catch (err) { this.host.warn(`Failed to save cache: ${err}`); }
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
		this.host.cacheManager.startLeaderHeartbeat(isLeader);
		if (isLeader && !this.host.isSampleDataModeActive()) { await this.host.cacheManager.coordinateCrossHostParse(); }
	}

	stopRefreshHeartbeat(): void {
		this.host.cacheManager.stopLeaderHeartbeat();
	}

	/**
	 * Bounded retry chain for a follower window that started before a snapshot
	 * existed. Periodically reloads the shared snapshot; once the leader publishes
	 * fresher data, triggers a single recompute and stops. Capped to avoid looping.
	 */
	private scheduleFollowerResync(retriesLeft: number = StatsRefresher.FOLLOWER_RESYNC_MAX_RETRIES): void {
		if (this._followerResyncTimer) { return; }
		if (retriesLeft <= 0) { this.endProvisionalStats(); return; }
		this._followerResyncTimer = setTimeout(() => {
			this._followerResyncTimer = undefined;
			void (async () => {
				let merged = 0;
				try { merged = await this.host.cacheManager.loadSharedSnapshotIfChanged(); }
				catch { /* best-effort */ }
				if (merged > 0) {
					// Leader published fresher data — recompute once with the warm cache.
					void this.updateTokenStats(true, true);
					return;
				}
				this.scheduleFollowerResync(retriesLeft - 1);
			})();
		}, StatsRefresher.FOLLOWER_RESYNC_DELAY_MS);
		if (typeof this._followerResyncTimer.unref === 'function') { this._followerResyncTimer.unref(); }
	}

	buildProgressCallback(
		silent: boolean,
		getEditors?: () => { icon: string; name: string }[],
		send: (msg: object) => void = (msg) => this.host.sendLoadingPanelMessage(msg),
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
			this.host.cacheManager.noteRefreshProgress(); // keeps the leader's locks from looking hung
			const percentage = Math.round((completed / total) * 100);
			if (!silent) {
				// Only touch the status bar text when the rounded percentage actually
				// changes, to avoid needless status-bar relayout on every callback.
				// With numbers already on show they stay: a percentage in their place hid them for the whole refresh.
				if (percentage !== lastPercentage && !this.host.stats.detailed) {
					lastPercentage = percentage;
					this.host.statusBar.setStatusBarText(l10n.t('statusBar.analyzingLogs', percentage.toString()));
				}
			}
			if (!parsingStepNotified) {
				parsingStepNotified = true;
				const editors = getEditors?.() ?? [];
				this.host._loadingEditors = editors;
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
					if (!this.host.detailsPanel._detailsPanelIsLoading) {
						this.host.statusBar.showLoadingTooltipForStep('parsing', silent);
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
			this.host.stats.fullDaily, dailyStats, originGeneration, this.host.stats.generation,
		);
		if (!merged) { return; }
		// The refresh re-read every file in its window, so the Efficiency sample can take the same
		// splice the daily rows just did. Without it every refresh discarded the sample, and the next
		// Efficiency open had to walk all session files again on its own — minutes when that walk
		// collides with a running refresh.
		const sources = refreshWindow && this.spliceEfficiencySessionSources(refreshWindow);
		this.setFullDailyStats(merged, originGeneration, sources);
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
		const sample = this.host.stats.sessionSample;
		if (!sample) { return undefined; }
		// A discovery that hit an error may have missed files that still exist: drop nothing then.
		const discoveryHadError = this.host.sessionDiscovery.lastDiscoveryHadError;
		const discoveredKeys = new Set(discovered.map(f => _normalizePathForDedup(f)));
		return spliceSessionSample(sample.sources, preloaded, {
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
	 * `stats` passes them as `sampleSources`, renewing the sample instead of retiring it.
	 */
	setFullDailyStats(stats: DailyTokenStats[], startedAtGeneration: number, sampleSources?: EfficiencySessionSource[]): void {
		// An overtaken walk changes nothing, so it must not retire a newer sample either.
		if (!this.host.stats.record('fullDaily', stats, startedAtGeneration)) { return; }
		if (sampleSources) { this.setEfficiencySessionSample(sampleSources, startedAtGeneration); } else { this.host.stats.forget('sessionSample'); }
	}

	setEfficiencySessionSample(sources: EfficiencySessionSource[], startedAtGeneration: number): EfficiencySessionInput[] {
		const inputs = this.host.efficiencyPanel.toEfficiencySessionInputs(sources);
		this.host.stats.record('sessionSample', { inputs, sources }, startedAtGeneration);
		return inputs;
	}

	/** Takes the loading signs down when nothing more is coming: the scan failed, or a follower gave up waiting. */
	private endProvisionalStats(): void {
		if (!this.host.statsLoading.set(false)) { return; }
		const stats = this.host.stats.detailed;
		if (stats) { this.host.statusBar.updateStatusBarAndTooltip(stats); }
	}
}
