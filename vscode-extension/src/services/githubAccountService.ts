/**
 * GitHub sign-in state, and what it unlocks: the Copilot plan, quota entitlements, enterprise budget
 * and per-account budgets. The REST calls are in `githubPrService.ts` and `githubAccountBudgets.ts`.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { storeCopilotQuotaReading } from '../../../src/copilotQuotaCost';
import type { CreditSnapshot } from '../../../src/creditLedger';
import { parseQuotaSnapshot } from '../../../src/creditLedgerGithub';
import { getDataDirPath } from '../../../src/dataDir';
import copilotPlansData from '../copilotPlans.json';
import { type AccountBudget, fetchAllAccountBudgets, withKnownSession } from '../githubAccountBudgets';
import { getConfiguredGitHubEnterpriseUri, getGitHubAuthProviderId } from '../githubApiConfig';
import {
	fetchCopilotPlanInfo,
	fetchCopilotTokenEndpointInfo,
	fetchEnterprisePremiumBudgets,
	fetchUserEnterprises,
} from '../githubPrService';
import type { PanelSlots } from '../panels/panelSlots';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';
import { buildGitHubConnectionState, deriveGitHubConnectionStatus, type GitHubConnectionState, gitHubConnectionStateKey, GitHubLookupHealth, type GitHubLookupSource, retainedDismissalKey } from '../githubConnectionState';
import type { ServerMemoriesService } from './serverMemoriesService';
import type { GitHubActivityService } from './githubActivityService';
import type { StatusBarPresenter } from './statusBarPresenter';
import type { UsageAnalysisPanel } from '../panels/usageAnalysisPanel';
import type { StatsStore } from './statsStore';
import type { PeriodStatsService } from './periodStatsService';
import type { DetailsPanel } from '../panels/detailsPanel';
import { plainNotificationText } from '../utils/notificationText';

/** What {@link GitHubAccountService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface GitHubAccountServiceHost {
	readonly stats: Pick<StatsStore, 'detailed'>;
	/** The open panel of each view. */
	readonly panels: Pick<PanelSlots, 'diagnostics'>;
	readonly statusBar: Pick<StatusBarPresenter, 'updateStatusBarAndTooltip'>;
	readonly periodStats: Pick<PeriodStatsService, 'withUntrackedCopilotCost'>;
	readonly detailsPanel: Pick<DetailsPanel, 'refreshDetailsPanelCosts'>;
	readonly context: vscode.ExtensionContext;
	readonly usageAnalysisPanel: Pick<UsageAnalysisPanel, '_buildCopilotApiBalance' | 'analysisMessageReplay'>;
	/** Copilot's server-side memories of the workspace's repository. */
	readonly serverMemories: Pick<ServerMemoriesService, 'invalidateServerMemoriesCache'>;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	readonly githubActivity: Pick<GitHubActivityService, '_purgeGitHubActivityScope' | '_queueGitHubIdentityTransition' | '_syncGitHubActivityScope' | 'githubActivityScope' | 'invalidateInFlightGitHubActivity' | 'refreshAfterSignIn'>;
}

export class GitHubAccountService {
	// GitHub authentication session
	public githubSession: vscode.AuthenticationSession | undefined;
	// Promise that resolves when the startup session restore completes
	_sessionRestorePromise: Promise<void> | undefined;
	/** True when the user explicitly signed out from our extension this VS Code session. Gated by globalState so it survives reloads. */
	_githubSignedOutByUser: boolean = false;
	/** Resolved Copilot plan details fetched from copilot_internal/user after sign-in. */
	_copilotPlanResolved: { planId: string; planName: string; monthlyAiCreditsUsd: number; monthlyPremiumRequests: number | null; isMCPEnabled?: boolean } | undefined;
	/** Quota entitlements from copilot_internal/user response (e.g., premium_interactions entitlement). */
	_copilotQuotaEntitlements: {
		premium_interactions?: number;
		completions?: number;
		/** Raw quota_remaining from the premium_interactions snapshot (in AI Credits). */
		premium_interactions_remaining?: number;
	} = {};
	/** The preferred account's latest quota reading, with the time it was taken: a reading from last month must not count in this one. */
	copilotQuotaReading: CreditSnapshot | undefined;
	/** Writes of the stored reading, one after the other, so a removal cannot be overtaken by an earlier write. */
	private _quotaStoreQueue: Promise<void> = Promise.resolve();
	/** Whether there may be a stored reading to remove; a lookup without a quota leaves another window's alone. */
	private _quotaStored = false;
	private _signedOutShareQueue: Promise<void> = Promise.resolve();
	/** Copilot budget per GitHub account signed in to VS Code (not only the one this extension prefers). */
	_accountBudgets: AccountBudget[] = [];
	/** Monotonic id of the latest account-budget refresh, so a slow stale lookup can't overwrite a newer one. */
	private _accountBudgetsRefreshSeq = 0;
	/**
	 * Bumped whenever the preferred account's plan/quota state is cleared, and at the start of every
	 * plan load. An in-flight loadAndLogCopilotPlanInfo() holds the value it started with and discards
	 * its results once it no longer matches (sign-out, account removed or switched, or a newer load).
	 */
	private _preferredPlanGeneration = 0;
	/** Id of the GitHub account the cached plan/quota state belongs to, so an account switch can drop it. */
	private _preferredPlanAccountId: string | undefined;
	/**
	 * Monotonic id shared by every path that discovers the preferred session and assigns `githubSession`
	 * (startup restore, the auth-session listener, explicit sign-in, sign-out). Each takes a number before
	 * its `getSession()` await and discards its result if the number is no longer current, so an older
	 * lookup that finishes last cannot overwrite a newer one (or an explicit sign-out) with a stale account.
	 */
	private _sessionLookupSeq = 0;
	/** Counts explicit sign-outs, so an interactive sign-in that was pending across one can tell and stand down. */
	private _signOutCount = 0;
	/** Outcome of the latest GitHub API lookups, for the "GitHub lookups are failing" warning. */
	readonly lookupHealth = new GitHubLookupHealth();
	/** The warning state the user dismissed in this VS Code session; a different state shows again. */
	private _dismissedConnectionKey: string | undefined;
	/** The provider and host `githubSession` was obtained for (see {@link currentAuthBinding}). */
	private _githubSessionBinding: string | undefined;
	/** When the failed plan lookup was last retried, to bound retries (see {@link retryFailedPlanLookup}). */
	private _lastPlanRetryAt = 0;
	/** Set once the startup session restore has finished; from then on only the live session counts. */
	private _sessionRestoreSettled = false;

	/** How many explicit sign-outs have happened; a change tells a pending operation to stand down. */
	get signOutCount(): number { return this._signOutCount; }

	constructor(
		private readonly host: GitHubAccountServiceHost,
		private readonly storeQuotaReading: (reading: CreditSnapshot | null, at: Date) => Promise<void> = (reading, at) => storeCopilotQuotaReading(getDataDirPath(os.homedir()), reading, at),
	) {}

	/**
	 * Whether GitHub-backed views have a working connection. Unlike {@link getGitHubAuthStatus} this
	 * reads only the live session, never the persisted flag, which can outlive the session.
	 */
	getGitHubConnectionState(): GitHubConnectionState {
		return buildGitHubConnectionState(this.isLiveSessionAuthenticated(), this.lookupHealth.failure, this._dismissedConnectionKey);
	}

	/** The auth provider and GitHub host lookups currently target. Captured before every session lookup. */
	private currentAuthBinding(): string {
		return `${getGitHubAuthProviderId()}|${getConfiguredGitHubEnterpriseUri() ?? ''}`;
	}

	/**
	 * Re-reads VS Code's current session silently, without adopting it, for a caller whose own sync
	 * was superseded. Discards an answer that was itself superseded (another account change, or a
	 * sign-out, landed during the await) and tries again, up to three times; undefined if it never settles.
	 */
	async readCurrentSessionSilently(): Promise<vscode.AuthenticationSession | undefined> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const seq = this._sessionLookupSeq;
			// A host change during the await is a supersession too: the answer may be the old host's session.
			const binding = this.currentAuthBinding();
			const session = await vscode.authentication.getSession(getGitHubAuthProviderId(), ['read:user'], { silent: true });
			if (this._githubSignedOutByUser) { return undefined; }
			if (seq === this._sessionLookupSeq && binding === this.currentAuthBinding()) { return session; }
		}
		return undefined;
	}

	/**
	 * Retries the Copilot plan lookup when its last attempt failed with a connection problem, at most
	 * every five minutes. Without this a startup failure stayed on screen after the network recovered,
	 * because nothing but an auth change re-ran the lookup. Called from the periodic GitHub refresh.
	 */
	retryFailedPlanLookup(now = Date.now()): void {
		if (!this.lookupHealth.hasFailure('plan') || !this.isLiveSessionAuthenticated()) { return; }
		// The session must belong to the host lookups now target: never send another host's token.
		if (this._githubSessionBinding !== this.currentAuthBinding()) { return; }
		if (now - this._lastPlanRetryAt < 5 * 60 * 1000) { return; }
		this._lastPlanRetryAt = now;
		this.host.log('🔄 Retrying the Copilot plan lookup that failed earlier');
		void this.loadAndLogCopilotPlanInfo();
	}

	private isLiveSessionAuthenticated(): boolean {
		return this.githubSession !== undefined && !this._githubSignedOutByUser;
	}

	/**
	 * Records the outcome of a GitHub API lookup. Only timeouts, connection failures and 401/403
	 * count as failures; a success clears them. Republishes when the warning state changes.
	 */
	recordGitHubLookup(source: GitHubLookupSource, result: { ok: true } | { statusCode?: number; error?: string }): void {
		const changed = 'ok' in result ? this.lookupHealth.recordSuccess(source) : this.lookupHealth.recordFailure(source, result);
		if (!changed) { return; }
		const failure = this.lookupHealth.failure;
		this.host.log(failure ? `⚠️ GitHub lookups are failing (${failure.kind}): ${failure.detail}` : '✅ GitHub lookups are working again');
		this.publishGitHubConnectionState();
	}

	/** Hides the warning bar until the connection state changes. */
	dismissGitHubConnectionWarning(): void {
		const state = this.getGitHubConnectionState();
		if (state.status === 'ok') { return; }
		this._dismissedConnectionKey = gitHubConnectionStateKey(state);
		this.publishGitHubConnectionState();
	}

	/**
	 * Pushes the sign-in and connection state to every open surface that shows it: the warning bar
	 * on Usage Analysis › GitHub (through the replay buffer, so a panel opened later still gets it),
	 * and Diagnostics › Settings › GitHub Auth, which otherwise kept showing the state from when it
	 * was opened — e.g. "Authenticated" long after the session was removed in VS Code.
	 */
	publishGitHubConnectionState(): void {
		// A dismissal holds only while the state it hid lasts: once the state moves on (recovered,
		// signed in, a different failure), a later return to it must show the bar again.
		const currentKey = gitHubConnectionStateKey(deriveGitHubConnectionStatus(this.isLiveSessionAuthenticated(), this.lookupHealth.failure));
		this._dismissedConnectionKey = retainedDismissalKey(this._dismissedConnectionKey, currentKey);
		void this.host.usageAnalysisPanel.analysisMessageReplay.publish('githubConnection', {
			command: 'githubConnectionState',
			state: this.getGitHubConnectionState(),
		});
		void this.host.panels.diagnostics?.webview.postMessage({ command: 'githubAuthUpdated', githubAuth: this.getGitHubAuthStatus() });
	}

	setupGitHubAuthListener(context: vscode.ExtensionContext): void {
		context.subscriptions.push(
			vscode.authentication.onDidChangeSessions(async (e) => {
				// Checked against the *public* provider, and before either early return below:
				// the repository-memory cache is keyed by repository and checkout root, not by
				// identity, so a sign-out or account switch would otherwise keep showing data
				// fetched under the old session for up to the full TTL. The handler below filters
				// on getGitHubAuthProviderId(), which names the Enterprise provider on a GHES
				// install — a provider this feature deliberately never authenticates with.
				if (e.provider.id === PUBLIC_GITHUB_AUTH_PROVIDER_ID) { this.host.serverMemories.invalidateServerMemoriesCache(); }
				const authProviderId = getGitHubAuthProviderId();
				if (e.provider.id !== authProviderId) { return; }
				if (this._githubSignedOutByUser) { return; }
				const lookupSeq = ++this._sessionLookupSeq;
				const binding = this.currentAuthBinding();
				const session = await vscode.authentication.getSession(authProviderId, ['read:user'], { silent: true });
				// A sign-out, or a newer session lookup, may have landed while getSession() was pending; don't undo it.
				if (this._githubSignedOutByUser || lookupSeq !== this._sessionLookupSeq) { return; }
				if (session) {
					const previousAccountId = this.githubSession?.account.id;
					this.githubSession = session;
					this._githubSessionBinding = binding;
					// Before any await: passes of the previous account must not start another request.
					if (previousAccountId !== session.account.id) { this.host.githubActivity.invalidateInFlightGitHubActivity(); }
					if (previousAccountId !== session.account.id) { this.lookupHealth.reset(); }
					this.publishGitHubConnectionState();
					await this.host.context.globalState.update('github.authenticated', true);
					await this.host.context.globalState.update('github.username', session.account.label);
					// Queued, not merely awaited: two handler invocations run independently, so an
					// earlier transition still in flight would otherwise finish last and overwrite
					// this identity's scope and replay buffer.
					await this.host.githubActivity._queueGitHubIdentityTransition(
						() => this.host.githubActivity._syncGitHubActivityScope(this.host.githubActivity.githubActivityScope(session.account.label)),
					);
					void this.loadAndLogCopilotPlanInfo();
					if (previousAccountId !== session.account.id) { void this.host.githubActivity.refreshAfterSignIn(); }
				} else {
					// Capture the scope before clearing the session — it is the only way back to the
					// removed account's cache filenames. A session revoked outside the extension is
					// the same event as an explicit sign-out from the user's side, so it purges that
					// identity's files too; clearing only memory would leave them to be served again
					// the moment anyone signs into that account.
					const removedScope = this.host.githubActivity.githubActivityScope();
					this.githubSession = undefined;
					// Before any await: passes of the removed account must not start another request.
					this.host.githubActivity.invalidateInFlightGitHubActivity();
					this.lookupHealth.reset();
					// Published before the awaits below so every open view says "not signed in" at once.
					this.publishGitHubConnectionState();
					await this.host.context.globalState.update('github.authenticated', false);
					await this.host.context.globalState.update('github.username', undefined);
					// Queued for the same reason as the sign-in branch, and one more: a purge that
					// resumed *after* a subsequent sign-in would delete the new account's in-memory
					// snapshots and replay entries and invalidate its in-flight pass.
					await this.host.githubActivity._queueGitHubIdentityTransition(
						() => this.host.githubActivity._purgeGitHubActivityScope(removedScope, 'the GitHub session was removed'),
					);
					this.host.log('GitHub session removed externally — clearing auth state');
					// The preferred account is gone: drop its quota/plan state so no surface keeps showing its
					// budget, then re-list whichever accounts remain.
					this.clearPreferredAccountBudgetState();
					this.refreshBudgetDependentUi();
					this.pushAccountBudgetsToPanels();
					void this.refreshAccountBudgets();
				}
			})
		);
	}

	/**
	 * Authenticate with GitHub using VS Code's authentication API.
	 */
	public async authenticateWithGitHub(): Promise<void> {
		try {
			this.host.log('Attempting GitHub authentication...');
			const signOutCountAtStart = this._signOutCount;
			const binding = this.currentAuthBinding();
			const session = await vscode.authentication.getSession(
				getGitHubAuthProviderId(),
				['read:user'],
				{ createIfNone: true }
			);
			// A sign-out that ran while the sign-in request / account picker was pending was the later user
			// action and must stand; restoring the session here would silently undo it.
			if (signOutCountAtStart !== this._signOutCount) {
				this.host.log('Sign-in result discarded: the user signed out while it was pending');
				return;
			}
			if (session) {
				// Supersedes any silent lookup still in flight.
				this._sessionLookupSeq++;
				this.githubSession = session;
				this._githubSessionBinding = binding;
				this._githubSignedOutByUser = false;
				await this.shareSignedOut(false);
				// Symmetric with sign-out: the flag that suppressed the memory fetch has just
				// been lifted, so re-render rather than leaving the section blank until the
				// next periodic refresh happens to come round.
				this.host.serverMemories.invalidateServerMemoriesCache();
				await this.host.context.globalState.update('github.signedOutByUser', false);
				this.host.log(`✅ Successfully authenticated as ${session.account.label}`);
				vscode.window.showInformationMessage(plainNotificationText(`GitHub authentication successful! Logged in as ${session.account.label}`));
				await this.host.context.globalState.update('github.authenticated', true);
				await this.host.context.globalState.update('github.username', session.account.label);
				// A fresh sign-in starts with a clean slate: earlier failures were another token's.
				this.lookupHealth.reset();
				this.publishGitHubConnectionState();
				void this.loadAndLogCopilotPlanInfo();
				void this.host.githubActivity.refreshAfterSignIn();
			}
		} catch (error) {
			this.host.error('GitHub authentication failed:', error);
			vscode.window.showErrorMessage('Failed to authenticate with GitHub. Please try again.');
		}
	}

	/**
	 * Sign out from GitHub.
	 */
	public async signOutFromGitHub(): Promise<void> {
		try {
			this.host.log('Signing out from GitHub...');
			const signedOutScope = this.host.githubActivity.githubActivityScope();
			this.githubSession = undefined;
			this._githubSignedOutByUser = true;
			this._signOutCount++;
			this._sessionLookupSeq++;
			this._accountBudgets = [];
			this._accountBudgetsRefreshSeq++;
			this.lookupHealth.reset();
			this.clearPreferredAccountBudgetState();
			this.pushAccountBudgetsToPanels();
			this.refreshBudgetDependentUi();
			this.publishGitHubConnectionState();
			await this.shareSignedOut(true);
			// Again now that other windows can see the sign-out: one may have stored a reading just before.
			this.removeStoredQuotaReading();
			await this.host.context.globalState.update('github.authenticated', false);
			await this.host.context.globalState.update('github.username', undefined);
			await this.host.context.globalState.update('github.signedOutByUser', true);
			// Clear the repository-memory cache with the other GitHub-derived snapshots below.
			// Explicit sign-out revokes nothing at the provider — the VS Code session survives —
			// so without this an already-fetched analysis stays renderable, and the next refresh
			// would happily reuse that still-valid session.
			this.host.serverMemories.invalidateServerMemoriesCache();
			// Purge the signed-out identity's cached GitHub activity: it is that account's private
			// data, and nothing should be able to serve it back after they signed out. The scope is
			// computed from the session captured above, before it was cleared. This also pushes the
			// empty, unauthenticated snapshot to the analysis panel, so the Repository PRs and Cloud
			// Agent tabs stop showing the signed-out account's rows.
			await this.host.githubActivity._purgeGitHubActivityScope(signedOutScope, 'the user signed out of GitHub');
			this.host.log('✅ Successfully signed out from GitHub');
			vscode.window.showInformationMessage('Signed out from GitHub successfully.');

		} catch (error) {
			this.host.error('Failed to sign out from GitHub:', error);
			vscode.window.showErrorMessage('Failed to sign out from GitHub.');
		}
	}

	/**
	 * Get the current GitHub authentication status.
	 */
	public getGitHubAuthStatus(): { authenticated: boolean; username?: string } {
		// Check in-memory session first — avoids race with globalState writes on startup
		if (this.githubSession) {
			return { authenticated: true, username: this.githubSession.account.label };
		}
		// The persisted flag only bridges startup, before the restore has looked for a session. After
		// that it can lag a sign-out (it is cleared after the session is, across awaits), and reading
		// it then showed a removed account as still authenticated.
		if (this._sessionRestoreSettled) { return { authenticated: false }; }
		const authenticated = this.host.context.globalState.get<boolean>('github.authenticated', false);
		const username = this.host.context.globalState.get<string>('github.username');
		return { authenticated, username };
	}

	/**
	 * Check if the user is authenticated with GitHub.
	 */
	public isGitHubAuthenticated(): boolean {
		// Primary check: in-memory session
		if (this.githubSession !== undefined) {
			return true;
		}
		// Fallback: check persisted state (session may not be restored yet)
		// Note: This may be true even if the session is expired
		// The restoreGitHubSession method will reconcile this on startup
		return this.host.context.globalState.get<boolean>('github.authenticated', false);
	}

	/**
	 * Get the current GitHub session (if authenticated).
	 */
	public getGitHubSession(): vscode.AuthenticationSession | undefined {
		return this.githubSession;
	}

	/**
	 * Restore GitHub authentication session on extension startup.
	 * Always attempts a silent getSession so that a pre-existing VS Code GitHub
	 * session (e.g. from GitHub Copilot) is picked up automatically.
	 */
	async restoreGitHubSession(): Promise<void> {
		try {
			await this.restoreGitHubSessionCore();
		} finally {
			this._sessionRestoreSettled = true;
			// The first state the views get: before this the session is merely "not restored yet".
			this.publishGitHubConnectionState();
		}
	}

	private async restoreGitHubSessionCore(): Promise<void> {
		try {
			// Respect explicit sign-out — don't auto-restore until user clicks Authenticate again
			this._githubSignedOutByUser = this.host.context.globalState.get<boolean>('github.signedOutByUser', false);
			if (this._githubSignedOutByUser) {
				this.host.log('GitHub session restore skipped — user signed out explicitly');
				return;
			}

			// Always try silently — never prompt (silent: true suppresses the Accounts-menu
			// sign-in badge). This picks up sessions from Copilot or other extensions that
			// already authenticated the user with GitHub, without nagging users who never
			// intend to sign in here.
			const lookupSeq = ++this._sessionLookupSeq;
			const binding = this.currentAuthBinding();
			const session = await vscode.authentication.getSession(getGitHubAuthProviderId(), ['read:user'], { silent: true });
			// Same race as the session listener: a sign-out or a newer lookup during the await must stand.
			if (this._githubSignedOutByUser || lookupSeq !== this._sessionLookupSeq) { return; }
			if (session) {
				this.githubSession = session;
				this._githubSessionBinding = binding;
				this.host.log(`✅ GitHub session found for ${session.account.label}`);
				await this.host.context.globalState.update('github.authenticated', true);
				await this.host.context.globalState.update('github.username', session.account.label);
				void this.loadAndLogCopilotPlanInfo();
			} else {
				// No preferred session here, but other signed-in accounts may exist — list them anyway
				// so each shows its "sign in" prompt instead of waiting for a later auth event.
				void this.refreshAccountBudgets();
				const wasAuthenticated = this.host.context.globalState.get<boolean>('github.authenticated', false);
				if (wasAuthenticated) {
					// Session was present before but is gone now — clear stored state
					this.host.log('GitHub session not found - clearing authenticated state');
					await this.host.context.globalState.update('github.authenticated', false);
					await this.host.context.globalState.update('github.username', undefined);
				}
			}
		} catch (error) {
			this.host.warn('Failed to restore GitHub session: ' + String(error));
			await this.host.context.globalState.update('github.authenticated', false);
			await this.host.context.globalState.update('github.username', undefined);
		}
	}

	/**
	 * Fetch and log Copilot plan information and token endpoint metadata for the authenticated user.
	 * Both API calls run in parallel so all Copilot info is logged together as a single grouped block.
	 * For enterprise or business plans, also discovers the enterprise/org and checks the premium request budget.
	 * Best-effort: each call is independent — a failure in one does not suppress the other.
	 */
	private async loadAndLogCopilotPlanInfo(): Promise<void> {
		const session = this.githubSession;
		// Rechecked here as the last line of defence: a continuation that began before an explicit sign-out
		// must not start a fresh load (and a fresh generation) that repopulates the cleared budget state.
		if (!session || this._githubSignedOutByUser) { return; }
		// A session obtained for another provider or Enterprise host is never sent to the current one.
		if (this._githubSessionBinding !== this.currentAuthBinding()) {
			this.host.log('Copilot plan lookup skipped — the GitHub host changed since this session was obtained');
			return;
		}
		// logCopilotPlanResult() only overwrites fields the response contains, so a switch to an account whose
		// lookup fails or omits a quota would otherwise keep the previous account's budget on screen.
		if (this._preferredPlanAccountId !== undefined && this._preferredPlanAccountId !== session.account.id) {
			this.clearPreferredAccountBudgetState();
			this.refreshBudgetDependentUi();
			this.pushAccountBudgetsToPanels();
		}
		this._preferredPlanAccountId = session.account.id;
		const generation = ++this._preferredPlanGeneration;
		const binding = this.currentAuthBinding();
		// Also stale as soon as the live session is another account or signed out: the auth listener
		// installs a new session before its next load bumps the generation, and an old lookup finishing
		// in between must not publish its quota or failure as the new account's.
		const isStale = (): boolean => generation !== this._preferredPlanGeneration
			|| this._githubSignedOutByUser
			|| this.githubSession?.account.id !== session.account.id
			// The configured host changed: neither its results nor any follow-up request may use this token.
			|| this.currentAuthBinding() !== binding;

		const [planResult, tokenResult] = await Promise.all([
			fetchCopilotPlanInfo(session.accessToken).catch((err): ReturnType<typeof fetchCopilotPlanInfo> => Promise.resolve({ error: String(err) })),
			fetchCopilotTokenEndpointInfo(session.accessToken).catch((err): ReturnType<typeof fetchCopilotTokenEndpointInfo> => Promise.resolve({ error: String(err) })),
		]);
		// Applying the result writes the plan/quota caches, so a lookup that outlived a sign-out, an
		// account removal/switch, or was superseded by a newer load must not touch them.
		if (isStale()) { this.host.log('Copilot plan lookup superseded (sign-out or account change) — discarding its result'); return; }
		// copilot_internal/user is the budget call; its outcome says whether GitHub lookups work at all.
		this.recordGitHubLookup('plan', planResult.planInfo && !planResult.error ? { ok: true } : planResult);

		const isOrgPlan = this.logCopilotPlanResult(planResult);
		this.logCopilotTokenResult(tokenResult);

		if (isOrgPlan) {
			await this.loadAndLogEnterpriseInfo(session, isStale);
			if (isStale()) { return; }
		}

		// Publish the refreshed preferred-account quota now: the account enumeration below is best-effort and
		// can fail, which must not leave open panels showing the quota from before this refresh.
		this.pushAccountBudgetsToPanels();

		await this.refreshAccountBudgets();
		if (isStale()) { return; }

		// The plan info above may have populated a new Copilot plan quota / budget
		// (via captureQuotaEntitlement). The status bar tooltip flyout is only rebuilt
		// during token refreshes, so refresh it now so the freshly-fetched budget shows
		// up immediately after sign-in instead of only on the next 5-minute refresh.
		if (this.host.stats.detailed) {
		this.refreshBudgetDependentUi();
	}
	}

	/**
	 * Silent session lookup for the periodic PR / cloud-agent collectors. Adopts the session as the
	 * extension's own when it has none yet (so a pre-existing VS Code sign-in is picked up), but never
	 * undoes an explicit sign-out or overwrites a newer lookup: it returns undefined, adopting nothing,
	 * when a sign-out ran or another session lookup started while `getSession()` was pending.
	 *
	 * It only *reads* `_sessionLookupSeq` — it must not bump it, or this hourly refresh would cancel the
	 * auth listener's lookup right after an account switch.
	 */
	async syncSilentGitHubSession(): Promise<vscode.AuthenticationSession | undefined> {
		const seqAtStart = this._sessionLookupSeq;
		const binding = this.currentAuthBinding();
		const session = await vscode.authentication.getSession(getGitHubAuthProviderId(), ['read:user'], { silent: true });
		// A host change during the await means the answer may be the previous host's session: adopt
		// and return nothing (callers fall back to the guarded readCurrentSessionSilently()).
		const isCurrent = (): boolean => !this._githubSignedOutByUser && seqAtStart === this._sessionLookupSeq && binding === this.currentAuthBinding();
		if (!isCurrent()) { return undefined; }
		if (session && !this.githubSession) {
			this.githubSession = session;
			this._githubSessionBinding = binding;
			this.host.log(`✅ GitHub session synced from existing VS Code auth: ${session.account.label}`);
			this.publishGitHubConnectionState();
			await this.persistGitHubAuthState();
			// Rechecked after the awaited writes: a sign-out, newer lookup or host change during them wins.
			if (!isCurrent() || this.githubSession !== session) { return undefined; }
		}
		return session;
	}

	/**
	 * Writes the signed-in flag and username from the in-memory session. The flag is issued first, so a
	 * sign-out that lands afterwards queues its own signed-out write behind it; the username is re-read
	 * after the first await so it reflects that sign-out rather than a stale snapshot.
	 */
	private async persistGitHubAuthState(): Promise<void> {
		await this.host.context.globalState.update('github.authenticated', this.githubSession !== undefined);
		await this.host.context.globalState.update('github.username', this.githubSession?.account.label);
	}

	/**
	 * Looks up the Copilot budget for every GitHub account signed in to VS Code, then refreshes the
	 * tooltip and any open panels. Silent (never prompts) and best-effort: a failure leaves the
	 * previous result in place. Skipped after an explicit sign-out from this extension.
	 *
	 * Scope: only the provider named by getGitHubAuthProviderId() — `github` by default, or
	 * `github-enterprise` when `github-enterprise.uri` is set. Accounts on the other provider are not
	 * listed because the plan lookup is bound to that one configured API host.
	 */
	private async refreshAccountBudgets(): Promise<void> {
		if (this._githubSignedOutByUser) {
			this._accountBudgets = [];
			return;
		}
		const seq = ++this._accountBudgetsRefreshSeq;
		const currentBinding = this.currentAuthBinding();
		try {
			const plans = copilotPlansData.plans as Record<string, { name: string }>;
			const planNames = Object.fromEntries(Object.entries(plans).map(([id, p]) => [id, p.name]));
			const sessionAtStart = this.githubSession;
			// Rechecked right before every plan request and before publishing: a host change, a newer
			// enumeration, a sign-out or the extension's session changing (removed or switched) all end
			// this one, so no token it holds is sent after that.
			const enumerationStale = (): boolean => this.currentAuthBinding() !== currentBinding
				|| seq !== this._accountBudgetsRefreshSeq
				|| this._githubSignedOutByUser
				|| this.githubSession !== sessionAtStart;
			const fetchPlanOnSameHost = (token: string): ReturnType<typeof fetchCopilotPlanInfo> => (enumerationStale()
				? Promise.resolve({ error: 'Cancelled: the GitHub session or host changed during the lookup' })
				: fetchCopilotPlanInfo(token));
			const budgets = await fetchAllAccountBudgets(withKnownSession(vscode.authentication, this.githubSession, this._githubSessionBinding, currentBinding), getGitHubAuthProviderId(), fetchPlanOnSameHost, planNames);
			if (seq !== this._accountBudgetsRefreshSeq || enumerationStale()) { return; }
			this._accountBudgets = budgets;
			this.host.log(`GitHub accounts in VS Code: ${budgets.length === 0 ? 'none' : budgets.map((b) => `${b.label} (${b.status})`).join(', ')}`);
			this.refreshBudgetDependentUi();
			this.pushAccountBudgetsToPanels();
		} catch (error) {
			this.host.warn('Failed to load per-account Copilot budgets: ' + String(error));
		}
	}

	/** Forgets the plan and quota snapshot of the preferred account (sign-out, or the account was removed). */
	private clearPreferredAccountBudgetState(invalidateInFlight = true): void {
		if (invalidateInFlight) {
			this._preferredPlanGeneration++;
			this._preferredPlanAccountId = undefined;
			// The account is gone (signed out, session removed, switched), so its stored reading goes too:
			// an earlier window may have stored one even when this one's lookup never succeeded.
			this.removeStoredQuotaReading();
		}
		this._copilotPlanResolved = undefined;
		this._copilotQuotaEntitlements = {};
	}

	/**
	 * Present while the user is signed out in this extension. A file, because an open window does not
	 * see another window's `globalState` changes; the folder is shared by all windows of this edition.
	 */
	private signedOutFlagPath(): string {
		return path.join(this.host.context.globalStorageUri.fsPath, 'github-signed-out');
	}

	/** Tells the other windows about an explicit sign-out or sign-in, one after the other. */
	private shareSignedOut(signedOut: boolean): Promise<void> {
		this._signedOutShareQueue = this._signedOutShareQueue.then(async () => {
			const flagPath = this.signedOutFlagPath();
			if (!signedOut) { return fs.promises.rm(flagPath, { force: true }); }
			await fs.promises.mkdir(path.dirname(flagPath), { recursive: true });
			await fs.promises.writeFile(flagPath, '');
		}).catch((error) => this.host.warn(`Could not share the GitHub sign-${signedOut ? 'out' : 'in'} with other windows: ${error}`));
		return this._signedOutShareQueue;
	}

	/** Whether the user signed out in any window. */
	private async isSignedOutInAnyWindow(): Promise<boolean> {
		return fs.promises.access(this.signedOutFlagPath()).then(() => true, () => false);
	}

	/** Drops this window's reading and the stored one, whichever window stored it. */
	private removeStoredQuotaReading(): void {
		this._quotaStored = true;
		this.setCopilotQuotaReading(undefined);
	}

	/**
	 * Keeps the reading for this window's cost figures and stores it for the CLI and the desktop app,
	 * which have no sign-in to read it with. Only github.com readings are stored, like the credit ledger's,
	 * and none after a sign-out in any window: that leaves the VS Code session, and so this window's
	 * lookups, alive.
	 */
	private setCopilotQuotaReading(reading: CreditSnapshot | undefined): void {
		this.copilotQuotaReading = reading;
		const isGitHubCom = getGitHubAuthProviderId() === PUBLIC_GITHUB_AUTH_PROVIDER_ID;
		const stored = isGitHubCom ? reading : undefined;
		if (!stored && !(this._quotaStored && isGitHubCom)) { return; }
		this._quotaStored = stored !== undefined;
		// Taken now, not when the queue gets to it: a removal must not reject a reading from after it.
		const at = new Date();
		this._quotaStoreQueue = this._quotaStoreQueue
			.then(async () => {
				// A reading taken before the flag was there is older than the removal that follows the flag.
				if (stored && await this.isSignedOutInAnyWindow()) { return; }
				await this.storeQuotaReading(stored ?? null, at);
			})
			.catch((error) => this.host.warn(`Could not store the Copilot quota reading: ${error}`));
	}

	/**
	 * Sends the budget state to the open panels that show it: the per-account list plus the preferred
	 * account's balance / quota, so clearing or refreshing that state reaches every surface.
	 */
	private pushAccountBudgetsToPanels(): void {
		// Through the replay buffer: a lookup that finishes before the panel's listener is ready is re-sent on readiness.
		void this.host.usageAnalysisPanel.analysisMessageReplay.publish('accountBudgets', {
			command: 'updateAccountBudgets',
			accountBudgets: this._accountBudgets,
			copilotApiBalance: this.host.usageAnalysisPanel._buildCopilotApiBalance(),
		});
		void this.host.panels.diagnostics?.webview.postMessage({
			command: 'accountBudgetsUpdated',
			accountBudgets: this._accountBudgets,
			quotaEntitlements: this._copilotQuotaEntitlements,
		});
	}

	/** Puts the current quota in the last computed month's cost, then rebuilds the status bar and
	 *  the open Details panel from it, so a change — e.g. the Copilot plan quota picked up
	 *  right after GitHub sign-in — is reflected without waiting for the next refresh.
	 *  No-op until the first stats computation has produced a tooltip to update. */
	private refreshBudgetDependentUi(): void {
		const stats = this.host.stats.detailed;
		if (!stats) { return; }
		const month = this.host.periodStats.withUntrackedCopilotCost(stats.month);
		const costChanged = month.estimatedCostCopilot !== stats.month.estimatedCostCopilot;
		stats.month = month;
		this.host.statusBar.updateStatusBarAndTooltip(stats);
		if (costChanged) { this.host.detailsPanel.refreshDetailsPanelCosts(stats); }
	}

	private logCopilotPlanResult(planResult: { planInfo?: any; statusCode?: number; error?: string }): boolean {
		const { planInfo, statusCode: planStatus, error: planError } = planResult;
		if (planError || !planInfo) {
			this.host.warn(`Copilot plan info unavailable (HTTP ${planStatus ?? 'n/a'}): ${planError ?? 'no data'}`);
			return false;
		}
		const planId = planInfo.copilot_plan as string | undefined;
		const planIdLower = (planId ?? '').toLowerCase();
		// Business and Enterprise plans are both backed by a GitHub Enterprise — show enterprise/budget info for both
		const isOrgPlan = planIdLower.includes('enterprise') || planIdLower.includes('business');
		const plans = copilotPlansData.plans as Record<string, { name: string; monthlyPremiumRequests: number | null; monthlyPricePerUser: number; monthlyAiCreditsUsd: number }>;
		const knownPlan = planId ? plans[planId] : undefined;
		const planLabel = knownPlan ? `${knownPlan.name} (${planId})` : (planId ?? 'unknown');
		this.host.log(`Copilot plan: ${planLabel}`);
		this.logCopilotPlanDetails(planId, knownPlan, planInfo);
		return isOrgPlan;
	}

	private logCopilotTokenResult(tokenResult: { info?: any; statusCode?: number; error?: string }): void {
		const { info, statusCode: tokenStatus, error: tokenError } = tokenResult;
		if (tokenError || !info) {
			this.host.warn(`Copilot token endpoint info unavailable (HTTP ${tokenStatus ?? 'n/a'}): ${tokenError ?? 'no data'}`);
			return;
		}
		if (info.endpoints?.api) { this.host.log(`  Copilot API endpoint: ${info.endpoints.api}`); }
		if (info.expires_at !== undefined) { this.host.log(`  Copilot token valid until: ${new Date(info.expires_at * 1000).toISOString()}`); }
		if (info.sku) { this.host.log(`  Copilot SKU: ${info.sku}`); }
	}

	/**
	 * Discover which GitHub Enterprise(s) the user belongs to and fetch the premium request budget.
	 * Fires for both Copilot Business and Copilot Enterprise plans (both are backed by a GitHub Enterprise).
	 * Uses GraphQL viewer.enterprises and the enterprise billing/budgets endpoint.
	 * Best-effort: requires enterprise admin or billing manager for budget data.
	 */
	private async loadAndLogEnterpriseInfo(session: vscode.AuthenticationSession, isStale: () => boolean): Promise<void> {
		// Checked before each follow-up request: a host change, sign-out or account switch while an
		// earlier request was pending must not send this token anywhere else.
		if (isStale()) { return; }
		const { enterprises, error: entError } = await fetchUserEnterprises(session.accessToken);
		if (isStale()) { return; }
		if (entError || !enterprises?.length) {
			this.host.warn(`Enterprise discovery unavailable: ${entError ?? 'no enterprises found'}`);
			return;
		}

		const username = session.account.label;
		this.host.log(`  Enterprise(s): ${enterprises.map((e) => `${e.name} (${e.slug})`).join(', ')}`);

		// Fetch budget for each enterprise in parallel
		const budgetResults = await Promise.all(
			enterprises.map((e) =>
				fetchEnterprisePremiumBudgets(e.slug, username, session.accessToken)
					.then((r) => ({ enterprise: e, ...r }))
					.catch((err) => ({ enterprise: e, error: String(err) }))
			)
		);

		for (const result of budgetResults) {
			this.logEnterpriseBudgetResult(result as { enterprise: { slug: string; name: string }; budgets?: any[]; statusCode?: number; error?: string });
		}
	}

	private logEnterpriseBudgetResult(result: { enterprise: { slug: string; name: string }; budgets?: any[]; statusCode?: number; error?: string }): void {
		const { enterprise, budgets, statusCode, error } = result;
		if (error) {
			// 403 means the user isn't an admin/billing manager — log quietly
			const isForbidden = statusCode === 403 || error.includes('403');
			if (isForbidden) {
				this.host.log(`  Budget (${enterprise.slug}): not accessible (requires enterprise admin or billing manager)`);
			} else {
				this.host.warn(`  Budget fetch failed for ${enterprise.slug} (HTTP ${statusCode ?? 'n/a'}): ${error}`);
			}
			return;
		}
		if (!budgets?.length) {
			this.host.log(`  Budget (${enterprise.slug}): no premium request budgets configured`);
			return;
		}
		for (const budget of budgets) {
			const amount = budget.budget_amount !== undefined ? `$${budget.budget_amount}` : 'n/a';
			const block = budget.prevent_further_usage ? ', blocks usage' : '';
			this.host.log(`  Budget (${enterprise.slug}): ${amount}/month${block} [${budget.budget_scope ?? 'unknown scope'}]`);
		}
	}

	private logCopilotPlanDetails(planId: string | undefined, knownPlan: { name: string; monthlyPremiumRequests: number | null; monthlyPricePerUser: number; monthlyAiCreditsUsd: number } | undefined, planInfo: any): void {
		// A successful response is authoritative: start from empty so a quota or plan it no longer reports
		// (plan change, quota removed) is not carried over from the previous lookup of the same account.
		this.clearPreferredAccountBudgetState(false);
		this.logKnownPlanEntry(planId, knownPlan);
		if (this._copilotPlanResolved) {
			this._copilotPlanResolved.isMCPEnabled = typeof planInfo?.is_mcp_enabled === 'boolean' ? planInfo.is_mcp_enabled : undefined;
		}
		this.logPlanInfoUserFields(planInfo);
		this.logQuotaSnapshots(planInfo.quota_snapshots);
		this.setCopilotQuotaReading(parseQuotaSnapshot(planInfo, new Date()) ?? undefined);
		this.logLegacyPlanFields(planInfo);
	}

	private logKnownPlanEntry(planId: string | undefined, knownPlan: { name: string; monthlyPremiumRequests: number | null; monthlyPricePerUser: number; monthlyAiCreditsUsd: number } | undefined): void {
		if (knownPlan) {
			const credits = knownPlan.monthlyPremiumRequests !== null ? `${knownPlan.monthlyPremiumRequests.toLocaleString()}/month` : 'unlimited';
			this.host.log(`  Monthly premium requests: ${credits}`);
			const aiCredits = knownPlan.monthlyAiCreditsUsd > 0 ? `$${knownPlan.monthlyAiCreditsUsd}/month included` : 'none';
			this.host.log(`  Monthly AI credits: ${aiCredits}`);
			this._copilotPlanResolved = {
				planId: planId!,
				planName: knownPlan.name,
				monthlyAiCreditsUsd: knownPlan.monthlyAiCreditsUsd,
				monthlyPremiumRequests: knownPlan.monthlyPremiumRequests,
			};
		} else if (planId) {
			this._copilotPlanResolved = { planId, planName: planId, monthlyAiCreditsUsd: 0, monthlyPremiumRequests: null };
		}
	}

	private logFieldIfDefined(label: string, value: any): void {
		if (value !== null && value !== undefined) {
			this.host.log(`  ${label}: ${value}`);
		}
	}

	private pushPartIfDefined(parts: string[], text: string, value: any): void {
		if (value !== null && value !== undefined) {
			parts.push(text);
		}
	}

	private logPlanInfoUserFields(planInfo: any): void {
		// Log user info from copilot_internal/user response
		this.logFieldIfDefined('Login', planInfo.login);
		this.logFieldIfDefined('Chat enabled', planInfo.chat_enabled);
		this.logFieldIfDefined('CLI enabled', planInfo.cli_enabled);
		this.logFieldIfDefined('MCP enabled', planInfo.is_mcp_enabled);
		this.logFieldIfDefined('Editor preview features', planInfo.editor_preview_features_enabled);
		this.logFieldIfDefined('Copilotignore enabled', planInfo.copilotignore_enabled);
		this.logFieldIfDefined('Restricted telemetry', planInfo.restricted_telemetry);
		this.logFieldIfDefined('Access type SKU', planInfo.access_type_sku);
		this.logFieldIfDefined('Assigned date', planInfo.assigned_date);
		if (Array.isArray(planInfo.organization_list)) {
			this.host.log(`  Organizations: ${planInfo.organization_list.join(', ')}`);
		}
		this.logFieldIfDefined('Quota reset date (UTC)', planInfo.quota_reset_date_utc);
		this.logFieldIfDefined('Quota reset date', planInfo.quota_reset_date);
		this.logFieldIfDefined('Token-based billing', planInfo.token_based_billing);
		this.logFieldIfDefined('Analytics tracking ID', planInfo.analytics_tracking_id);
	}

	private captureQuotaEntitlement(key: string, qs: any): void {
		if (qs.entitlement === null || qs.entitlement === undefined) { return; }
		if (key === 'premium_interactions') {
			this._copilotQuotaEntitlements.premium_interactions = qs.entitlement / 100;
			if (qs.quota_remaining !== null && qs.quota_remaining !== undefined) {
				this._copilotQuotaEntitlements.premium_interactions_remaining = Number(qs.quota_remaining);
			}
		} else if (key === 'completions') {
			this._copilotQuotaEntitlements.completions = qs.entitlement / 100;
		}
	}

	private pushEntitlementPart(parts: string[], entitlement: any): void {
		if (entitlement !== null && entitlement !== undefined) {
			parts.push(`entitlement=${entitlement} cents ($${(entitlement / 100).toFixed(2)})`);
		}
	}

	private logQuotaSnapshotEntry(key: string, snapshot: any): void {
		const qs = snapshot as any;
		if (typeof qs !== 'object' || qs === null) { return; }

		this.captureQuotaEntitlement(key, qs);

		const parts: string[] = [];
		this.pushPartIfDefined(parts, `id=${qs.quota_id}`, qs.quota_id);
		this.pushEntitlementPart(parts, qs.entitlement);
		this.pushPartIfDefined(parts, `unlimited=${qs.unlimited}`, qs.unlimited);
		this.pushPartIfDefined(parts, `remaining=${qs.quota_remaining}`, qs.quota_remaining);
		this.pushPartIfDefined(parts, `${qs.percent_remaining}%`, qs.percent_remaining);
		this.pushPartIfDefined(parts, `overage=${qs.overage_count}`, qs.overage_count);
		this.pushPartIfDefined(parts, `reset=${qs.quota_reset_at}`, qs.quota_reset_at);
		if (parts.length > 0) {
			this.host.log(`  Quota (${key}): ${parts.join(', ')}`);
		}
	}

	private logQuotaSnapshots(quotaSnapshots: any): void {
		if (!quotaSnapshots || typeof quotaSnapshots !== 'object') { return; }
		for (const [key, snapshot] of Object.entries(quotaSnapshots)) {
			this.logQuotaSnapshotEntry(key, snapshot);
		}
	}

	private logLegacyPlanFields(planInfo: any): void {
		// Log legacy fields if present (for backwards compatibility)
		this.logFieldIfDefined('IDE chat', planInfo.ide_chat);
		this.logFieldIfDefined('Agent mode', planInfo.copilot_ide_agent);
		this.logFieldIfDefined('Public code suggestions', planInfo.public_code_suggestions);
		this.logFieldIfDefined('Unlimited PR summaries', planInfo.unlimited_pr_summaries);
	}
}
