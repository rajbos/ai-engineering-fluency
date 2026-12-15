/**
 * When to fetch, re-check, restart or drop the Copilot server-side repository memories. Pure decisions;
 * the fetching and caching live with the caller.
 */
import { sameRepoSlug as _sameRepoSlug } from '../../src/copilotServerMemories';

/**
 * Minimum time between reads of a repository's server-side memory store.
 *
 * Far longer than {@link MEMORY_FILES_SCAN_TTL_MS} because this one costs a network round
 * trip to GitHub rather than a local filesystem walk, and a memory store only changes when
 * a coding-agent run stores something — on the order of hours, not minutes.
 */
export const SERVER_MEMORIES_FETCH_TTL_MS = 60 * 60 * 1000;

/**
 * Minimum time between background re-checks of the files server memories cite. The network read
 * is cached for {@link SERVER_MEMORIES_FETCH_TTL_MS}, but the checkout changes far more often;
 * a minute keeps deletions and restores visible without probing hundreds of paths on every render.
 */
export const SERVER_MEMORIES_RECHECK_MS = 60 * 1000;

/**
 * How long the silent GitHub session lookup may take before it is treated as "no session".
 *
 * A local, non-prompting call, so this is generous only to avoid flapping on a busy host —
 * its job is to make sure a stalled auth provider cannot leave the in-flight guard set and
 * silently disable the section for the rest of the session.
 */
export const SERVER_MEMORIES_AUTH_TIMEOUT_MS = 10 * 1000;

/**
 * VS Code's built-in **public** GitHub authentication provider.
 *
 * Named separately from `getGitHubAuthProviderId()`, which resolves to `github-enterprise`
 * when `github-enterprise.uri` is set. The memory feature is pinned to public GitHub at both
 * ends — it only parses github.com remotes and only calls api.githubcopilot.com — so it must
 * not pick up an Enterprise token that was never issued for that host.
 */
export const PUBLIC_GITHUB_AUTH_PROVIDER_ID = 'github';

/** Inputs to {@link decideServerMemoriesRefresh}, all read from tracker state at call time. */
export interface ServerMemoriesRefreshInputs {
	/** The `serverMemories.enabled` setting. */
	enabled: boolean;
	/** `owner/name` the workspace currently resolves to, or undefined for a non-GitHub folder. */
	currentRepo: string | undefined;
	/** Checkout root the workspace currently resolves to. */
	currentRepoRoot: string | undefined;
	/** `owner/name` the cached analysis belongs to. */
	cachedRepo: string | undefined;
	/**
	 * Checkout root the cached analysis was computed against. Part of the identity because
	 * the stale-citation counts are file-existence results from *that* tree: two worktrees of
	 * one repository share a slug but not their working files.
	 */
	cachedRepoRoot: string | undefined;
	/** When the cached analysis was stored. */
	fetchedAt: number | undefined;
	/** Whether a fetch is already running. */
	fetchInFlight: boolean;
	now: number;
	ttlMs: number;
}

/**
 * Whether a server-memory fetch that just settled should be followed by a fresh one. True when
 * the cache was invalidated while it ran (its generation is no longer current): its result was
 * discarded, and the refresh the invalidation triggered was refused because this request was
 * still in flight — so without a restart the new context would stay empty until an unrelated
 * refresh happened to come along.
 */
export function shouldRestartServerMemoriesFetch(requestGeneration: number, currentGeneration: number): boolean {
	return requestGeneration !== currentGeneration;
}

/**
 * Whether a view build should start a background re-check of the files server memories cite.
 * Pure, so the throttle is testable: a render never re-probes while one re-check is running, and
 * at most once per `intervalMs` otherwise — repeated view builds within that window reuse the
 * last analysis instead of re-probing hundreds of paths.
 */
export function shouldRecheckServerMemories(input: {
	hasResult: boolean;
	hasRepoRoot: boolean;
	inFlight: boolean;
	checkedAt: number | undefined;
	now: number;
	intervalMs: number;
}): boolean {
	if (!input.hasResult || !input.hasRepoRoot || input.inFlight) { return false; }
	return input.checkedAt === undefined || input.now - input.checkedAt >= input.intervalMs;
}

/**
 * Whether a cached server-memories analysis still belongs to the repository the workspace
 * resolves to *now*. The panel can stay open while workspace folders change, so a promote
 * button rendered for one repository must not draft a prompt — carrying that repository's
 * fact — that tells an agent to edit a repo-relative file in another. Both the slug and the
 * checkout root must match: two worktrees of one repository share a slug but not a tree.
 */
export function serverMemoriesDraftContextMatches(
	cached: { repo: string | undefined; repoRoot: string | undefined },
	current: { repo: string; repoRoot: string } | undefined,
): boolean {
	return Boolean(current && cached.repo && cached.repoRoot
		&& _sameRepoSlug(current.repo, cached.repo) && current.repoRoot === cached.repoRoot);
}

/**
 * Decide what a server-memories refresh pass should do, kept pure so the ordering rules can
 * be tested without a workspace, a network or a VS Code host — the same reason
 * {@link isMemoryFilesScanFresh} exists.
 *
 * The ordering is the whole point, and two orderings that look equivalent are not:
 *
 *  - **The repository is resolved before anything else is consulted.** The TTL answers "is
 *    *this repository's* store still fresh?", so checking it first lets a workspace switch
 *    keep showing the previous repository's memories until the hour elapses.
 *  - **A stale repository is cleared even while a fetch is in flight.** Returning early on
 *    the in-flight guard leaves the previous repository's analysis in place, so it keeps
 *    being rendered until that request *and* a later refresh both finish. Whether we may
 *    start a new request is a separate question from whether what we are showing is still
 *    the right repository's.
 */
export function decideServerMemoriesRefresh(input: ServerMemoriesRefreshInputs): { clearCache: boolean; startFetch: boolean } {
	// Switching the feature off must hide what was already fetched, not merely stop fetching.
	if (!input.enabled) { return { clearCache: true, startFetch: false }; }
	// A non-GitHub folder has no store to show, including any left over from a folder that did.
	if (!input.currentRepo) { return { clearCache: true, startFetch: false }; }

	const moved = input.cachedRepo !== undefined
		&& (input.cachedRepo !== input.currentRepo || input.cachedRepoRoot !== input.currentRepoRoot);
	// Drop the old context's result now; only the fetch itself has to wait for a free slot.
	if (moved) { return { clearCache: true, startFetch: !input.fetchInFlight }; }

	if (input.fetchInFlight) { return { clearCache: false, startFetch: false }; }
	const fresh = input.cachedRepo === input.currentRepo
		&& input.cachedRepoRoot === input.currentRepoRoot
		&& input.fetchedAt !== undefined
		&& (input.now - input.fetchedAt) < input.ttlMs;
	return { clearCache: false, startFetch: !fresh };
}
