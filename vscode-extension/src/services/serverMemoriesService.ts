/**
 * Copilot's server-side repository memories for the workspace's GitHub repository: fetches them in the
 * background, keeps the analysis tied to the checkout it was computed for, and opens or promotes a
 * memory on request. The decisions are in `serverMemoriesPolicy.ts`.
 */
import * as vscode from 'vscode';
import {
	analyzeServerMemoriesForCheckoutAsync as _analyzeServerMemoriesForCheckoutAsync,
	buildPromotionPromptForSubject as _buildPromotionPromptForSubject,
	collectCitedRepoPaths as _collectCitedRepoPaths,
	createPromotionTargetProbe as _createPromotionTargetProbe,
	createRepoRegularFileCheck as _createRepoRegularFileCheck,
	fetchRepoMemories as _fetchRepoMemories,
	isOpenableCitedDocument as _isOpenableCitedDocument,
	parseRepoFromRemoteUrl as _parseRepoFromRemoteUrl,
	probeCheckoutPathsAsync as _probeCheckoutPathsAsync,
	type RepoMemoriesResult as _RepoMemoriesResult,
	serverMemoriesAnalysisSignature as _serverMemoriesAnalysisSignature,
	toServerMemoriesAnalysisView as _toServerMemoriesAnalysisView,
} from '../../../src/copilotServerMemories';
import { isGitRepoRoot as _isGitRepoRoot, readGitOriginUrl as _readGitOriginUrl } from '../../../src/darkFactorySignals';
import type { ServerMemoriesAnalysis, ServerMemoriesAnalysisView } from '../../../src/types';
import type { PanelSlots } from '../panels/panelSlots';
import {
	decideServerMemoriesRefresh,
	PUBLIC_GITHUB_AUTH_PROVIDER_ID,
	SERVER_MEMORIES_AUTH_TIMEOUT_MS,
	SERVER_MEMORIES_FETCH_TTL_MS,
	SERVER_MEMORIES_RECHECK_MS,
	serverMemoriesDraftContextMatches,
	shouldRecheckServerMemories,
	shouldRestartServerMemoriesFetch,
} from '../serverMemoriesPolicy';
import { t as l10nT } from '../l10n';
import type { GitHubAccountService } from './githubAccountService';
import { plainNotificationText } from '../utils/notificationText';

const l10n = { t: l10nT };

/** What {@link ServerMemoriesService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface ServerMemoriesServiceHost {
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'analysis'>;
	readonly github: Pick<GitHubAccountService, '_githubSignedOutByUser'>;
	log(message: string): void;
	refreshOpenPanelsForSettingChange(): void;
}

export class ServerMemoriesService {
	/**
	 * Last successful read of the workspace repository's server-side memory store.
	 *
	 * Held separately from the computed-stats caches because it is fetched out of band: the
	 * stats build is synchronous and must not wait on a network call, so it renders whatever
	 * this field holds and a background refresh updates it for the *next* render.
	 */
	_serverMemoriesAnalysis: ServerMemoriesAnalysis | null | undefined;
	/**
	 * The raw memory read {@link _serverMemoriesAnalysis} was computed from. Only this network
	 * result is worth caching: everything derived from the checkout (staleness, live evidence,
	 * missing docs, the target) is recomputed from it on each use by
	 * {@link currentServerMemoriesAnalysis}.
	 */
	private _serverMemoriesResult: _RepoMemoriesResult | undefined;
	/** When the checkout-dependent part of {@link _serverMemoriesAnalysis} was last recomputed. */
	private _serverMemoriesCheckedAt: number | undefined;
	/** The background re-check of cited files, while one is running. */
	private _serverMemoriesRecheckInFlight: Promise<void> | undefined;
	/** Wall-clock time (ms) of the last server-memory fetch attempt, successful or not. */
	private _serverMemoriesFetchedAt: number | undefined;
	/**
	 * `owner/name` that {@link _serverMemoriesAnalysis} belongs to. The TTL alone is not enough:
	 * it answers "is this repository's store still fresh?", so without the slug a workspace
	 * switch would keep showing the previous repository's memories until the hour elapsed.
	 */
	private _serverMemoriesRepo: string | undefined;
	/**
	 * Checkout root {@link _serverMemoriesAnalysis} was computed against. The slug alone is not
	 * enough either: the stale-citation counts are file-existence results from a specific tree,
	 * and two worktrees of one repository share a slug while having different files on disk —
	 * which this repository's own workflow makes a routine case rather than a corner one.
	 */
	private _serverMemoriesRepoRoot: string | undefined;
	/**
	 * Bumped by {@link invalidateServerMemoriesCache}. A fetch captures this when it starts
	 * and must still match to publish, which is the only thing that can stop a request begun
	 * under one account from landing after the user has switched to another — the identity
	 * checks cannot see that change, since the setting, repository and root are all unchanged.
	 * Mirrors the generation check in the stats store used for the other
	 * computed-stat caches.
	 */
	private _serverMemoriesGeneration = 0;
	/** In-flight fetch, so concurrent refreshes coalesce into one request rather than racing. */
	private _serverMemoriesFetchInFlight: Promise<void> | undefined;

	constructor(private readonly host: ServerMemoriesServiceHost) {}

	/**
	 * Is the server-memories section switched on? Defaults to on, with its own opt-out because
	 * this section reads from GitHub on a background refresh. That is not a claim the view is
	 * otherwise offline — the same refresh path already fetches Repository PR and Cloud Agent
	 * data — only that this section has a switch of its own.
	 */
	getServerMemoriesEnabledSetting(): boolean {
		return vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>('serverMemories.enabled', true);
	}

	/**
	 * Resolve the workspace's `owner/name`, reusing the shared git-config reader rather than
	 * spawning `git remote get-url` (see `readGitOriginUrl`). Returns undefined when there is
	 * no folder open, no origin remote, or the remote is not a GitHub repository — all of
	 * which mean there is no memory store to ask about.
	 */
	/**
	 * Drop any cached repository-memory analysis and re-render the open panel.
	 *
	 * Called when something the cache identity does *not* cover changes: the signed-in
	 * account, or the feature's own setting. The identity is repository + checkout root,
	 * which is right for "is this the same store?" but says nothing about who we asked as, so
	 * those two need an explicit nudge rather than waiting out the TTL.
	 */
	invalidateServerMemoriesCache(): void {
		// Bump first: any request already in flight captured the previous value and is now
		// disqualified from publishing, rather than overwriting this clear when it returns.
		this._serverMemoriesGeneration++;
		this._serverMemoriesAnalysis = undefined;
		this._serverMemoriesResult = undefined;
		this._serverMemoriesCheckedAt = undefined;
		this._serverMemoriesRepo = undefined;
		this._serverMemoriesRepoRoot = undefined;
		this._serverMemoriesFetchedAt = undefined;
		if (this.host.panels.analysis) { this.host.refreshOpenPanelsForSettingChange(); }
	}

	resolveWorkspaceRepoSlug(): { repoRoot: string; repo: string } | undefined {
		// Workspace trust gates this, for the same reason it gates the repository hygiene
		// analysis in ensureWorkspaceTrustedForGitAccess(). Everything downstream is driven by
		// a file the checkout controls: `.git/config` names the repository, which decides what
		// this asks the Copilot API for with the user's token, and the citations that come
		// back decide which local paths get probed. Merely *opening* a hostile repository
		// should not be enough to start authenticated network work on its behalf.
		//
		// This returns undefined rather than throwing, unlike the hygiene analysis: that one
		// is an explicit user action that deserves an explanation, while this runs on a
		// background refresh, where the right outcome is simply no section.
		if (!vscode.workspace.isTrusted) { return undefined; }
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			// A virtual workspace has no local git config or working tree to inspect, and
			// `fsPath` on a non-file URI is not a usable filesystem path.
			if (folder.uri.scheme !== 'file') { continue; }
			const repoRoot = this.findGitRepoRoot(folder.uri.fsPath);
			if (!repoRoot) { continue; }
			const originUrl = _readGitOriginUrl(repoRoot);
			const repo = originUrl ? _parseRepoFromRemoteUrl(originUrl) : undefined;
			if (repo) { return { repoRoot, repo }; }
		}
		return undefined;
	}

	/**
	 * Walk up from `startPath` to the nearest ancestor that is a git repository root.
	 *
	 * An open workspace folder is often *not* the repository root — opening a subdirectory
	 * of a checkout is ordinary. `readGitOriginUrl()` only looks for `<dir>/.git`, so
	 * without this the section would silently vanish for those workspaces, which reads
	 * exactly like "this repository has no memories". The root also has to be right for its
	 * own sake: citation staleness resolves repo-relative paths against it, so a
	 * subdirectory base would make every citation look missing.
	 */
	private findGitRepoRoot(startPath: string): string | undefined {
		const path = require('path') as typeof import('path');
		let current = path.resolve(startPath);
		// Stop at the filesystem root, where `dirname` becomes a fixed point.
		for (let parent = path.dirname(current); ; current = parent, parent = path.dirname(current)) {
			if (_isGitRepoRoot(current)) { return current; }
			if (parent === current) { return undefined; }
		}
	}

	/**
	 * Refresh {@link _serverMemoriesAnalysis} in the background when it is stale.
	 *
	 * Fire-and-forget on purpose: the stats build that calls this is synchronous, so the
	 * result lands in the *next* render rather than this one. That is acceptable for a panel
	 * that refreshes periodically, and it keeps a slow or unreachable GitHub from delaying
	 * every other number on the view.
	 *
	 * Authentication is silent-only. If the user has no GitHub session already, the section
	 * stays empty rather than popping a sign-in prompt at them for a secondary insight.
	 */
	/**
	 * A public-GitHub access token for the signed-in user, or undefined when there is no
	 * session to reuse.
	 *
	 * The public `github` provider specifically, NOT getGitHubAuthProviderId(). That helper
	 * follows the `github-enterprise.uri` setting, but this feature is fixed to public GitHub
	 * at both ends: the remote parser only accepts github.com repositories, and the request
	 * always goes to api.githubcopilot.com. With an Enterprise endpoint configured and a
	 * public checkout open, the helper would hand us a GHES token to send to a host it was
	 * never issued for.
	 *
	 * `silent: true` never prompts, so a user without a session sees nothing rather than a
	 * sign-in dialog for a secondary insight. It also only returns a session that already
	 * covers the requested scopes, which is why this asks for the same `read:user` scope every
	 * other getSession() call in this file uses rather than anything wider: a broader request
	 * would come back empty for users who have already granted the narrower one.
	 */
	private async getPublicGitHubTokenSilently(): Promise<string | undefined> {
		// Signing out in this extension does not revoke the provider session, so getSession()
		// would still hand one back. Honour the user's decision instead: they asked us to stop
		// using their GitHub identity, and a background fetch is exactly the kind of thing they
		// meant. The flag is cleared when they authenticate again.
		if (this.host.github._githubSignedOutByUser) { return undefined; }
		// Bounded, and never throws. This call is awaited inside the same in-flight promise as
		// the memory requests, which are themselves timed out — but an auth provider that
		// stalls would wedge the guard just as surely as a hung socket, and one that rejects
		// would reach the outer catch, which stamps a fresh one-hour timestamp and so hides
		// the failure while suppressing every retry. Returning undefined instead routes both
		// cases through the no-session path, which deliberately does not mark the cache fresh.
		try {
			const session = await Promise.race([
				vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true }),
				new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), SERVER_MEMORIES_AUTH_TIMEOUT_MS)),
			]);
			return session?.accessToken;
		} catch (err) {
			this.host.log(`⚠️ Server memories: GitHub session lookup failed: ${String(err)}`);
			return undefined;
		}
	}

	private scheduleServerMemoriesRefresh(): void {
		// The workspace is resolved unconditionally, before any early return, so that a switch
		// away from a repository clears what is on screen even while that repository's own
		// fetch is still running. See decideServerMemoriesRefresh() for why the order matters.
		const context = this.resolveWorkspaceRepoSlug();
		const decision = decideServerMemoriesRefresh({
			enabled: this.getServerMemoriesEnabledSetting(),
			currentRepo: context?.repo,
			currentRepoRoot: context?.repoRoot,
			cachedRepo: this._serverMemoriesRepo,
			cachedRepoRoot: this._serverMemoriesRepoRoot,
			fetchedAt: this._serverMemoriesFetchedAt,
			fetchInFlight: this._serverMemoriesFetchInFlight !== undefined,
			now: Date.now(),
			ttlMs: SERVER_MEMORIES_FETCH_TTL_MS,
		});

		if (decision.clearCache) { this._clearServerMemoriesRead(); }
		if (!decision.startFetch || !context) { return; }

		const generation = this._serverMemoriesGeneration;
		this._serverMemoriesFetchInFlight = (async () => {
			let publishedChange = false;
			try {
				publishedChange = await this._fetchAndPublishServerMemories(context, generation);
			} catch (err) {
				this._publishServerMemoriesFailure(context, generation, err);
			} finally {
				this._finishServerMemoriesFetch(generation, publishedChange);
			}
		})();
	}

	private _clearServerMemoriesRead(): void {
		this._serverMemoriesAnalysis = null;
		this._serverMemoriesResult = undefined;
		this._serverMemoriesRepo = undefined;
		this._serverMemoriesRepoRoot = undefined;
		this._serverMemoriesFetchedAt = undefined;
	}

	/** Returns whether a result that differs from the previous one was published. */
	private async _fetchAndPublishServerMemories(context: { repo: string; repoRoot: string }, generation: number): Promise<boolean> {
		// Resolved up front rather than inside getToken() so "the user is not signed in"
		// stays distinct from "the request failed". Both would otherwise arrive as a
		// `result.error` and render the unavailable card, contradicting the documented
		// behaviour that a user without a session simply sees nothing. A genuine request
		// failure still surfaces, which is the case worth showing.
		const token = await this.getPublicGitHubTokenSilently();
		if (!token) {
			// Deliberately NOT marked fresh. Signing in is something the user can do at
			// any moment, and stamping a full TTL here would leave the section empty for
			// an hour afterwards even though a session is now available. Leaving the
			// timestamp unset makes the next refresh retry; the retry is a local,
			// non-prompting getSession() call, so repeating it costs nothing.
			if (this.isServerMemoriesContextCurrent(context, generation)) { this._clearServerMemoriesRead(); }
			return false;
		}
		const result = await _fetchRepoMemories(context.repo, {
			getToken: async () => token,
		});
		// Asynchronous and yielding: hundreds of citations are probed without blocking the
		// extension host (docs/adr/ANALYSIS-WORKER.md, rule 1).
		const analysis = await _analyzeServerMemoriesForCheckoutAsync(result, context.repoRoot);
		// The workspace can change, or the user can switch the feature off, while this
		// request is in flight. Publishing unconditionally would then put one repository's
		// memories on screen for another — or restore a section the user just disabled.
		if (!this.isServerMemoriesContextCurrent(context, generation)) { return false; }
		const changed = _serverMemoriesAnalysisSignature(this._serverMemoriesAnalysis ?? null) !== _serverMemoriesAnalysisSignature(analysis);
		this._serverMemoriesAnalysis = analysis;
		this._serverMemoriesResult = result;
		this._serverMemoriesCheckedAt = Date.now();
		this._serverMemoriesRepo = context.repo;
		this._serverMemoriesRepoRoot = context.repoRoot;
		this._serverMemoriesFetchedAt = Date.now();
		return changed;
	}

	/** A failed request is stamped as fetched, so it is not retried until the TTL elapses. */
	private _publishServerMemoriesFailure(context: { repo: string; repoRoot: string }, generation: number, err: unknown): void {
		this.host.log(`⚠️ Server memories fetch failed: ${String(err)}`);
		if (this.isServerMemoriesContextCurrent(context, generation)) {
			this._serverMemoriesAnalysis = null;
			this._serverMemoriesResult = undefined;
			this._serverMemoriesRepo = context.repo;
			this._serverMemoriesRepoRoot = context.repoRoot;
			this._serverMemoriesFetchedAt = Date.now();
		}
	}

	private _finishServerMemoriesFetch(generation: number, publishedChange: boolean): void {
		this._serverMemoriesFetchInFlight = undefined;
		if (shouldRestartServerMemoriesFetch(generation, this._serverMemoriesGeneration)) {
			// This request was invalidated while it ran (workspace folders, trust, sign-in or
			// the setting changed) and its result was discarded. The refresh that invalidation
			// triggered was refused because this request was still in flight, so start the
			// replacement now instead of leaving the section blank until an unrelated refresh.
			this.scheduleServerMemoriesRefresh();
		} else if (publishedChange && this.host.panels.analysis) {
			// Show a newly published result now rather than on the next periodic refresh.
			this.host.refreshOpenPanelsForSettingChange();
		}
	}

	/**
	 * Is a finished fetch for `repo` still the one the view wants?
	 *
	 * False when the feature was switched off mid-flight, or when the workspace has since
	 * resolved to a different repository — in either case the result must be dropped rather
	 * than published over the current context.
	 */
	private isServerMemoriesContextCurrent(context: { repo: string; repoRoot: string }, generation: number): boolean {
		// A fetch begun before an explicit sign-out must not publish after it. The generation
		// bump from invalidateServerMemoriesCache() already covers this, but the flag is
		// checked directly so the guarantee does not depend on that one call site.
		if (this.host.github._githubSignedOutByUser) { return false; }
		// The generation is the part the other three cannot express: signing out or switching
		// account leaves the setting, repository and root all identical, so without it a
		// response fetched under the previous token would publish into the new session's view.
		if (generation !== this._serverMemoriesGeneration) { return false; }
		if (!this.getServerMemoriesEnabledSetting()) { return false; }
		const current = this.resolveWorkspaceRepoSlug();
		return current?.repo === context.repo && current?.repoRoot === context.repoRoot;
	}

	/**
	 * The server-memories projection for a webview payload, kicking off a background refresh
	 * when the cached read has aged out.
	 */
	buildServerMemoriesView(): ServerMemoriesAnalysisView | null {
		this.scheduleServerMemoriesRefresh();
		const repoRoot = this._serverMemoriesRepoRoot;
		// No citation or target probing on this path (the repository lookup in
		// scheduleServerMemoriesRefresh() above still reads the checkout's git config, as before).
		// The analysis shown is the cached one: eligibility, live
		// evidence, missing docs and the target are refreshed only by the throttled background
		// re-check (async, yielding, at most once per SERVER_MEMORIES_RECHECK_MS), so a render
		// within that window can show a stale state. The click handlers re-check the exact paths
		// they act on before acting: the group's sources asynchronously (they can be many), the
		// two-path target and the single file being opened synchronously (bounded).
		const analysis = this.currentServerMemoriesAnalysis();
		return _toServerMemoriesAnalysisView(analysis, {
			// The store is per GitHub repository, not per workspace, so the section names the
			// checkout it resolved the repository from and how many folders it chose among.
			repoRoot,
			workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
			// No probing here: the async analysis already recorded which cited documentation
			// files are missing or not regular files inside the checkout, and those rows get no
			// "Open file" button. This only decides whether to show the button;
			// openServerMemoryCitation() re-validates synchronously on click.
			isOpenable: repoRoot ? () => true : undefined,
		});
	}

	/**
	 * The server-memories analysis for a render or click, without synchronous bulk filesystem work
	 * on the extension host. The hour-long cache covers only the network read; the
	 * checkout-dependent part (eligibility, live evidence, missing docs) is recomputed from the raw
	 * read by an asynchronous, yielding background re-check ({@link scheduleServerMemoriesRecheck}),
	 * which also re-resolves the promotion target. A render does no citation or target probing
	 * (only the existing repository lookup reads the git config); the
	 * click handlers re-check the exact paths they act on (target, live sources, opened file).
	 */
	private currentServerMemoriesAnalysis(): ServerMemoriesAnalysis | null {
		const cached = this._serverMemoriesAnalysis ?? null;
		const repoRoot = this._serverMemoriesRepoRoot;
		if (!cached || !repoRoot) { return cached; }
		// The re-check of cited files and the target runs in the background (async, yielding);
		// this render uses the last result.
		this.scheduleServerMemoriesRecheck();
		return cached;
	}

	/**
	 * Recompute the checkout-dependent analysis from the cached raw read, off the host's critical
	 * path: asynchronous, yielding probes, at most once per {@link SERVER_MEMORIES_RECHECK_MS}.
	 * Re-renders the panel only when the projection actually changed, so a file deleted or
	 * restored since the fetch shows up without a network read and without a render loop.
	 */
	private scheduleServerMemoriesRecheck(): void {
		const result = this._serverMemoriesResult;
		const repoRoot = this._serverMemoriesRepoRoot;
		if (!result || !repoRoot) { return; }
		if (!shouldRecheckServerMemories({
			hasResult: true,
			hasRepoRoot: true,
			inFlight: this._serverMemoriesRecheckInFlight !== undefined,
			checkedAt: this._serverMemoriesCheckedAt,
			now: Date.now(),
			intervalMs: SERVER_MEMORIES_RECHECK_MS,
		})) { return; }
		const generation = this._serverMemoriesGeneration;
		this._serverMemoriesRecheckInFlight = (async () => {
			try {
				const next = await _analyzeServerMemoriesForCheckoutAsync(result, repoRoot);
				// A clear, refetch or workspace change while this ran makes the result moot.
				if (generation !== this._serverMemoriesGeneration || this._serverMemoriesResult !== result || this._serverMemoriesRepoRoot !== repoRoot) { return; }
				// A cheap signature (counts, row fingerprints, file states), not a serialized view.
				const changed = _serverMemoriesAnalysisSignature(this._serverMemoriesAnalysis ?? null) !== _serverMemoriesAnalysisSignature(next);
				this._serverMemoriesAnalysis = next;
				this._serverMemoriesCheckedAt = Date.now();
				if (this.host.panels.analysis && changed) {
					this.host.refreshOpenPanelsForSettingChange();
				}
			} catch (err) {
				this.host.log(`⚠️ Server memories re-check failed: ${String(err)}`);
				this._serverMemoriesCheckedAt = Date.now();
			} finally {
				this._serverMemoriesRecheckInFlight = undefined;
			}
		})();
	}

	/**
	 * Whether the cached analysis still belongs to the workspace's repository and checkout. If
	 * not, warn, drop the stale analysis and re-render so the old buttons disappear.
	 */
	private ensureServerMemoriesContextCurrent(repoRoot: string, action: 'draft' | 'open'): boolean {
		if (serverMemoriesDraftContextMatches({ repo: this._serverMemoriesRepo, repoRoot }, this.resolveWorkspaceRepoSlug())) { return true; }
		// The message names the action the user asked for; the invalidation is the same for both.
		void vscode.window.showWarningMessage(l10n.t(action === 'open' ? 'serverMemories.openContextChanged' : 'serverMemories.draftContextChanged'));
		this.invalidateServerMemoriesCache();
		return false;
	}

	/**
	 * Open a documentation file a documented memory cites. The webview sends only the
	 * repo-relative path; containment is re-validated here, at click time, against the current
	 * repository and checkout — the payload-time check alone would let a file replaced by an
	 * escaping symlink while the panel stayed open be opened from outside the checkout.
	 */
	async openServerMemoryCitation(repoRelativePath: string): Promise<void> {
		const analysis = this.currentServerMemoriesAnalysis();
		const repoRoot = this._serverMemoriesRepoRoot;
		if (!analysis || !repoRoot || !this.ensureServerMemoriesContextCurrent(repoRoot, 'open')) { return; }
		if (!_isOpenableCitedDocument(analysis, repoRelativePath, _createRepoRegularFileCheck(repoRoot))) {
			void vscode.window.showWarningMessage(plainNotificationText(l10n.t('serverMemories.openRefused', repoRelativePath)));
			return;
		}
		const path = require('path') as typeof import('path');
		await vscode.window.showTextDocument(vscode.Uri.file(path.join(repoRoot, repoRelativePath)));
	}

	/**
	 * Draft (never submit) the promotion prompt for one server-memory group. The webview sends the
	 * subject key and the row's fingerprint; the prompt is rebuilt here from the current analysis,
	 * with the group's live sources re-checked asynchronously (they can be many) and the two-path
	 * target synchronously, then the context re-validated after that await. Renders
	 * do no such check — the cached analysis is only refreshed by the throttled background re-check
	 * — so this click-time check is the authorization: with no safe target or no surviving source,
	 * or a row that changed under the user, nothing is drafted.
	 */
	async draftServerMemoryPromotion(subject: string, fingerprint: string): Promise<void> {
		const analysis = this.currentServerMemoriesAnalysis();
		const repoRoot = this._serverMemoriesRepoRoot;
		// Re-resolve the workspace's repository now, not just the target file: the button may
		// have been rendered before the workspace folders (or their trust) changed.
		if (!analysis || !repoRoot || !this.ensureServerMemoriesContextCurrent(repoRoot, 'draft')) { return; }
		// The group's sources can be many (it aggregates every record on the subject), so they are
		// probed asynchronously, not with a synchronous checker on the extension host. The target is
		// two paths and is probed synchronously inside the builder.
		const group = analysis.promotionGroups.find(candidate => candidate.subject === subject);
		const statuses = await _probeCheckoutPathsAsync(repoRoot, group ? _collectCitedRepoPaths([group]) : []);
		// The probe awaited I/O: workspace folders, trust, a refetch or the background re-check may
		// have changed things meanwhile. Re-read the current analysis and root and check the
		// context again, then build from *that* analysis, so the fingerprint still compares the
		// clicked row against what the host holds now.
		const currentAnalysis = this.currentServerMemoriesAnalysis();
		const currentRoot = this._serverMemoriesRepoRoot;
		if (!currentAnalysis || currentRoot !== repoRoot || !this.ensureServerMemoriesContextCurrent(currentRoot, 'draft')) { return; }
		const result = _buildPromotionPromptForSubject(currentAnalysis, subject, fingerprint, _createPromotionTargetProbe(currentRoot),
			(filePath) => statuses.get(filePath)?.regularFile ?? false);
		if ('prompt' in result) {
			await vscode.commands.executeCommand('workbench.action.chat.open', { query: result.prompt, isNewChat: true, isPartialQuery: true, mode: 'agent' });
			return;
		}
		if (result.reason === 'no-safe-target') {
			void vscode.window.showWarningMessage(plainNotificationText(result.blockedPath
				? l10n.t('serverMemories.draftBlocked', result.blockedPath)
				: l10n.t('serverMemories.draftNoTarget')));
		}
		if (result.reason === 'no-live-source') {
			// The checkout changed, not the memories: none of the group's cited files is a regular
			// file any more. Say that, and force the background re-check so the stale button goes.
			void vscode.window.showWarningMessage(l10n.t('serverMemories.draftNoLiveSource'));
			this._serverMemoriesCheckedAt = undefined;
			this.scheduleServerMemoriesRecheck();
			return;
		}
		if (result.reason === 'row-changed' || result.reason === 'unknown-subject') {
			// The analysis was refreshed under the webview: say so and re-render, so the user sees
			// the current rows instead of drafting something they did not click on.
			void vscode.window.showWarningMessage(l10n.t('serverMemories.draftRowChanged'));
			this.host.refreshOpenPanelsForSettingChange();
		}
	}
}
