/**
 * GitHub activity shown in Usage Analysis: repository PR statistics and cloud agent sessions. Serves
 * the on-disk snapshot first, refreshes it in the background, and drops everything when the signed-in
 * account changes (the activity scope).
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { AgentSessionsResult } from '../../../src/types';
import { collectAgentSessions } from '../agentSessionsService';
import {
	AGENT_TASKS_CACHE_SCHEMA_VERSION,
	AGENT_TASKS_REFRESH_INTERVAL_MS,
	type AgentTasksCacheEnvelope,
	canServeAgentTasksSnapshot,
	getAgentTasksCachePath,
	isAgentTasksEnvelopeUsable,
	isAgentTasksSnapshotFresh,
	readAgentTaskRecords,
	readAgentTasksSnapshot,
	reconcileAgentTaskRecords,
	writeAgentTasksSnapshot,
} from '../agentTasksCache';
import type { CacheManager } from '../cacheManager';
import { cloudAgentCreditsForMonth, utcMonthKey } from '../cloudAgentCredits';
import {
	buildGitHubActivityScope,
	deleteGitHubActivityCacheFiles,
	evictInactiveGitHubActivityScopes,
	GITHUB_ACTIVITY_MANUAL_REFRESH_COOLDOWN_MS,
	isManualRefreshAllowed,
} from '../githubActivityCache';
import {
	getConfiguredGitHubEnterpriseUri,
	getConfiguredGitHubWebOrigin,
	getGitHubApiEndpoints,
} from '../githubApiConfig';
import {
	discoverGitHubRepos,
	fetchRepoPrs,
	normalizeRepoKey,
	reconcileRepoPrRecords,
	type RepoPrInfo,
	type RepoPrRecord,
	type RepoPrStatsResult,
	summarizeRepoPrRecords,
	toCacheableRepoPrRecords,
} from '../githubPrService';
import type { PanelSlots } from '../panels/panelSlots';
import {
	canServeRepoPrSnapshot,
	getRepoPrCachePath,
	isRepoPrEnvelopeUsable,
	isRepoPrSnapshotFresh,
	pruneRepoPrRecords,
	readRepoPrRecords,
	readRepoPrSnapshot,
	REPO_PRS_CACHE_SCHEMA_VERSION,
	REPO_PRS_REFRESH_INTERVAL_MS,
	type RepoPrCacheEnvelope,
	shouldPreserveRepoPrSnapshotForEmptyDiscovery,
	shouldPublishRepoPrStats,
	writeRepoPrSnapshot,
} from '../repoPrCache';
import { withTimeout as _withTimeout } from '../utils/promises';
import { nextRepoLookupRetry, type RepoLookupRetry, repoRetryDecision, summarizeRepoLookupOutcome } from '../githubConnectionState';
import type { GitHubAccountService } from './githubAccountService';
import type { EfficiencyPanel } from '../panels/efficiencyPanel';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { UsageStatsService } from './usageStatsService';
import type { StatsRefresher } from './statsRefresher';

/** What {@link GitHubActivityService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface GitHubActivityServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly cacheManager: CacheManager;
	readonly context: vscode.ExtensionContext;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, '_describeAnalysisPanel' | 'analysisMessageReplay'>;
	readonly usageStats: Pick<UsageStatsService, '_lastCustomizationMatrix'>;
	/** GitHub sign-in, and the Copilot plan, quota and budgets of the signed-in accounts. */
	readonly github: Pick<GitHubAccountService, '_githubSignedOutByUser' | '_sessionRestorePromise' | 'githubSession' | 'readCurrentSessionSilently' | 'recordGitHubLookup' | 'retryFailedPlanLookup' | 'syncSilentGitHubSession'>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	readonly refresher: Pick<StatsRefresher, 'updateTokenStats'>;
	readonly efficiencyPanel: Pick<EfficiencyPanel, 'notifyEfficiencyValueSignals'>;
}

export class GitHubActivityService {
	// Cached PR stats result for the repos tab (mirrors the shared snapshot on disk)
	_lastRepoPrStats?: RepoPrStatsResult;
	// True while this window is refreshing the shared repository-PRs snapshot from the GitHub API
	private _repoPrRefreshInFlight = false;
	// A repository-PR refresh asked for while one was in flight (e.g. for a newly signed-in account
	// while the previous account's pass winds down); run once that pass has released its lock.
	private _repoPrRefreshQueued = false;
	// Back-off after a pass in which every repository failed with a connection problem (see repoRetryDecision).
	private _repoLookupRetry?: RepoLookupRetry;
	// Cached cloud agent sessions result for the cloud agent tab (mirrors the shared snapshot on disk)
	private _lastAgentSessionsData?: AgentSessionsResult;
	// Cloud-agent credits by UTC month, from the shared snapshot. They feed the month's GitHub
	// Copilot cost (GitHub's quota counts them; local session logs never do). Undefined until a
	// snapshot has been read, so stats built before then simply omit them.
	_cloudAgentCreditsByMonth?: Record<string, number>;
	// True while this window is refreshing the shared cloud-agent snapshot from the GitHub API
	private _agentSessionsRefreshInFlight = false;
	// Same as `_repoPrRefreshQueued`, for the cloud-agent snapshot.
	private _agentSessionsRefreshQueued = false;
	// When the user last asked for a manual GitHub-activity refresh, for the cooldown check
	private _lastManualGitHubActivityRefreshAt?: number;
	// The identity scope `_lastRepoPrStats`/`_lastAgentSessionsData` were collected under. The
	// on-disk caches are scoped by filename, but the in-memory copies are not — without this they
	// would survive an account or Enterprise-host switch and be published to the new session.
	private _githubActivityScopeInMemory?: string;
	// The API host `_githubActivityScopeInMemory` was registered under. A pass is no longer current once
	// the configured host differs, so its token is never sent to a newly configured host.
	private _githubActivityHostInMemory?: string;
	// Bumped whenever cached GitHub activity is deliberately discarded (Clear Cache, sign-out).
	// A refresh pass captures it at the start and re-checks before writing: the scope alone cannot
	// catch a Clear Cache, which discards the data without changing who is signed in.
	private _githubActivityGeneration = 0;

	constructor(private readonly host: GitHubActivityServiceHost) {}

	private repoPrStatsSince(): Date {
		const since = new Date();
		since.setDate(since.getDate() - 30);
		return since;
	}

	/**
	 * The identity a GitHub-activity cache file is scoped to: VS Code mode, the normalized GitHub
	 * host currently configured, and a non-reversible hash of the signed-in account.
	 *
	 * Every read and write of the PR and cloud-agent snapshots goes through this, so signing out,
	 * switching accounts, or repointing `github-enterprise.uri` lands on a different file rather
	 * than re-serving the previous identity's private data. The account label is hashed, never
	 * written in the clear, and the access token is never part of the scope at all.
	 */
	githubActivityScope(accountIdentity?: string): string {
		return buildGitHubActivityScope({
			cacheIdentifier: this.host.cacheManager.getCacheIdentifier(),
			hostname: getGitHubApiEndpoints().hostname,
			accountIdentity: accountIdentity
				?? this.host.github.githubSession?.account.label
				?? this.host.context.globalState.get<string>('github.username'),
		});
	}
	/**
	 * Note which identity the in-memory GitHub-activity snapshots belong to, discarding them when
	 * that identity has changed.
	 *
	 * The on-disk caches are scoped by filename, but `_lastRepoPrStats`/`_lastAgentSessionsData`
	 * and the replay buffer are not: without this, switching account or Enterprise host would keep
	 * publishing the previous identity's repository names, PR titles and counts to the panel until
	 * a revalidation happened to finish.
	 */
	/**
	 * Run one GitHub identity transition at a time.
	 *
	 * `onDidChangeSessions` fires independently per event: VS Code does not serialize two handler
	 * invocations just because each awaits its own work. Without this chain, an external sign-out
	 * and a following sign-in interleave, and whichever finishes last wins — so a purge resuming
	 * after the new account has signed in clears *its* snapshots, replay entries and in-flight
	 * generation. Queueing them keeps "last event wins" true in event order, not completion order.
	 */
	private _githubIdentityTransition: Promise<void> = Promise.resolve();

	_queueGitHubIdentityTransition(work: () => Promise<void>): Promise<void> {
		this._githubIdentityTransition = this._githubIdentityTransition
			.catch(() => undefined)
			.then(work)
			.catch((err) => this.host.warn(`GitHub identity transition failed: ${err}`));
		return this._githubIdentityTransition;
	}

	async _syncGitHubActivityScope(scope: string): Promise<void> {
		// Captured now, with the scope (which embeds the host), not after the await below.
		const hostname = getGitHubApiEndpoints().hostname;
		if (this._githubActivityScopeInMemory === scope) { return; }
		if (this._githubActivityScopeInMemory !== undefined) {
			await this._discardInMemoryGitHubActivity('the GitHub identity scope changed');
		}
		this._githubActivityScopeInMemory = scope;
		this._githubActivityHostInMemory = hostname;
	}

	/**
	 * Makes every refresh pass in flight stale at once, synchronously. Called the moment an auth
	 * change is accepted (session removed or switched in VS Code's Accounts menu), before the awaited
	 * state writes and the queued purge, so no pass starts another page or batch with the old token.
	 */
	invalidateInFlightGitHubActivity(): void {
		this._githubActivityGeneration++;
	}

	/**
	 * Whether the identity a refresh pass started under is still the current one.
	 *
	 * A collection pass spans many awaits and can easily outlive a sign-out, an account switch or
	 * a Clear Cache. Writing its snapshot afterwards would recreate a file that was deliberately
	 * deleted, under an identity that is no longer signed in — so both the write and the publish
	 * are gated on this.
	 */
	private _isGitHubActivityScopeCurrent(scope: string, generation: number): boolean {
		if (this.host.github._githubSignedOutByUser) { return false; }
		if (this._githubActivityGeneration !== generation) { return false; }
		if (this._githubActivityHostInMemory !== undefined && this._githubActivityHostInMemory !== getGitHubApiEndpoints().hostname) { return false; }
		// Compare against the scope actually in effect, not a freshly recomputed one. Recomputing
		// goes through `this.githubSession`, which lags an account switch until the auth event
		// lands — so the new account's own, perfectly valid pass would fail this check and be
		// thrown away, leaving that account stuck on the empty state. `_syncGitHubActivityScope()`
		// records the resolved identity at the start of every pass, which is the right answer here.
		return (this._githubActivityScopeInMemory ?? this.githubActivityScope()) === scope;
	}

	/** Forget the in-memory GitHub-activity snapshots (and their replay copies) for this window. */
	async _discardInMemoryGitHubActivity(reason: string): Promise<void> {
		this._lastRepoPrStats = undefined;
		this._lastAgentSessionsData = undefined;
		this._cloudAgentCreditsByMonth = undefined;
		this._githubActivityScopeInMemory = undefined;
		// The retry back-off belonged to the discarded activity: signing back in must refresh at once.
		this._repoLookupRetry = undefined;
		this.host.usageAnalysisPanel.analysisMessageReplay.forget('repoPrStats', 'agentSessions');
		// Any pass already in flight belongs to the generation being discarded, so its result must
		// not be written or published afterwards — otherwise a clear would visibly undo itself.
		this._githubActivityGeneration++;
		this.host.log(`🔐 Discarded the in-memory GitHub activity snapshots — ${reason}`);
		// Clearing the host's copies is not enough. The Usage Analysis panel is created with
		// `retainContextWhenHidden`, so its own `repoPrStatsData`/`agentSessionsData` survive this
		// and would keep the previous identity's repository names and counts on screen — the very
		// leak the scoping exists to prevent, one layer up. Pushing an empty snapshot replaces
		// those rows and, because it carries no `fetchedAt`, re-arms the panel's lazy loader so the
		// new identity's tab actually asks for its own data.
		if (!this.host.panels.analysis) { return; }
		const since = new Date();
		since.setDate(since.getDate() - 30);
		const authenticated = Boolean(this.host.github.githubSession) && !this.host.github._githubSignedOutByUser;
		await this.publishRepoPrStats(this.buildEmptyRepoPrStatsResult(since, authenticated));
		await this.publishAgentSessions(this.buildEmptyAgentSessionsResult(since, authenticated));
	}

	/**
	 * Forget one identity's GitHub activity completely: its cache files, this window's in-memory
	 * snapshots, the retained replay messages and the open panel's rows.
	 *
	 * Shared by the explicit sign-out and the externally-revoked-session path so the two cannot
	 * drift — leaving the files behind in either case means that account's private activity is
	 * served straight back the next time anyone signs into it.
	 */
	async _purgeGitHubActivityScope(scope: string, reason: string): Promise<void> {
		// Invalidate *before* unlinking. A refresh that has already passed its pre-write guard can
		// otherwise rename its snapshot back into place between the unlink and the generation bump,
		// and then pass its post-write guard too — leaving the signed-out account's cache on disk
		// after a purge that reported success. Bumping first means no in-flight pass can survive,
		// so the only file left to remove is one that was already there.
		await this._discardInMemoryGitHubActivity(reason);
		try {
			const removed = await deleteGitHubActivityCacheFiles(this.host.context.globalStorageUri.fsPath, scope);
			this.host.log(`Removed ${removed} cached GitHub activity file(s) for the signed-out account`);
		} catch (err) {
			this.host.warn(`Failed to remove cached GitHub activity on sign-out: ${err}`);
		}
	}

	/**
	 * Delete a snapshot an in-flight write recreated after the cache was deliberately discarded.
	 *
	 * The scope/generation guard runs before the write, but the write itself is awaited: a sign-out,
	 * an account switch or a Clear Cache landing inside it means the atomic rename has just put the
	 * file back. Best-effort — a file that cannot be removed is still never published, and the next
	 * Clear Cache or inactive-scope eviction sweeps it.
	 */
	private async _removeResurrectedActivitySnapshot(cachePath: string, label: string): Promise<void> {
		this.host.log(`🔐 Discarding the ${label} refresh — the identity or cache generation changed while it was being written`);
		try {
			await fs.promises.rm(cachePath, { force: true });
		} catch (err) {
			this.host.warn(`Failed to remove the resurrected ${label} snapshot: ${err}`);
		}
	}

	/**
	 * Whether the snapshot read *under the lock* already satisfies this pass, so it can stand down.
	 *
	 * A normal pass measures against the hourly TTL; a forced one against the short manual cooldown,
	 * which is how that cooldown reaches windows that cannot see each other's clicks. Either way the
	 * envelope must also be **usable** — one with the wrong schema or a narrower window carries a
	 * perfectly fresh `fetchedAt` and nothing this panel can render, so treating it as refreshed
	 * would make Refresh now a no-op in exactly the situation a user reaches for it.
	 */
	private _repoPrSnapshotAlreadyRefreshed(envelope: RepoPrCacheEnvelope | undefined, since: Date, force: boolean): boolean {
		if (!force) { return canServeRepoPrSnapshot(envelope, since, Date.now()); }
		return isRepoPrEnvelopeUsable(envelope, since)
			&& isRepoPrSnapshotFresh(envelope?.fetchedAt, Date.now(), GITHUB_ACTIVITY_MANUAL_REFRESH_COOLDOWN_MS);
	}

	/**
	 * The cloud-agent equivalent of {@link _repoPrSnapshotAlreadyRefreshed}. Usability matters more
	 * here: a **v2** envelope left by an older extension has a fresh `fetchedAt` and no task records
	 * at all, so without that check Refresh now would decline to perform the very v3 rebuild the
	 * migration depends on until the timestamp aged out.
	 */
	private _agentTasksSnapshotAlreadyRefreshed(envelope: AgentTasksCacheEnvelope | undefined, since: Date, force: boolean): boolean {
		if (!force) { return canServeAgentTasksSnapshot(envelope, since, Date.now()); }
		return isAgentTasksEnvelopeUsable(envelope, since)
			&& isAgentTasksSnapshotFresh(envelope?.fetchedAt, Date.now(), GITHUB_ACTIVITY_MANUAL_REFRESH_COOLDOWN_MS);
	}

	/** Path of the cross-window Repository PRs snapshot shared by every window of this VS Code edition. */
	private repoPrCachePath(accountIdentity?: string): string {
		return getRepoPrCachePath(this.host.context.globalStorageUri.fsPath, this.githubActivityScope(accountIdentity));
	}

	/** An empty snapshot — `fetchedAt: ''` marks "never fetched", which the panel renders as pending. */
	private buildEmptyRepoPrStatsResult(since: Date, authenticated: boolean): RepoPrStatsResult {
		return { repos: [], authenticated, since: since.toISOString(), fetchedAt: '' };
	}

	/**
	 * Remember and push a snapshot to the analysis panel, if one is open. The refresh interval is
	 * stamped on here so the panel can show when the next refresh is due without duplicating the
	 * cache policy.
	 */
	private async publishRepoPrStats(result: RepoPrStatsResult): Promise<void> {
		// A refresh already in flight when the user signs out finishes with an authenticated result,
		// and publishing it would repopulate both the Repository PRs tab and the Efficiency Value
		// cards that the sign-out just cleared. The guard in maybeRefreshRepoPrStats() only covers
		// refreshes that have not started yet, so drop the late result here.
		if (!shouldPublishRepoPrStats(result, this.host.github._githubSignedOutByUser)) {
			this.host.log('🔎 Dropping an authenticated repository PR result — the user signed out while it was in flight');
			return;
		}
		const stamped: RepoPrStatsResult = { ...result, refreshIntervalMs: REPO_PRS_REFRESH_INTERVAL_MS };
		this._lastRepoPrStats = stamped;
		const { delivered, wasReady } = await this.host.usageAnalysisPanel.analysisMessageReplay.publish('repoPrStats', { command: 'repoPrStatsLoaded', data: stamped });
		this.host.log(`🔎 Repository PR stats posted for ${stamped.repos.length} repo(s) (delivered=${delivered}, webviewReady=${wasReady}, ${this.host.usageAnalysisPanel._describeAnalysisPanel()})`);

		// The Efficiency view's Value tab is derived from this same snapshot, and it is routinely
		// rendered before Repository PRs are loaded from the Usage Analysis panel. Push a
		// Value-only update so its "no data" hint doesn't persist until an explicit Refresh click
		// (showEfficiency() deliberately doesn't recompute on reveal, and `retainContextWhenHidden`
		// means revealing a hidden panel re-renders nothing).
		await this.host.efficiencyPanel.notifyEfficiencyValueSignals();
	}

	/**
	 * Show Repository PR stats in the analysis panel.
	 *
	 * This never calls GitHub itself: it serves the shared hourly snapshot (see `repoPrCache.ts`)
	 * so opening the tab is instant and costs no API calls, then asks for a refresh, which only
	 * happens if the snapshot is stale *and* this window wins the repo-PRs lock.
	 */
	async loadRepoPrStats(): Promise<void> {
		if (!this.host.panels.analysis) { return; }

		const since = this.repoPrStatsSince();
		this.host.log('🔎 Loading repository PR stats (last 30 days)…');
		try {
			await this.collectAndPublishRepoPrStats(since);
		} catch (err) {
			// Guarantee a post-back on every failure path — otherwise the webview stays on
			// "Loading…" forever and dispatch() dedup silently swallows every retry.
			// publish() routes through analysisMessageReplay, which retains the payload and
			// tolerates the panel being disposed mid-flight (postMessage on a disposed webview
			// resolves false instead of throwing).
			this.host.error('Failed to load repository PR stats', err);
			const fallback = this._lastRepoPrStats ?? this.buildEmptyRepoPrStatsResult(since, !this.host.github._githubSignedOutByUser);
			// The webview renders the error box in place of the repo table whenever `error` is
			// set, even if `repos` is populated — so only surface it when there is no cached data
			// to fall back to. A transient snapshot-read/timeout failure would otherwise blank out
			// perfectly good previously-loaded PR data behind a "failed to load" message.
			const message = err instanceof Error ? err.message : String(err);
			await this.publishRepoPrStats(fallback.repos.length > 0 ? fallback : { ...fallback, error: message });
		}
	}

	/**
	 * The session the Repository PRs and Cloud Agent loaders publish for. `syncSilentGitHubSession()`
	 * returns undefined not only when there is no session but also when another session lookup was
	 * running at the same time (it then adopts nothing). Treating that as "signed out" published an
	 * "authentication required" snapshot over a refresh that was fetching with a perfectly good
	 * session, so the tab flipped between the two. In that case re-read VS Code's current session
	 * silently, without adopting it: never the extension's cached `githubSession`, which during an
	 * account switch can still be the previous account and would serve that account's private
	 * snapshot. Only no session at all (or an explicit sign-out) is reported as signed out.
	 */
	private async resolveActivitySession(): Promise<vscode.AuthenticationSession | undefined> {
		const session = await this.host.github.syncSilentGitHubSession();
		if (session || this.host.github._githubSignedOutByUser) { return session; }
		// Guarded by the account service's lookup sequence: an answer superseded by yet another account
		// change is discarded, so a stale account's scope is never registered here.
		return this.host.github.readCurrentSessionSilently();
	}

	private async collectAndPublishRepoPrStats(since: Date): Promise<void> {
		if (this.host.github._githubSignedOutByUser) {
			await this.publishRepoPrStats(this.buildEmptyRepoPrStatsResult(since, false));
			return;
		}

		const session = await this.resolveActivitySession();
		if (!session) {
			await this.publishRepoPrStats(this.buildEmptyRepoPrStatsResult(since, false));
			return;
		}

		// Drops `_lastRepoPrStats` when it belongs to a different account or host, so the line
		// below can never publish the previous identity's data to this session.
		// Scope from the session that was just resolved, not from `this.githubSession`: on an account
		// switch the field still holds the previous account until the auth listener catches up, and
		// reading through it would serve — and publish — the previous identity's private snapshot.
		const scope = this.githubActivityScope(session.account.label);
		await this._syncGitHubActivityScope(scope);
		const generation = this._githubActivityGeneration;

		await this.publishRepoPrStats(this._lastRepoPrStats ?? this.buildEmptyRepoPrStatsResult(since, true));
		const snapshot = await _withTimeout(
			readRepoPrSnapshot(this.repoPrCachePath(session.account.label)),
			10_000,
			'Reading the repository PRs snapshot',
		);
		// The read is awaited, so a sign-out, an account switch or a Clear Cache can land in the
		// middle of it. Publishing afterwards would put back exactly what was just discarded.
		if (isRepoPrEnvelopeUsable(snapshot, since) && this._isGitHubActivityScopeCurrent(scope, generation)) {
			await this.publishRepoPrStats(snapshot!.data);
		}

		void this.maybeRefreshRepoPrStats().catch((err) => {
			this.host.warn(`Repository PRs refresh scheduling failed: ${err}`);
		});
	}

	/**
	 * Whether a repository-PR refresh should run, and if so whether it skips the snapshot's
	 * freshness: undefined to stand down, true to skip, false to run under the usual TTL rules.
	 * After an all-failed pass, retries follow a bounded schedule instead of the snapshot's TTL.
	 * A forced (user-triggered) or due-retry refresh skips the TTL check only — it still respects
	 * the cross-window lock, so two windows can never collect the same data at once.
	 */
	private async repoRefreshFreshnessGate(scope: string, cachePath: string, since: Date, force: boolean): Promise<boolean | undefined> {
		const retry = repoRetryDecision(this._repoLookupRetry, scope, Date.now());
		if (force || retry === 'due') { return true; }
		if (retry === 'wait') { return undefined; }
		return canServeRepoPrSnapshot(await readRepoPrSnapshot(cachePath), since, Date.now()) ? undefined : false;
	}

	/**
	 * Refresh the Repository PRs snapshot from the GitHub API, if it is due.
	 *
	 * Collecting it costs a PR-list call (plus a commit-messages call per PR to detect
	 * co-authored-by AI) for every discovered repo, so it is deliberately rationed: at most once
	 * every REPO_PRS_REFRESH_INTERVAL_MS, and only in the window that wins the repo-PRs lock — the
	 * other windows read that window's snapshot from global storage instead of repeating the calls.
	 * Runs on extension start and on every cache refresh cycle (both leader-gated), plus whenever
	 * the Repository PRs tab is opened.
	 */
	async maybeRefreshRepoPrStats(force = false): Promise<boolean> {
		// The periodic GitHub refresh is also when a failed budget lookup gets another chance (bounded).
		this.host.github.retryFailedPlanLookup();
		if (this.host.github._githubSignedOutByUser) { return false; }
		// Not dropped: the pass in flight may belong to an account that was just signed out of and
		// will be discarded, which would leave the new account's tab empty until some later refresh.
		if (this._repoPrRefreshInFlight) { this._repoPrRefreshQueued = true; return false; }
		const since = this.repoPrStatsSince();
		// The cache file is scoped to the signed-in account, so the session has to be resolved
		// before a path is picked — otherwise the very first pass after startup would read and
		// write the "not signed in yet" scope instead of this account's.
		// Through the account service's guarded read: an answer that a host change, sign-out or newer
		// lookup overtook is discarded, so the old host's token is never registered under the new host.
		const session = await this.host.github.readCurrentSessionSilently();
		if (!session) { return false; }
		// Register the resolved scope *before* capturing the generation. The freshness guard compares
		// against `_githubActivityScopeInMemory`, so a pass started for a newly switched account
		// while that field still named the previous identity would fail its own guard and be thrown
		// away — leaving the new account on an empty panel until some later refresh happened to run
		// after the auth event. The serve paths already did this; the refresh paths did not.
		await this._syncGitHubActivityScope(this.githubActivityScope(session.account.label));
		const scope = this.githubActivityScope(session.account.label);
		const generation = this._githubActivityGeneration;
		const cachePath = getRepoPrCachePath(this.host.context.globalStorageUri.fsPath, scope);
		const skipFreshness = await this.repoRefreshFreshnessGate(scope, cachePath, since, force);
		if (skipFreshness === undefined) { return false; }

		let acquired = false;
		try { acquired = await this.host.cacheManager.acquireRepoPrLock(scope); }
		catch (err) { this.host.warn(`Failed to acquire repo-PRs lock: ${err}`); }
		if (!acquired) {
			this.host.log('⏭️ Repository PRs refresh skipped — another window is refreshing the shared snapshot');
			return false;
		}

		// Re-check under the lock. The check before acquiring it can be beaten: another window may
		// have been mid-refresh then and finished while this one waited, so a second full listing
		// would run against a snapshot that is already fresh — precisely the duplicated API spend
		// the lock exists to prevent. A forced pass measures against the manual cooldown instead of
		// the hourly TTL, because the per-window cooldown cannot see another window's clicks.
		const underLock = await readRepoPrSnapshot(cachePath);
		if (this._repoPrSnapshotAlreadyRefreshed(underLock, since, skipFreshness)) {
			this.host.log('⏭️ Repository PRs refresh skipped — another window refreshed the shared snapshot while this one waited for the lock');
			try { await this.host.cacheManager.releaseRepoPrLock(scope); }
			catch (err) { this.host.warn(`Failed to release repo-PRs lock: ${err}`); }
			// Standing down is not a reason to keep showing the old numbers. The leader's snapshot
			// is already in hand, so publish it rather than leaving this window on the stale one
			// until its tab is loaded again. Guarded like every other publish.
			if (underLock && this._isGitHubActivityScopeCurrent(scope, generation)) {
				await this.publishRepoPrStats(underLock.data);
			}
			return false;
		}

		this._repoPrRefreshInFlight = true;
		// Heartbeat the lock: a slow API pass must not look stale to another window, which would
		// let it start the same collection in parallel.
		const heartbeat = setInterval(() => { void this.host.cacheManager.renewRepoPrLock(scope); }, 60 * 1000);
		try {
			await this.refreshRepoPrStatsSnapshot(session.accessToken, session.account.label, since, cachePath, scope, generation);
		} catch (err) {
			this.host.warn(`Repository PRs refresh failed: ${err}`);
		} finally {
			clearInterval(heartbeat);
			this._repoPrRefreshInFlight = false;
			try { await this.host.cacheManager.releaseRepoPrLock(scope); }
			catch (err) { this.host.warn(`Failed to release repo-PRs lock: ${err}`); }
		}
		this.runQueuedRepoPrRefresh();
		return true;
	}

	/**
	 * Revalidate one repository against the authoritative `state=all` listing, reusing every cached
	 * PR whose `updated_at` still matches exactly and recomputing only the rest.
	 */
	private async revalidateRepoPrs(
		owner: string, repo: string, token: string, since: Date, userLogin: string | undefined,
		cachedRecords: RepoPrRecord[], webOrigin: string, isCurrent: () => boolean,
	): Promise<{ info: RepoPrInfo; records: RepoPrRecord[]; lookup: { statusCode?: number; error?: string } }> {
		const { prs, statusCode, error, complete } = await fetchRepoPrs(owner, repo, token, since, undefined, undefined, () => !isCurrent());
		// An errored listing tells us nothing about which PRs still exist, so it is not allowed to
		// reconcile anything away — and the row it produces is explicitly a lower bound. The pages
		// it *did* return before failing are still real PRs, so they are counted: discarding them
		// would understate the repo for no gain.
		const listingComplete = complete && !error;
		const reconciled = reconcileRepoPrRecords(cachedRecords, prs, { listingComplete, since });
		this.host.log(
			`🔎 Fetched ${prs.length} PR(s) for ${owner}/${repo}${error ? ` — ${error}` : ''}`
			+ ` (cache: ${reconciled.reused} reused, ${reconciled.recomputed} recomputed`
			+ `, ${reconciled.removed} removed, ${reconciled.retainedUnverified} retained unverified)`,
		);
		const info: RepoPrInfo = {
			owner, repo, repoUrl: `${webOrigin}/${owner}/${repo}`,
			// Counted from the listing alone. A retained-unverified record is kept for the cache but
			// never added here: it might name a PR that has since been deleted, and counting it
			// would turn the advertised lower bound into a possible overcount.
			...summarizeRepoPrRecords(reconciled.listed, userLogin),
			partial: !listingComplete,
			error,
		};
		// The HTTP status rides along for the connection-health check only; it is never published.
		return { info, records: toCacheableRepoPrRecords(reconciled.records), lookup: { statusCode, error } };
	}

	/**
	 * Lists every workspace repository's PRs, reporting progress. Returns undefined when the pass
	 * became stale (sign-out, here or in VS Code's Accounts menu, an account switch or a Clear
	 * Cache): it stops right there instead of running every remaining repository's requests
	 * against a revoked token, each waiting out its timeout.
	 */
	private async listWorkspaceRepoPrs(
		repos: ReadonlyArray<{ owner: string; repo: string }>,
		ctx: { token: string; since: Date; userLogin: string | undefined; webOrigin: string; existingSnapshot: RepoPrCacheEnvelope | undefined },
		isCurrent: () => boolean,
	): Promise<{ results: RepoPrInfo[]; records: Record<string, RepoPrRecord[]>; lookups: Array<{ statusCode?: number; error?: string }> } | undefined> {
		const results: RepoPrInfo[] = [];
		const lookups: Array<{ statusCode?: number; error?: string }> = [];
		const records: Record<string, RepoPrRecord[]> = {};
		for (let i = 0; i < repos.length; i++) {
			if (!isCurrent()) {
				this.host.log('🔎 Repository PRs refresh stopped — the GitHub identity changed, or the cache was cleared, while it ran');
				return undefined;
			}
			const { owner, repo } = repos[i];
			this.host.log(`🔎 Fetching PRs for ${owner}/${repo} (${i + 1}/${repos.length})…`);
			const repoKey = normalizeRepoKey(owner, repo);
			const { info, records: repoRecords, lookup } = await this.revalidateRepoPrs(
				owner, repo, ctx.token, ctx.since, ctx.userLogin, readRepoPrRecords(ctx.existingSnapshot, repoKey), ctx.webOrigin, isCurrent,
			);
			results.push(info);
			lookups.push(lookup);
			if (repoRecords.length > 0) { records[repoKey] = repoRecords; }
			await this.host.usageAnalysisPanel.analysisMessageReplay.publish('repoPrStats', { command: 'repoPrStatsProgress', total: repos.length, done: i + 1 });
		}
		return { results, records, lookups };
	}

	/** Feeds the pass's verdict on the GitHub connection into the warning bar's state. */
	private recordRepoLookupOutcome(lookups: ReadonlyArray<{ statusCode?: number; error?: string }>, isCurrent: () => boolean): boolean {
		const outcome = summarizeRepoLookupOutcome(lookups);
		if (!outcome || !isCurrent()) { return false; }
		this.host.github.recordGitHubLookup('repos', outcome.ok ? { ok: true } : outcome.failure);
		return !outcome.ok;
	}

	/** Collect the snapshot from every discovered workspace repo, write it to disk and publish it. */
	private async refreshRepoPrStatsSnapshot(token: string, userLogin: string | undefined, since: Date, cachePath: string, scope: string, generation: number): Promise<void> {
		const workspacePaths = this._buildWorkspacePaths();
		const discoveryStart = Date.now();
		const repos = await discoverGitHubRepos(workspacePaths, getConfiguredGitHubEnterpriseUri());
		this.host.log(`🔎 Refreshing repository PRs snapshot: discovered ${repos.length} GitHub repo(s) across ${workspacePaths.length} workspace path(s) in ${((Date.now() - discoveryStart) / 1000).toFixed(1)}s`);
		const existingSnapshot = await readRepoPrSnapshot(cachePath);
		if (shouldPreserveRepoPrSnapshotForEmptyDiscovery(existingSnapshot, since, repos.length)) {
			// Guarded like the write below: this republishes data read before the awaits above, and
			// must not reach the panel if the identity changed or the cache was cleared meanwhile.
			if (this._isGitHubActivityScopeCurrent(scope, generation)) {
				this.host.log('🔎 Repository PR discovery found no workspace repos; preserving the existing shared snapshot');
				await this.publishRepoPrStats(existingSnapshot!.data);
			}
			return;
		}
		await this.host.usageAnalysisPanel.analysisMessageReplay.publish('repoPrStats', { command: 'repoPrStatsProgress', total: repos.length, done: 0 });

		const webOrigin = getConfiguredGitHubWebOrigin();
		const isCurrent = (): boolean => this._isGitHubActivityScopeCurrent(scope, generation);
		const collected = await this.listWorkspaceRepoPrs(repos, { token, since, userLogin, webOrigin, existingSnapshot }, isCurrent);
		if (!collected) { return; }
		const { results, records } = collected;
		const connectionFailed = this.recordRepoLookupOutcome(collected.lookups, isCurrent);
		if (isCurrent()) { this._repoLookupRetry = nextRepoLookupRetry(this._repoLookupRetry, scope, connectionFailed, Date.now()); }

		const fetchedAt = new Date().toISOString();
		const result: RepoPrStatsResult = {
			repos: results, authenticated: true, since: since.toISOString(), fetchedAt,
			partial: results.some((repo) => repo.partial),
		};

		// Sign-out, an account/host switch or a Clear Cache may have happened while this pass ran.
		// Writing now would recreate a deliberately deleted file under a stale identity.
		if (!this._isGitHubActivityScopeCurrent(scope, generation)) {
			this.host.log('🔎 Repository PRs snapshot discarded — the GitHub identity changed, or the cache was cleared, while it was being collected');
			return;
		}

		// A pass in which every repository failed with a connection problem is published here but not
		// saved as the shared snapshot: saved, it would count as fresh for an hour and other windows
		// (or this one after a restart) would serve it without knowing the connection failed, and it
		// would replace good data. Left unsaved, the next refresh simply tries again.
		if (connectionFailed) {
			this.host.log('🔎 Repository PRs snapshot not saved — every repository failed with a connection problem');
			await this.publishRepoPrStats(result);
			return;
		}

		const pruned = pruneRepoPrRecords(records);
		if (pruned.evicted > 0) { this.host.log(`🔎 Repository PRs cache evicted ${pruned.evicted} record(s) to stay within its storage budget`); }
		try {
			await writeRepoPrSnapshot(cachePath, {
				schemaVersion: REPO_PRS_CACHE_SCHEMA_VERSION,
				fetchedAt,
				since: result.since,
				data: result,
				prs: pruned.prs,
			});
		} catch (err) {
			this.host.warn(`Failed to write repository PRs snapshot: ${err}`);
		}

		this.host.log(`🔎 Repository PRs snapshot: ${results.length} repo(s)${result.partial ? ' (partial — some listings were incomplete)' : ''}`);
		// Re-check *after* the write, not just before it: a Clear Cache or an identity change during
		// the atomic write means the rename has just recreated a file that was deliberately deleted,
		// and publishing would put the discarded result back on screen too. Remove the file we
		// resurrected and drop the result instead.
		if (!this._isGitHubActivityScopeCurrent(scope, generation)) {
			await this._removeResurrectedActivitySnapshot(cachePath, 'repository PRs');
			return;
		}
		await this.publishRepoPrStats(result);
	}

	/** Window the cloud-agent snapshot covers: the last 30 days, matching the other GitHub panels. */
	private agentSessionsSince(): Date {
		const since = new Date();
		since.setDate(since.getDate() - 30);
		return since;
	}

	/** Path of the cross-window cloud-agent snapshot shared by every window of this VS Code edition. */
	private agentTasksCachePath(accountIdentity?: string): string {
		return getAgentTasksCachePath(this.host.context.globalStorageUri.fsPath, this.githubActivityScope(accountIdentity));
	}

	/** An empty snapshot — `fetchedAt: ''` marks "never fetched", which the panel renders as pending. */
	private buildEmptyAgentSessionsResult(since: Date, authenticated: boolean): AgentSessionsResult {
		return {
			repos: [], totalTasks: 0, totalSessions: 0, totalCredits: 0, totalPremiumRequests: 0,
			authenticated, since: since.toISOString(), fetchedAt: '',
			accountTasksAvailable: false, partial: false,
		};
	}

	/**
	 * Remember and push a snapshot to the analysis panel, if one is open. The refresh interval is
	 * stamped on here so the panel can show when the next refresh is due without duplicating the
	 * cache policy.
	 */
	private async publishAgentSessions(result: AgentSessionsResult): Promise<void> {
		const stamped: AgentSessionsResult = { ...result, refreshIntervalMs: AGENT_TASKS_REFRESH_INTERVAL_MS };
		this._lastAgentSessionsData = stamped;
		// An empty placeholder (never fetched) says nothing about credits and must not wipe a figure
		// already loaded from the on-disk snapshot.
		if (stamped.fetchedAt) { this.adoptCloudAgentCredits(stamped.creditsByMonth); }
		const { delivered, wasReady } = await this.host.usageAnalysisPanel.analysisMessageReplay.publish('agentSessions', { command: 'agentSessionsLoaded', data: stamped });
		this.host.log(`🤖 Cloud agent snapshot posted (${stamped.repos.length} repo(s), delivered=${delivered}, webviewReady=${wasReady})`);
	}

	/**
	 * Remember the snapshot's per-month cloud-agent credits. When this month's figure changes, the
	 * already-built month stats are stale, so recompute them (silent, and skipped if a refresh is
	 * already running) — at most once an hour, as the snapshot itself only refreshes that often.
	 */
	private adoptCloudAgentCredits(creditsByMonth: Record<string, number> | undefined): void {
		const month = utcMonthKey(new Date()) ?? '';
		const before = cloudAgentCreditsForMonth(this._cloudAgentCreditsByMonth, month);
		this._cloudAgentCreditsByMonth = creditsByMonth ?? {};
		if (cloudAgentCreditsForMonth(this._cloudAgentCreditsByMonth, month) === before) { return; }
		void this.host.refresher.updateTokenStats(true, true).catch((err) => this.host.warn(`Refreshing stats after the cloud-agent snapshot changed failed: ${err}`));
	}

	/**
	 * Read this month's cloud-agent credits from the shared on-disk snapshot when no snapshot has
	 * been adopted yet (a window that never opened the Cloud Agent tab, or a follower window). Never
	 * calls GitHub: it only reads the file the leader window writes.
	 */
	async ensureCloudAgentCreditsLoaded(): Promise<void> {
		if (this._cloudAgentCreditsByMonth !== undefined || this.host.github._githubSignedOutByUser) { return; }
		const account = this.host.github.githubSession?.account.label;
		if (!account) { return; }
		try {
			const snapshot = await _withTimeout(readAgentTasksSnapshot(this.agentTasksCachePath(account)), 10_000, 'Reading the cloud agent snapshot');
			if (snapshot) { this._cloudAgentCreditsByMonth = snapshot.data.creditsByMonth ?? {}; }
		} catch (err) {
			this.host.warn(`Could not read the cloud agent snapshot for cost stats: ${err}`);
		}
	}

	/**
	 * Show Copilot cloud agent session stats in the analysis panel.
	 *
	 * This never calls GitHub itself: it serves the shared hourly snapshot (see `agentTasksCache.ts`)
	 * so opening the tab is instant and costs no API calls, then asks for a refresh, which only
	 * happens if the snapshot is stale *and* this window wins the agent-tasks lock.
	 */
	/**
	 * After a sign-in, reload the Repository PRs and Cloud Agent tabs of an open Usage Analysis
	 * panel for the new session: before it they hold the signed-out "authentication required"
	 * snapshot, which nothing else replaces until the tab is reopened. Serves the account's
	 * snapshot and schedules a refresh when it is stale, like opening the tab does.
	 */
	async refreshAfterSignIn(): Promise<void> {
		if (!this.host.panels.analysis) { return; }
		this.host.log('🔄 Reloading GitHub activity after sign-in');
		await Promise.all([this.loadRepoPrStats(), this.loadAgentSessions()]);
	}

	async loadAgentSessions(): Promise<void> {
		if (!this.host.panels.analysis) { return; }
		const since = this.agentSessionsSince();
		this.host.log('🤖 Loading cloud agent sessions…');
		try {
			await this.collectAndPublishAgentSessions(since);
		} catch (err) {
			// Guarantee a post-back on every failure path so the webview never hangs on "Loading…".
			this.host.error('Failed to load cloud agent sessions', err);
			await this.publishAgentSessions(this._lastAgentSessionsData ?? this.buildEmptyAgentSessionsResult(since, !this.host.github._githubSignedOutByUser));
		}
	}

	private async collectAndPublishAgentSessions(since: Date): Promise<void> {
		if (this.host.github._githubSignedOutByUser) {
			await this.publishAgentSessions(this.buildEmptyAgentSessionsResult(since, false));
			return;
		}

		const session = await this.resolveActivitySession();
		if (!session) {
			await this.publishAgentSessions(this.buildEmptyAgentSessionsResult(since, false));
			return;
		}
		// Scoped from the resolved session rather than `this.githubSession`, for the same reason as
		// the Repository PRs path: the field lags an account switch, and reading through it would
		// serve the previous identity's private snapshot to the new one.
		const scope = this.githubActivityScope(session.account.label);
		await this._syncGitHubActivityScope(scope);
		const generation = this._githubActivityGeneration;

		await this.publishAgentSessions(this._lastAgentSessionsData ?? this.buildEmptyAgentSessionsResult(since, true));
		const snapshot = await _withTimeout(
			readAgentTasksSnapshot(this.agentTasksCachePath(session.account.label)),
			10_000,
			'Reading the cloud agent snapshot',
		);
		if (isAgentTasksEnvelopeUsable(snapshot, since) && this._isGitHubActivityScopeCurrent(scope, generation)) {
			await this.publishAgentSessions(snapshot!.data);
		}

		void this.maybeRefreshAgentSessions().catch((err) => {
			this.host.warn(`Cloud agent refresh scheduling failed: ${err}`);
		});
	}

	/**
	 * Refresh the cloud-agent snapshot from the GitHub API, if it is due.
	 *
	 * Collecting it costs one task-list call per repo plus one detail call per task, so it is
	 * deliberately rationed: at most once every AGENT_TASKS_REFRESH_INTERVAL_MS, and only in the
	 * window that wins the agent-tasks lock — the other windows read that window's snapshot from
	 * global storage instead of repeating the calls. Runs on extension start and on every cache
	 * refresh cycle (both leader-gated), plus whenever the Cloud Agent tab is opened.
	 */
	/**
	 * Runs a refresh that was asked for during the pass that just finished. Not forced: if that pass
	 * already refreshed the current account's snapshot, the TTL check makes this a cheap no-op.
	 */
	private runQueuedRepoPrRefresh(): void {
		if (!this._repoPrRefreshQueued) { return; }
		this._repoPrRefreshQueued = false;
		void this.maybeRefreshRepoPrStats().catch((err) => { this.host.warn(`Queued repository PRs refresh failed: ${err}`); });
	}

	private runQueuedAgentSessionsRefresh(): void {
		if (!this._agentSessionsRefreshQueued) { return; }
		this._agentSessionsRefreshQueued = false;
		void this.maybeRefreshAgentSessions().catch((err) => { this.host.warn(`Queued cloud agent refresh failed: ${err}`); });
	}

	async maybeRefreshAgentSessions(force = false): Promise<boolean> {
		if (this.host.github._githubSignedOutByUser) { return false; }
		// Queued rather than dropped — see maybeRefreshRepoPrStats().
		if (this._agentSessionsRefreshInFlight) { this._agentSessionsRefreshQueued = true; return false; }
		const since = this.agentSessionsSince();
		// Resolve the session before picking a cache path — see maybeRefreshRepoPrStats().
		// Through the account service's guarded read: an answer that a host change, sign-out or newer
		// lookup overtook is discarded, so the old host's token is never registered under the new host.
		const session = await this.host.github.readCurrentSessionSilently();
		if (!session) { return false; }
		// Register the resolved scope *before* capturing the generation. The freshness guard compares
		// against `_githubActivityScopeInMemory`, so a pass started for a newly switched account
		// while that field still named the previous identity would fail its own guard and be thrown
		// away — leaving the new account on an empty panel until some later refresh happened to run
		// after the auth event. The serve paths already did this; the refresh paths did not.
		await this._syncGitHubActivityScope(this.githubActivityScope(session.account.label));
		const scope = this.githubActivityScope(session.account.label);
		const generation = this._githubActivityGeneration;
		const cachePath = getAgentTasksCachePath(this.host.context.globalStorageUri.fsPath, scope);
		// A forced (user-triggered) refresh skips the TTL check only — the cross-window lock below
		// still applies, so a manual refresh can never duplicate another window's in-flight pass.
		if (!force && canServeAgentTasksSnapshot(await readAgentTasksSnapshot(cachePath), since, Date.now())) { return false; }

		let acquired = false;
		try { acquired = await this.host.cacheManager.acquireAgentTasksLock(scope); }
		catch (err) { this.host.warn(`Failed to acquire agent tasks lock: ${err}`); }
		if (!acquired) {
			this.host.log('⏭️ Cloud agent refresh skipped — another window is refreshing the shared snapshot');
			return false;
		}

		// Re-check under the lock, as maybeRefreshRepoPrStats() does and for the same two reasons:
		// another window may have finished its refresh while this one waited (a duplicated listing
		// *and* detail pass here, the most expensive one to repeat), and the on-disk snapshot is
		// how the manual-refresh cooldown reaches across windows at all.
		const underLock = await readAgentTasksSnapshot(cachePath);
		if (this._agentTasksSnapshotAlreadyRefreshed(underLock, since, force)) {
			this.host.log('⏭️ Cloud agent refresh skipped — another window refreshed the shared snapshot while this one waited for the lock');
			try { await this.host.cacheManager.releaseAgentTasksLock(scope); }
			catch (err) { this.host.warn(`Failed to release agent tasks lock: ${err}`); }
			// Publish the leader's snapshot rather than staying on this window's stale one — see the
			// matching branch in maybeRefreshRepoPrStats().
			if (underLock && this._isGitHubActivityScopeCurrent(scope, generation)) {
				await this.publishAgentSessions(underLock.data);
			}
			return false;
		}

		this._agentSessionsRefreshInFlight = true;
		// Heartbeat the lock: a slow API pass must not look stale to another window, which would
		// let it start the same collection in parallel.
		const heartbeat = setInterval(() => { void this.host.cacheManager.renewAgentTasksLock(scope); }, 60 * 1000);
		try {
			await this.refreshAgentSessionsSnapshot(session.accessToken, since, cachePath, scope, generation);
		} catch (err) {
			this.host.warn(`Cloud agent session refresh failed: ${err}`);
		} finally {
			clearInterval(heartbeat);
			this._agentSessionsRefreshInFlight = false;
			try { await this.host.cacheManager.releaseAgentTasksLock(scope); }
			catch (err) { this.host.warn(`Failed to release agent tasks lock: ${err}`); }
		}
		this.runQueuedAgentSessionsRefresh();
		return true;
	}

	/**
	 * Collect the snapshot and publish it, combining the workspace repos (which also surface tasks
	 * other people started there) with the account-wide task list (tasks started on github.com in
	 * repos that aren't checked out here, and ad-hoc cloud chat tasks with no repository at all).
	 */
	private async refreshAgentSessionsSnapshot(token: string, since: Date, cachePath: string, scope: string, generation: number): Promise<void> {
		const workspaceRepos = await discoverGitHubRepos(this._buildWorkspacePaths(), getConfiguredGitHubEnterpriseUri());
		const existingSnapshot = await readAgentTasksSnapshot(cachePath);
		const cachedTasks = readAgentTaskRecords(existingSnapshot);
		this.host.log(`🤖 Refreshing cloud agent snapshot (${workspaceRepos.length} workspace repo(s) + account-wide tasks, ${cachedTasks.length} cached task record(s))`);

		// `taskRecords`/`listingComplete` are local cache material and are split off here: only the
		// rest of the collection — the same aggregate shape as before — is ever published to a webview.
		const { taskRecords, seenTaskKeys, listingComplete, ...result } = await collectAgentSessions({
			token,
			since,
			workspaceRepos,
			cachedTasks,
			isCancelled: () => !this._isGitHubActivityScopeCurrent(scope, generation),
			onProgress: (done, total) => {
				void this.host.usageAnalysisPanel.analysisMessageReplay.publish('agentSessions', { command: 'agentSessionsProgress', total, done });
			},
		});

		// See refreshRepoPrStatsSnapshot(): never write a snapshot for an identity that is no longer
		// the current one — the pass may have outlived a sign-out, a switch, or a Clear Cache.
		if (!this._isGitHubActivityScopeCurrent(scope, generation)) {
			this.host.log('🤖 Cloud agent snapshot discarded — the GitHub identity changed, or the cache was cleared, while it was being collected');
			return;
		}

		const reconciled = reconcileAgentTaskRecords(cachedTasks, taskRecords, { listingComplete, seenKeys: seenTaskKeys });
		this.host.log(
			`🤖 Cloud agent task cache: ${taskRecords.length} in listing, ${reconciled.removed} removed`
			+ `, ${reconciled.retainedUnverified} retained unverified, ${reconciled.evicted} evicted`,
		);
		try {
			await writeAgentTasksSnapshot(cachePath, {
				schemaVersion: AGENT_TASKS_CACHE_SCHEMA_VERSION,
				fetchedAt: result.fetchedAt,
				since: result.since,
				data: result,
				tasks: reconciled.records,
			});
		} catch (err) {
			this.host.warn(`Failed to write cloud agent snapshot: ${err}`);
		}

		this.host.log(`🤖 Cloud agent snapshot: ${result.repos.length} repo(s), ${result.totalTasks} task(s), ${result.totalCredits.toFixed(1)} credits${result.partial ? ' (partial — lower bound)' : ''}`);
		// Same post-write re-check as the Repository PRs path — see the comment there.
		if (!this._isGitHubActivityScopeCurrent(scope, generation)) {
			await this._removeResurrectedActivitySnapshot(cachePath, 'cloud agent');
			return;
		}
		await this.publishAgentSessions(result);
	}

	/**
	 * Handle the panel's **Refresh GitHub activity** action: revalidate both GitHub-activity caches
	 * now, bypassing the hourly TTL but not the cross-window lock (so a manual click can still only
	 * cost one collection pass across all windows) and not the short cooldown that stops a series
	 * of clicks from spending the whole rate limit.
	 */
	async refreshGitHubActivity(): Promise<void> {
		const now = Date.now();
		if (!isManualRefreshAllowed(this._lastManualGitHubActivityRefreshAt, now)) {
			this.host.log('⏭️ GitHub activity refresh skipped — still within the manual-refresh cooldown');
			return;
		}
		this.host.log('🔄 Manual GitHub activity refresh requested');
		const started = await Promise.all([
			this.maybeRefreshRepoPrStats(true).catch((err) => { this.host.warn(`Manual repository PRs refresh failed: ${err}`); return false; }),
			this.maybeRefreshAgentSessions(true).catch((err) => { this.host.warn(`Manual cloud agent refresh failed: ${err}`); return false; }),
		]);
		// Spend the cooldown only on a refresh that actually ran. Stamping it up front meant a click
		// while signed out — where both passes return immediately — locked out the real refresh the
		// user makes after signing in.
		if (started.some(Boolean)) { this._lastManualGitHubActivityRefreshAt = now; }
	}

	/**
	 * Forget the cached GitHub activity for every identity this install has seen: the shared
	 * snapshot files, the in-memory copies, and the freshness state derived from them. Never signs
	 * the user out — these files are caches, so the next refresh simply refetches them.
	 */
	async clearGitHubActivityCaches(): Promise<void> {
		this._lastManualGitHubActivityRefreshAt = undefined;
		// Invalidate first, delete second — see `_purgeGitHubActivityScope()`. A refresh already
		// past its pre-write guard could otherwise recreate a file between the unlink and the
		// generation bump, so Clear Cache would report success over a snapshot that survived.
		//
		// This also forgets the replay buffer's retained messages: it re-posts the last message per
		// feature whenever the webview announces readiness, so without it, recreating the Usage
		// Analysis document would repopulate both tabs from snapshots that were just deleted.
		await this._discardInMemoryGitHubActivity('Clear Cache was run');
		const removed = await deleteGitHubActivityCacheFiles(this.host.context.globalStorageUri.fsPath);
		this.host.log(`Cleared ${removed} GitHub activity cache file(s)`);
	}

	/** Drop GitHub-activity caches for identities this install is not currently signed in as. */
	async _evictInactiveGitHubActivityScopes(): Promise<void> {
		await this.host.github._sessionRestorePromise;
		const removed = await evictInactiveGitHubActivityScopes(this.host.context.globalStorageUri.fsPath, this.githubActivityScope());
		if (removed > 0) { this.host.log(`Evicted ${removed} GitHub activity cache file(s) from inactive account/host scopes`); }
	}

	/** Collect workspace paths from the customization matrix and currently open VS Code workspace folders. */
	_buildWorkspacePaths(): string[] {
		const workspacePaths: string[] = [];
		const matrix = this.host.usageStats._lastCustomizationMatrix;
		if (matrix && matrix.workspaces.length > 0) {
			for (const ws of matrix.workspaces) {
				if (!ws.workspacePath.startsWith('<unresolved:')) {
					workspacePaths.push(ws.workspacePath);
				}
			}
		}
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			const p = folder.uri.fsPath;
			if (!workspacePaths.includes(p)) {
				workspacePaths.push(p);
			}
		}
		return workspacePaths;
	}
}
