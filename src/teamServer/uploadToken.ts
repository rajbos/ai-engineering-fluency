/**
 * Server-issued team-server upload tokens, editor-neutral (no `vscode` import).
 *
 * A team server issues upload tokens (`aef_…`) on its dashboard; clients send one as
 * `Authorization: Bearer`. The user's GitHub sign-in token is only a legacy fallback that a
 * server accepts when its operator set ALLOW_GITHUB_TOKEN_UPLOADS=true. Hosts store the
 * upload token in their OS-backed secret store (VS Code SecretStorage, Electron safeStorage),
 * never in settings or logs.
 */

/** Every server-issued upload token starts with this. */
export const TEAM_SERVER_UPLOAD_TOKEN_PREFIX = 'aef_';

const UPLOAD_TOKEN_PATTERN = /^aef_[A-Za-z0-9_-]{43}$/;

/** Whether `value` has the exact shape of a server-issued upload token. */
export function isTeamServerUploadToken(value: unknown): value is string {
	return typeof value === 'string' && UPLOAD_TOKEN_PATTERN.test(value);
}

/**
 * The bearer credential to send: the upload token when one is set, otherwise the GitHub
 * token (accepted only by servers that still allow it). Undefined when neither is available.
 */
export function chooseTeamServerBearerToken(uploadToken: string | undefined, githubToken: string | undefined): string | undefined {
	return isTeamServerUploadToken(uploadToken) ? uploadToken : (githubToken || undefined);
}

/** What the server answers with (401) when it no longer accepts GitHub tokens. */
export const UPLOAD_TOKEN_REQUIRED_CODE = 'upload_token_required';

/** Whether an error response says the server wants an upload token instead of a GitHub token. */
export function isUploadTokenRequiredResponse(status: number, bodyText: string): boolean {
	if (status !== 401) { return false; }
	try {
		const body = JSON.parse(bodyText) as { code?: unknown };
		return body?.code === UPLOAD_TOKEN_REQUIRED_CODE;
	} catch {
		return false;
	}
}

/**
 * The message to log for a failed team-server request. A 401 asking for an upload token gets
 * actionable guidance; everything else keeps the status and the server's text.
 */
export function describeTeamServerFailure(status: number, bodyText: string): string {
	if (isUploadTokenRequiredResponse(status, bodyText)) {
		return `HTTP ${status}: the team server requires an upload token. Create one on the server's dashboard `
			+ '(Upload tokens) and set it in this client (VS Code: "AI Engineering Fluency: Set Team Server Upload Token").';
	}
	return `HTTP ${status}: ${bodyText}`;
}
