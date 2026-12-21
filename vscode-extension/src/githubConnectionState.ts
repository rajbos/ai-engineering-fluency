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

/** Which lookup reported an outcome. Each keeps its own failure, so one recovering never hides the other's. */
export type GitHubLookupSource = 'plan' | 'repos';

const SOURCE_PRIORITY: readonly GitHubLookupSource[] = ['plan', 'repos'];

/**
 * The outcome of the most recent GitHub lookups, per source. A success clears that source's
 * failure only; a failure that is not a connection problem (see {@link classifyGitHubLookupFailure})
 * leaves the state unchanged. The reported failure is the first unresolved one, budget call first.
 */
export class GitHubLookupHealth {
	private readonly failures = new Map<GitHubLookupSource, GitHubLookupFailure>();

	get failure(): GitHubLookupFailure | undefined {
		for (const source of SOURCE_PRIORITY) {
			const failure = this.failures.get(source);
			if (failure) { return failure; }
		}
		return undefined;
	}

	hasFailure(source: GitHubLookupSource): boolean {
		return this.failures.has(source);
	}

	/** Returns true when the reported state changed. */
	recordSuccess(source: GitHubLookupSource): boolean {
		const before = this.failure?.kind;
		this.failures.delete(source);
		return before !== this.failure?.kind;
	}

	/** Returns true when the reported state changed. */
	recordFailure(source: GitHubLookupSource, result: { statusCode?: number; error?: string }): boolean {
		const kind = classifyGitHubLookupFailure(result);
		// Not a connection problem. With an HTTP status (e.g. a 404) GitHub did answer, which proves the
		// connection works again: clear this source's earlier failure. Without one, say nothing.
		if (!kind) { return result.statusCode ? this.recordSuccess(source) : false; }
		const before = this.failure?.kind;
		this.failures.set(source, { kind, detail: result.error ?? (result.statusCode ? `HTTP ${result.statusCode}` : kind) });
		return before !== this.failure?.kind;
	}

	/** Forget every outcome (sign-out, account switch): they belonged to another session. */
	reset(): boolean {
		const had = this.failure !== undefined;
		this.failures.clear();
		return had;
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

/**
 * The dismissal to keep once the state is `currentKey`: it holds only while the state it hid lasts.
 * Once the state moves on (recovered, signed in, a different failure), a later return to the same
 * state must show the bar again, so the dismissal is dropped.
 */
export function retainedDismissalKey(dismissedKey: string | undefined, currentKey: string): string | undefined {
	return dismissedKey === currentKey ? dismissedKey : undefined;
}

export function buildGitHubConnectionState(authenticated: boolean, failure: GitHubLookupFailure | undefined, dismissedKey: string | undefined): GitHubConnectionState {
	const base = deriveGitHubConnectionStatus(authenticated, failure);
	return { ...base, dismissed: base.status !== 'ok' && dismissedKey === gitHubConnectionStateKey(base) };
}

/**
 * The repository-PR pass's verdict on the connection: success when any repository listed cleanly,
 * a failure only when every repository failed (one SSO-protected org must not raise the warning).
 * Takes the HTTP status as well as the message: GitHub's 403 bodies ("Forbidden", a SAML
 * enforcement notice) do not say "403" themselves.
 */
export function summarizeRepoLookupOutcome(
	lookups: ReadonlyArray<{ statusCode?: number; error?: string }>,
): { ok: true } | { ok: false; failure: { statusCode?: number; error?: string } } | undefined {
	if (lookups.length === 0) { return undefined; }
	if (lookups.some((r) => !r.error)) { return { ok: true }; }
	const classified = lookups.find((r) => classifyGitHubLookupFailure(r));
	if (classified) { return { ok: false, failure: { statusCode: classified.statusCode, error: classified.error } }; }
	// Only non-connection failures (e.g. every repository 404): GitHub answered, so the connection is
	// fine. Reported as ok so the warning, the retry schedule and the saved snapshot agree.
	return lookups.some((r) => r.statusCode) ? { ok: true } : undefined;
}

/** Per-scope back-off after a repository-PR pass in which every repository failed with a connection problem. */
export interface RepoLookupRetry { scope: string; attempts: number; nextAt: number }

const REPO_RETRY_BASE_MS = 5 * 60 * 1000;
const REPO_RETRY_MAX_MS = 60 * 60 * 1000;

/** 5, 10, 20, 40 minutes, then hourly. */
export function repoRetryDelayMs(attempts: number): number {
	return Math.min(REPO_RETRY_MAX_MS, REPO_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

/** Records the outcome of a pass for `scope`: a connection failure schedules the next try, anything else clears it. */
export function nextRepoLookupRetry(previous: RepoLookupRetry | undefined, scope: string, connectionFailed: boolean, now: number): RepoLookupRetry | undefined {
	if (!connectionFailed) { return undefined; }
	const attempts = previous?.scope === scope ? previous.attempts + 1 : 1;
	return { scope, attempts, nextAt: now + repoRetryDelayMs(attempts) };
}

/**
 * Whether the repository-PR refresh for `scope` may run now. `none`: no unhealthy pass on record,
 * the usual freshness rules apply. `wait`: the last pass failed and its retry is not due yet, so a
 * stale or missing snapshot does not set off back-to-back failing passes. `due`: retry now, even
 * over a fresh (older, good) snapshot, so recovery is noticed before that snapshot expires.
 */
export function repoRetryDecision(retry: RepoLookupRetry | undefined, scope: string, now: number): 'none' | 'wait' | 'due' {
	if (!retry || retry.scope !== scope) { return 'none'; }
	return now >= retry.nextAt ? 'due' : 'wait';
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
