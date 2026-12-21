/**
 * The Usage Analysis "Copilot Dreaming" section's host side: runs a check when the user clicks
 * one of its buttons (never in the background), turns the runs into insights with the shared
 * `summarizeDreaming()`, keeps the last result per account in extension storage, and posts it to
 * the webview.
 *
 * - "Check my Dreaming" uses the extension's `read:user` GitHub session, found silently.
 * - "Check this repository" and "Check all my repositories" also need a separate
 *   `read:user repo` sign-in, which VS Code asks the user to approve on the first click. The
 *   extension's own `read:user` session is left as it is. Declining still shows the personal part.
 *
 * The sign-out guards are the probe command's (`commands/copilotDreamsProbe.ts`): a disconnect,
 * a sign-out from VS Code's Accounts menu, or a change of sign-in while a check runs stops the
 * remaining requests and drops the result. Nothing here is sent to the sharing server, and the
 * token is never stored or posted.
 */
import * as https from 'https';
import * as vscode from 'vscode';
import {
	fetchDreamRuns,
	fetchMemorySwitch,
	lookUpRepositories,
	summarizeDreaming,
	type DreamingCheckScope,
	type DreamingInsights,
	type DreamingRepoPermission,
	type DreamRunsFetch,
	type RepositoryLookup,
} from '../../../src/copilotDreams';
import { createRequestFetch } from '../commands/copilotDreamsProbe';
import { discoverGitHubRepos } from '../githubPrService';
import type { PanelSlots } from '../panels/panelSlots';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';

/** The scopes a webview may ask for. */
export const DREAMING_CHECK_SCOPES: readonly DreamingCheckScope[] = ['personal', 'workspace', 'all'];
export const isDreamingCheckScope = (value: unknown): value is DreamingCheckScope => DREAMING_CHECK_SCOPES.includes(value as DreamingCheckScope);
/** The `repo` sign-in: same scopes as the probe's retry, so VS Code hands back the same session. */
export const DREAMING_REPO_SCOPES = ['read:user', 'repo'];
/** globalState key: the last result per account (lower-cased login). */
export const DREAMING_STORAGE_KEY = 'copilotDreaming.lastResults';
const MAX_STORED_ACCOUNTS = 5;

/** Why a check shows no new result. */
export type DreamingNotice = 'signed-out' | 'no-session' | 'failed';

/** What the webview section renders. */
export interface DreamingViewState {
	running?: DreamingCheckScope;
	result?: DreamingInsights | null;
	notice?: DreamingNotice;
}

export interface DreamingSession { id: string; accessToken: string; account: { label: string } }

/** What {@link CopilotDreamingService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface CopilotDreamingServiceHost {
	readonly panels: Pick<PanelSlots, 'analysis'>;
	/** Set when the user disconnected GitHub here; `signOutCount` counts every explicit sign-out. */
	readonly github: { readonly _githubSignedOutByUser: boolean; readonly signOutCount: number };
	readonly serverMemories: { resolveWorkspaceRepoSlug(): { repo: string } | undefined };
	readonly githubActivity: { _buildWorkspacePaths(): string[] };
	readonly context: { readonly globalState: vscode.Memento };
	log(message: string): void;
}

/** The service's outside effects, injectable so tests drive it without VS Code or the network. */
export interface CopilotDreamingDeps {
	/** The extension's `read:user` session, silently; never a prompt. */
	getSession(): Promise<DreamingSession | undefined>;
	/** The `read:user repo` session: silent first, then VS Code's consent prompt. Undefined when declined. */
	getRepoSession(): Promise<DreamingSession | undefined>;
	/** Call `onChanged` when the public GitHub sign-ins change. */
	watchSessions(onChanged: () => void): { dispose(): void };
	/** Whether the session with this id is still the current `read:user` session. */
	isCurrentSession(sessionId: string): Promise<boolean>;
	/** The transport; `isCancelled` stops redirects once the check is cancelled. */
	createFetch(isCancelled: () => boolean): typeof fetch;
	/** github.com repositories of the workspace paths. */
	discoverRepos(workspacePaths: string[]): Promise<Array<{ owner: string; repo: string }>>;
	now(): Date;
	post(message: { command: 'copilotDreaming'; state: DreamingViewState }): void;
}

export function createDefaultDreamingDeps(host: CopilotDreamingServiceHost): CopilotDreamingDeps {
	return {
		getSession: async () => vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true }),
		getRepoSession: async () => {
			const silent = await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, DREAMING_REPO_SCOPES, { silent: true });
			if (silent) { return silent; }
			// createIfNone rejects when the user declines the consent dialog: treat that as no session.
			try { return await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, DREAMING_REPO_SCOPES, { createIfNone: true }); } catch { return undefined; }
		},
		watchSessions: onChanged => vscode.authentication.onDidChangeSessions(e => {
			if (e.provider.id === PUBLIC_GITHUB_AUTH_PROVIDER_ID) { onChanged(); }
		}),
		isCurrentSession: async sessionId => (await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true }))?.id === sessionId,
		createFetch: isCancelled => createRequestFetch(https.request, isCancelled),
		// No enterprise host: these routes are public github.com only.
		discoverRepos: paths => discoverGitHubRepos(paths),
		now: () => new Date(),
		post: message => { void host.panels.analysis?.webview.postMessage(message); },
	};
}

/** What a check holds on to, to tell when its token is no longer the user's choice. */
interface Guard {
	readonly signOutsAtStart: number;
	sessionsChanged: boolean;
	/** A session lookup is in progress: a change then may be its own sign-in, checked after. */
	lookupPending: boolean;
	changedDuringLookup: boolean;
}

class SignedOut extends Error {}
class NoSession extends Error {}

export function dreamingAccountKey(label: string): string {
	return label.trim().toLowerCase();
}

export class CopilotDreamingService {
	private running: DreamingCheckScope | undefined;
	private readonly deps: CopilotDreamingDeps;

	constructor(private readonly host: CopilotDreamingServiceHost, deps?: CopilotDreamingDeps) {
		this.deps = deps ?? createDefaultDreamingDeps(host);
	}

	/** The webview asks for the last stored result when it renders the section. No network request. */
	async loadLast(): Promise<void> {
		this.deps.post({ command: 'copilotDreaming', state: { ...(this.running ? { running: this.running } : {}), result: await this.storedForCurrentAccount() } });
	}

	/** Run a check for one of the section's buttons. A second click while one runs is ignored. */
	async check(scope: DreamingCheckScope): Promise<void> {
		if (!isDreamingCheckScope(scope)) { return; }
		if (this.running) {
			this.host.log(`Copilot Dreaming: a ${this.running} check is already running; ignoring the ${scope} click`);
			return;
		}
		this.running = scope;
		const previous = await this.storedForCurrentAccount();
		this.deps.post({ command: 'copilotDreaming', state: { running: scope, result: previous } });
		let state: DreamingViewState;
		try {
			const insights = await this.runCheck(scope);
			await this.store(insights);
			state = { result: insights };
		} catch (error) {
			if (error instanceof SignedOut) {
				this.host.log(`Copilot Dreaming: stopped ${error.message}, GitHub is disconnected or its sign-in changed`);
				state = { result: null, notice: 'signed-out' };
			} else if (error instanceof NoSession) {
				state = { result: previous, notice: 'no-session' };
			} else {
				this.host.log(`Copilot Dreaming check failed: ${error instanceof Error ? error.message : String(error)}`);
				state = { result: previous, notice: 'failed' };
			}
		} finally {
			this.running = undefined;
		}
		this.deps.post({ command: 'copilotDreaming', state });
	}

	private async runCheck(scope: DreamingCheckScope): Promise<DreamingInsights> {
		const guard: Guard = { signOutsAtStart: this.host.github.signOutCount, sessionsChanged: false, lookupPending: true, changedDuringLookup: false };
		this.stopIfSignedOut(guard, 'before starting');
		const watcher = this.deps.watchSessions(() => {
			if (guard.lookupPending) { guard.changedDuringLookup = true; } else { guard.sessionsChanged = true; }
		});
		try {
			const session = await this.deps.getSession();
			await this.endLookup(guard, session?.id);
			if (!session) { throw new NoSession(); }
			this.stopIfSignedOut(guard, 'before any request');

			const { repoSession, repoPermission } = await this.repoSessionFor(scope, session, guard);
			const slugs = repoSession ? await this.repositorySlugs(scope) : [];
			const isCancelled = () => this.isDisconnected(guard);
			const request = (token: string, label: string) => ({
				token,
				fetchFn: this.deps.createFetch(isCancelled),
				isCancelled,
				log: (line: string) => this.host.log(`Copilot Dreaming${label}: ${line}`),
			});

			const memory = await fetchMemorySwitch(request(session.accessToken, ''));
			const personal = await fetchDreamRuns({ ...request(session.accessToken, ''), includeUser: true });
			let lookups: RepositoryLookup[] | undefined;
			let repoRuns: DreamRunsFetch | undefined;
			if (repoSession) {
				lookups = await lookUpRepositories({ ...request(repoSession.accessToken, ' (repo)'), slugs });
				const ids = lookups.map(l => l.id).filter((id): id is number => id !== undefined);
				if (ids.length > 0) { repoRuns = await fetchDreamRuns({ ...request(repoSession.accessToken, ' (repo)'), includeUser: false, repositoryIds: ids }); }
			}
			// The user may disconnect GitHub while the requests are in flight: drop the result.
			this.stopIfSignedOut(guard, 'and discarded the result');
			return summarizeDreaming({ checkedAt: this.deps.now(), account: session.account.label, scope, memory, personal, repoPermission, lookups, repoRuns });
		} finally {
			watcher.dispose();
		}
	}

	/**
	 * The `repo` sign-in for the repository buttons. Getting it can change the sign-ins by design
	 * (an interactive consent), so the `read:user` session is confirmed current afterwards.
	 */
	private async repoSessionFor(scope: DreamingCheckScope, session: DreamingSession, guard: Guard): Promise<{ repoSession?: DreamingSession; repoPermission: DreamingRepoPermission }> {
		if (scope === 'personal') { return { repoPermission: 'not-needed' }; }
		guard.lookupPending = true;
		guard.changedDuringLookup = false;
		const repoSession = await this.deps.getRepoSession();
		await this.endLookup(guard, session.id, true);
		this.stopIfSignedOut(guard, 'after the repo-permission sign-in');
		if (!repoSession) { return { repoPermission: 'declined' }; }
		if (dreamingAccountKey(repoSession.account.label) !== dreamingAccountKey(session.account.label)) { return { repoPermission: 'different-account' }; }
		return { repoSession, repoPermission: 'granted' };
	}

	/** End a session lookup; a change during it is a sign-out only if the session is no longer current. */
	private async endLookup(guard: Guard, sessionId: string | undefined, alwaysRevalidate = false): Promise<void> {
		try {
			if (sessionId && (guard.changedDuringLookup || alwaysRevalidate) && !(await this.deps.isCurrentSession(sessionId))) {
				guard.sessionsChanged = true;
			}
		} finally {
			guard.lookupPending = false;
		}
	}

	private async repositorySlugs(scope: DreamingCheckScope): Promise<string[]> {
		if (scope === 'workspace') {
			// Already undefined for an untrusted or virtual workspace.
			const slug = this.host.serverMemories.resolveWorkspaceRepoSlug()?.repo;
			return slug ? [slug] : [];
		}
		const repos = await this.deps.discoverRepos(this.host.githubActivity._buildWorkspacePaths());
		return repos.map(r => `${r.owner}/${r.repo}`);
	}

	private isDisconnected(guard: Guard): boolean {
		return this.host.github._githubSignedOutByUser || this.host.github.signOutCount !== guard.signOutsAtStart || guard.sessionsChanged;
	}

	private stopIfSignedOut(guard: Guard, context: string): void {
		if (this.isDisconnected(guard)) { throw new SignedOut(context); }
	}

	private async storedForCurrentAccount(): Promise<DreamingInsights | null> {
		if (this.host.github._githubSignedOutByUser) { return null; }
		let session: DreamingSession | undefined;
		try { session = await this.deps.getSession(); } catch { return null; }
		if (!session) { return null; }
		const stored = this.host.context.globalState.get<Record<string, DreamingInsights>>(DREAMING_STORAGE_KEY) ?? {};
		return stored[dreamingAccountKey(session.account.label)] ?? null;
	}

	private async store(insights: DreamingInsights): Promise<void> {
		const stored = { ...(this.host.context.globalState.get<Record<string, DreamingInsights>>(DREAMING_STORAGE_KEY) ?? {}) };
		const key = dreamingAccountKey(insights.account);
		delete stored[key];
		stored[key] = insights;
		const keys = Object.keys(stored);
		for (const old of keys.slice(0, Math.max(0, keys.length - MAX_STORED_ACCOUNTS))) { delete stored[old]; }
		await this.host.context.globalState.update(DREAMING_STORAGE_KEY, stored);
	}
}

