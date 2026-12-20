/**
 * Whether the GitHub-backed views (Usage Analysis › GitHub: Repository PRs, Cloud Agent, Billing)
 * have a working GitHub connection, and whether the warning bar about it was dismissed.
 *
 * Two distinct problems are reported, because they need different fixes:
 * - `signed-out`: the extension has no GitHub session; signing in fixes it.
 * - `lookups-failing`: a session exists, but GitHub API calls time out, cannot connect, or are
 *   rejected with 401/403. Signing in again rarely helps; it is usually the network, a proxy, or
 *   an expired/SSO-restricted token. Reporting it as a sign-in problem sends the user the wrong way.
 *
 * Pure of any `vscode` import so the host, the webview and the unit tests share it.
 */

/** Why GitHub lookups are failing. Only these count: a 404 or a parse error is not a connection problem. */
export type GitHubLookupFailureKind = 'timeout' | 'network' | 'unauthorized' | 'forbidden';

export type GitHubConnectionStatus = 'ok' | 'signed-out' | 'lookups-failing';

/** What the host posts to webviews (`githubConnectionState`). */
export interface GitHubConnectionState {
	status: GitHubConnectionStatus;
	/** Set when `status` is `lookups-failing`. */
	failureKind?: GitHubLookupFailureKind;
	/** True when the user dismissed the warning bar for exactly this state in this VS Code session. */
	dismissed: boolean;
}

export interface GitHubLookupFailure {
	kind: GitHubLookupFailureKind;
	/** Technical detail for the log (e.g. "HTTP 401", a timeout message). Not shown in the bar. */
	detail: string;
}

/**
 * Classifies a failed GitHub API result. Returns undefined for failures that say nothing about the
 * connection (404 "not found or not accessible", malformed JSON, an empty listing), so one private
 * or renamed repository never raises the warning.
 */
export function classifyGitHubLookupFailure(result: { statusCode?: number; error?: string }): GitHubLookupFailureKind | undefined {
	const { statusCode } = result;
	const error = result.error ?? '';
	if (statusCode === 401 || /\bHTTP 401\b|Bad credentials|Requires authentication/i.test(error)) { return 'unauthorized'; }
	if (statusCode === 403 || /\bHTTP 403\b/.test(error)) { return 'forbidden'; }
	if (/No response|timed out|timeout|ETIMEDOUT/i.test(error)) { return 'timeout'; }
	if (/Connection failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/i.test(error)) { return 'network'; }
	return undefined;
}

/**
 * The outcome of the most recent GitHub lookups. A success clears a failure; a failure that is not
 * a connection problem (see {@link classifyGitHubLookupFailure}) leaves the state unchanged.
 */
export class GitHubLookupHealth {
	private _failure: GitHubLookupFailure | undefined;

	get failure(): GitHubLookupFailure | undefined { return this._failure; }

	/** Returns true when the reported state changed. */
	recordSuccess(): boolean {
		if (!this._failure) { return false; }
		this._failure = undefined;
		return true;
	}

	/** Returns true when the reported state changed. */
	recordFailure(result: { statusCode?: number; error?: string }): boolean {
		const kind = classifyGitHubLookupFailure(result);
		if (!kind) { return false; }
		const changed = this._failure?.kind !== kind;
		this._failure = { kind, detail: result.error ?? (result.statusCode ? `HTTP ${result.statusCode}` : kind) };
		return changed;
	}

	/** Forget the last outcome (sign-out, account switch): it belonged to another session. */
	reset(): boolean {
		return this.recordSuccess();
	}
}

/** The status without the dismissal flag. */
export function deriveGitHubConnectionStatus(authenticated: boolean, failure: GitHubLookupFailure | undefined): Pick<GitHubConnectionState, 'status' | 'failureKind'> {
	if (!authenticated) { return { status: 'signed-out' }; }
	if (failure) { return { status: 'lookups-failing', failureKind: failure.kind }; }
	return { status: 'ok' };
}

/**
 * Identifies a warning state for dismissal: a dismissed bar stays hidden while the key is the same
 * and comes back as soon as the state changes (e.g. from timeouts to 401s, or signed out again).
 */
export function gitHubConnectionStateKey(state: Pick<GitHubConnectionState, 'status' | 'failureKind'>): string {
	return state.status === 'lookups-failing' ? `lookups-failing:${state.failureKind ?? 'unknown'}` : state.status;
}

export function buildGitHubConnectionState(authenticated: boolean, failure: GitHubLookupFailure | undefined, dismissedKey: string | undefined): GitHubConnectionState {
	const base = deriveGitHubConnectionStatus(authenticated, failure);
	return { ...base, dismissed: base.status !== 'ok' && dismissedKey === gitHubConnectionStateKey(base) };
}

/**
 * The repository-PR pass's verdict on the connection: success when any repository listed cleanly,
 * a failure only when every repository failed (one SSO-protected org must not raise the warning).
 */
export function summarizeRepoLookupOutcome(repos: ReadonlyArray<{ error?: string }>): { ok: true } | { ok: false; error: string } | undefined {
	if (repos.length === 0) { return undefined; }
	if (repos.some((r) => !r.error)) { return { ok: true }; }
	const classified = repos.find((r) => classifyGitHubLookupFailure({ error: r.error }));
	return classified ? { ok: false, error: classified.error! } : undefined;
}

/** Narrows an untrusted webview payload. */
export function sanitizeGitHubConnectionState(raw: unknown): GitHubConnectionState | undefined {
	if (!raw || typeof raw !== 'object') { return undefined; }
	const r = raw as Record<string, unknown>;
	const statuses: GitHubConnectionStatus[] = ['ok', 'signed-out', 'lookups-failing'];
	const kinds: GitHubLookupFailureKind[] = ['timeout', 'network', 'unauthorized', 'forbidden'];
	if (!statuses.includes(r.status as GitHubConnectionStatus)) { return undefined; }
	const failureKind = kinds.includes(r.failureKind as GitHubLookupFailureKind) ? r.failureKind as GitHubLookupFailureKind : undefined;
	return { status: r.status as GitHubConnectionStatus, ...(failureKind ? { failureKind } : {}), dismissed: r.dismissed === true };
}
