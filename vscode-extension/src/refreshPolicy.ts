/**
 * Pure pieces of the stats refresh: cache-generation checks, the shape of a preloaded session, how a
 * partial refresh merges into the full year, and when the Efficiency view has to be rebuilt.
 */
import { EFFICIENCY_BEHAVIOR_WEEKS } from '../../src/efficiencyViewBuilder';
import type { DailyTokenStats, DetailedStats, SessionFileCache, SessionFileDetails } from '../../src/types';

/**
 * Minimum time between memory-files filesystem scans (readdirSync/statSync across every
 * VS Code User root and workspace hash). Memory file hygiene changes slowly, so reusing a
 * recent scan avoids repeating a synchronous filesystem walk on every uncached recompute
 * (e.g. periodic Usage Analysis refreshes while the panel is open).
 */
export const MEMORY_FILES_SCAN_TTL_MS = 5 * 60 * 1000;

/** Local midnight `weeksBack` weeks ago: files modified before it are outside the Efficiency session sample. */
export function efficiencySampleCutoffMs(now: Date, weeksBack = EFFICIENCY_BEHAVIOR_WEEKS): number {
	return new Date(now.getFullYear(), now.getMonth(), now.getDate() - weeksBack * 7).getTime();
}

/** One parsed session file feeding the Efficiency view's session sample. */
export type EfficiencySessionSource = Pick<SessionFilePreload, 'sessionFile' | 'sessionData' | 'mtime'>;

/** Pre-loaded session file data shared across both analysis passes (detailed + usage analysis). */
export type SessionFilePreload = {
	sessionFile: string;
	mtime: number;
	fileSize: number;
	sessionData: SessionFileCache;
	wasCached: boolean;
	/** Only populated for files with interactions > 0 (avoids fetching details for empty sessions). */
	details?: SessionFileDetails;
};

/** The computed-stat caches that carry a generation stamp. */
export type ComputedStatsKey = 'detailed' | 'daily' | 'fullDaily' | 'usage' | 'sessionInputs' | 'memoryFiles';

/**
 * Whether a computed-stat cache stamped at `stampedGeneration` may still be read.
 *
 * The stamp is the cache generation in effect when the computation that produced the value
 * *started*, not when it finished, and that distinction is the whole point. A build already
 * running when the caches are cleared finishes afterwards and assigns its result — data
 * derived from the pre-clear session cache — so the presence of a value proves nothing about
 * whether it survived the clear. Stamping at the start makes such a result carry the old
 * generation, and this rejects it. An unstamped cache (`undefined`) is never current.
 */
export function isComputedStatsCurrent(
	stampedGeneration: number | undefined,
	currentGeneration: number,
): boolean {
	return stampedGeneration === currentGeneration;
}

/**
 * Whether a previous memory-files filesystem scan (readdirSync/statSync across every VS
 * Code User root and workspace hash) may be reused instead of re-walking the filesystem.
 *
 * `lastScannedAt` of `undefined` means no scan has ever completed, so it is never reusable.
 * Otherwise the cached result is reusable while `now - lastScannedAt` is still within
 * `ttlMs`, throttling a synchronous filesystem walk that would otherwise repeat on every
 * uncached recompute (e.g. periodic Usage Analysis refreshes while the panel is open).
 */
export function isMemoryFilesScanFresh(
	lastScannedAt: number | undefined,
	now: number,
	ttlMs: number,
): boolean {
	return lastScannedAt !== undefined && (now - lastScannedAt) < ttlMs;
}

/** The verified output of one refresh pass, as handed to publishRefreshResult(). */
export interface RefreshPublication {
	detailedStats: DetailedStats;
	dailyStats: DailyTokenStats[];
	preloaded: SessionFilePreload[];
	silent: boolean;
	isLeader: boolean;
	/** Files were left out (follower parse budget); the leader's snapshot still has to fill them in. */
	partial: boolean;
	/** Every session file this pass's discovery found, so a file missing from `preloaded` can be told apart from a deleted one. */
	discovered: string[];
}

/** The minimum of a webview panel this module needs in order to post to it. */
export interface PostablePanel { webview: { postMessage(msg: object): unknown } }

/**
 * A loading-screen sink that reports to whichever panel is live at send time, and drops
 * everything when none is.
 *
 * `getLive` is read per message rather than captured, so a build that outlives the panel that
 * started it keeps reporting to the panel the user is actually looking at. That is only sound
 * where at most one producer can be running — see `efficiencyLoadingSink()`, whose builds are
 * serialized — and it governs the loading screen only: rendering a *result* into a panel still
 * needs its own identity check, because a result belongs to the build that asked for it.
 */
export function makeLivePanelSink<P extends PostablePanel>(
	getLive: () => P | undefined,
): (msg: object) => void {
	return (msg: object) => {
		const live = getLive();
		if (!live) { return; }
		void live.webview.postMessage(msg);
	};
}

/**
 * Queues `build` behind `previous` so only one runs at a time.
 *
 * Returns the caller's result separately from the chain the next caller should queue behind.
 * The two differ in their failure handling on purpose: the result rejects so the caller can
 * render a failure, while the chain always resolves, so one failed build does not wedge every
 * build queued after it.
 */
export function chainBuild<T>(
	previous: Promise<unknown>,
	build: () => Promise<T>,
): { result: Promise<T>; chain: Promise<void> } {
	const result = previous.then(build, build);
	return { result, chain: result.then(() => undefined, () => undefined) };
}

/**
 * Keeps the per-model efficiency counters when a refreshed day replaces an
 * enriched one.
 *
 * The routine refresh path builds its days through `statsHelpers`'
 * `addToDailyEntry`, which computes volume but not `modelEfficiency` /
 * `editorModelEfficiency` — those come only from the fuller
 * `calculateDailyStats()` pass. Replacing the day wholesale therefore
 * stripped the newest days of exactly the data the Models tab and its editor
 * filter read, emptying recent comparisons after the first background
 * refresh. Carrying the counters forward keeps them at their last computed
 * value instead of dropping them; the next full pass recomputes them.
 *
 * The carried counters are therefore as old as the last full pass: a day whose
 * sessions changed since (a new session, a re-run with a different model, a
 * deleted log) keeps the previous pass's per-model split until that next full
 * pass. Volume — tokens, sessions, interactions, the per-editor split — always
 * comes from the refreshed day and is never carried. Bounded staleness on a
 * secondary breakdown beats the empty Models tab that dropping the field
 * produced.
 */
function carryForwardEnrichedFields(previous: DailyTokenStats | undefined, refreshed: DailyTokenStats): DailyTokenStats {
	if (!previous) { return refreshed; }
	if (!refreshed.modelEfficiency && previous.modelEfficiency) { refreshed.modelEfficiency = previous.modelEfficiency; }
	if (!refreshed.editorModelEfficiency && previous.editorModelEfficiency) { refreshed.editorModelEfficiency = previous.editorModelEfficiency; }
	return refreshed;
}

/**
 * Merges `incoming` day rows into the full-year `current` array, or refuses the merge.
 *
 * The destination's own stamp is not enough. `current` comes from a generation-guarded
 * accessor, so it is by construction current — but the rows being merged *into* it carry a
 * generation of their own, and a run that started before a clear can reach here after a
 * post-clear build has already repopulated the destination at the new generation. Merging
 * then splices pre-clear rows into a current-stamped array and leaves the stamp untouched,
 * so later reads accept the mixture as fully current. That is worse than no guard at all:
 * the scheme actively certifies corrupted data. Refusing the merge leaves the destination
 * holding only post-clear rows, which is what the clear asked for.
 *
 * Returns `undefined` when there is nothing to merge into or the input is superseded, so the
 * caller leaves the destination untouched rather than writing a partial result.
 */
export function mergeDailyStatsIntoFullYear(
	current: DailyTokenStats[] | undefined,
	incoming: DailyTokenStats[],
	originGeneration: number,
	currentGeneration: number,
): DailyTokenStats[] | undefined {
	if (!current) { return undefined; }
	if (!isComputedStatsCurrent(originGeneration, currentGeneration)) { return undefined; }
	const fullMap = new Map(current.map(d => [d.date, d]));
	for (const day of incoming) { fullMap.set(day.date, carryForwardEnrichedFields(fullMap.get(day.date), day)); }
	return Array.from(fullMap.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Decides what one automatic Efficiency-rebuild request should do.
 *
 * `requestedFor` collapses two requests raised at the same generation. It cannot see the build
 * queue, though, and a build sitting in that queue captures the live generation at the moment
 * it starts running — so its result already answers an invalidation raised before it started.
 * Close/reopen queues an initial build, `clearCache()` bumps the generation and asks for a
 * rebuild, and without `queuedBuilds` that rebuild runs a second full-year walk immediately
 * behind a queued build that was already going to produce post-clear data.
 *
 * A build that is already *running* counts only when it captured this same generation — see
 * `runningFor`. An earlier draft assumed a running build always captured an *older* one and could
 * never satisfy the invalidation, which is false: `clearCache()` bumps the generation and only
 * then awaits `updateTokenStats()`, so a build starting inside that await captures the *bumped*
 * generation, takes `queuedBuilds` back to zero on its way in, and is still running when the
 * rebuild is finally requested. Counting queued builds alone then starts a second full-year walk
 * behind a running build that was already going to produce exactly that payload. A running build
 * at an older generation still does not count: its result will be discarded.
 */
export function planEfficiencyRebuild(
	requestedFor: number | undefined,
	currentGeneration: number,
	queuedBuilds: number,
	completedFor?: number,
	runningFor?: number,
): 'start' | 'coalesce-onto-queued' | 'coalesce-onto-running' | 'already-built' | 'already-requested' {
	if (requestedFor === currentGeneration) { return 'already-requested'; }
	// A build that already *finished* at this generation answers the invalidation just as well as
	// one still queued. clearCache() requests its rebuild only after awaiting updateTokenStats(),
	// which is long enough for a queued build to start (dropping `queuedBuilds` to zero), capture
	// the bumped generation and complete — after which counting queued builds alone would start a
	// second full-year walk over data that is already current.
	if (completedFor === currentGeneration) { return 'already-built'; }
	if (queuedBuilds > 0) { return 'coalesce-onto-queued'; }
	return runningFor === currentGeneration ? 'coalesce-onto-running' : 'start';
}
