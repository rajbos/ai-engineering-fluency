/**
 * Cheap, offline shape checks for bearer tokens, run before a token may spend any of the
 * server's GitHub identity-check budget (SS-12). A string that cannot be a GitHub token is
 * rejected with 401 without a cache lookup, a budget unit or an outbound call, so a flood of
 * random garbage costs the server nothing and cannot starve real members.
 *
 * The rules follow GitHub's documented token formats
 * (https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github#githubs-token-formats)
 * and are deliberately loose where GitHub has changed or may change them:
 *
 * - `ghp_` (classic PAT), `gho_` (OAuth), `ghu_` (GitHub App user-to-server), `ghs_` (GitHub App
 *   installation, including Actions' GITHUB_TOKEN) and `ghr_` (GitHub App refresh): at least 36
 *   characters after the prefix, from `[A-Za-z0-9._-]`. Since 2026 `ghs_` tokens can be
 *   stateless JWTs of ~520 characters containing `.` and `-` (GitHub's suggested pattern is
 *   `ghs_[A-Za-z0-9\.\-_]{36,}`), so the same allowance is applied to the sibling prefixes
 *   rather than pinning them to today's 40-character form.
 * - `github_pat_` (fine-grained PAT): at least 36 characters after the prefix, from `[A-Za-z0-9_]`.
 * - No upper length is documented, so MAX_BEARER_TOKEN_LENGTH is only a sanity bound on how
 *   much the server hashes per request.
 * - The 32-bit checksum GitHub embeds in its newer tokens is not checked: it is only loosely
 *   described (2021 engineering blog), not specified in the docs, and does not apply to the
 *   new `ghs_` JWT form, so verifying it would risk rejecting real tokens.
 * - Pre-2021 40-hex tokens without a prefix are not accepted: GitHub stopped issuing them in 2021.
 *
 * Extending: a server-issued token type (its own distinctive prefix) should be recognized in
 * `classifyBearerToken` and dispatched by `requireBearerAuth` before the GitHub path, so it
 * never spends GitHub budget.
 */

/** Sanity bound (characters) on any bearer token; real GitHub tokens are far shorter. */
export const MAX_BEARER_TOKEN_LENGTH = 4096;

import { isUploadTokenFormat } from './uploadTokens.js';

const GITHUB_PREFIXED_TOKEN = /^gh[pousr]_[A-Za-z0-9._-]{36,}$/;
const GITHUB_FINE_GRAINED_PAT = /^github_pat_[A-Za-z0-9_]{36,}$/;

/** True when `token` has the shape of a GitHub token and may be checked with GitHub. */
export function isPlausibleGitHubToken(token: string): boolean {
	if (token.length > MAX_BEARER_TOKEN_LENGTH) return false;
	return GITHUB_PREFIXED_TOKEN.test(token) || GITHUB_FINE_GRAINED_PAT.test(token);
}

/**
 * What kind of bearer token a request carries: `upload` is a server-issued upload token
 * (`aef_`, resolved locally, never sent to GitHub), `github` a GitHub-shaped token, and
 * `invalid` is refused without any lookup.
 */
export type BearerTokenKind = 'upload' | 'github' | 'invalid';

/** Classifies a bearer token by shape only (no I/O, no budget). */
export function classifyBearerToken(token: string): BearerTokenKind {
	if (isUploadTokenFormat(token)) return 'upload';
	return isPlausibleGitHubToken(token) ? 'github' : 'invalid';
}
