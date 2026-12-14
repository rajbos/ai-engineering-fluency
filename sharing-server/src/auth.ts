import { createHash } from 'crypto';
import type { Context, Next } from 'hono';
import { upsertUser, getUserById, type UserRow } from './db.js';
import {
	UPLOAD_TOKEN_PREFIX,
	findActiveUploadToken,
	touchUploadToken,
	markOrgVerified,
	isRecentUtcDatetime,
} from './uploadTokens.js';
import {
	TOKEN_CACHE_TTL_MS,
	NEGATIVE_CACHE_TTL_MS,
	UPLOAD_RATE_MAX,
	UPLOAD_RATE_WINDOW_MS,
	IP_RATE_MAX,
	IP_RATE_WINDOW_MS,
	AUTH_MAP_MAX_ENTRIES,
	AUTH_MAP_SWEEP_INTERVAL_MS,
	GITHUB_CHECK_RATE_MAX,
	GITHUB_CHECK_RATE_WINDOW_MS,
	ORG_RECHECK_INTERVAL_MS,
	ORG_VERIFICATION_MAX_AGE_MS,
} from './config.js';

interface GitHubUserResponse {
	id: number;
	login: string;
	name: string | null;
	avatar_url: string;
}

/** Type guard that validates the shape of the GitHub /user API response at runtime. */
function isValidGitHubUserResponse(data: unknown): data is GitHubUserResponse {
	if (!data || typeof data !== 'object') return false;
	const d = data as Record<string, unknown>;
	return (
		typeof d['id'] === 'number' &&
		Number.isInteger(d['id']) &&
		d['id'] > 0 &&
		typeof d['login'] === 'string' &&
		d['login'].length > 0 &&
		(d['name'] === null || typeof d['name'] === 'string') &&
		typeof d['avatar_url'] === 'string' &&
		d['avatar_url'].length > 0
	);
}

interface CachedAuth {
	user: UserRow;
	expiresAt: number;
}

interface NegativeCacheEntry {
	bannedUntil: number;
}

// Token validation cache: SHA-256(token) → { user, expiresAt }
const tokenCache = new Map<string, CachedAuth>();

// Negative cache: SHA-256(token) → bannedUntil timestamp (short TTL for bad tokens)
const negativeCache = new Map<string, NegativeCacheEntry>();

// Upload rate limiter: github_id → { count, resetAt }
const uploadRateMap = new Map<number, { count: number; resetAt: number }>();

// Pre-auth IP rate limiter: IP → { count, resetAt }
const ipRateMap = new Map<string, { count: number; resetAt: number }>();

// Org-membership re-checks for upload-token owners: users.id → { member, expiresAt }
const orgCheckCache = new Map<number, { member: boolean; expiresAt: number }>();

// Global (not per-IP) budget of GitHub identity checks: the backstop for spoofed IPs.
let githubCheckWindow = { count: 0, resetAt: 0 };

/**
 * Spends one unit of the server-wide GitHub identity-check budget. Returns false when the
 * budget for the current window is used up: the caller must then refuse the request
 * without calling GitHub. Not keyed on any client value, so rotating `x-forwarded-for`
 * or tokens cannot get around it.
 */
export function checkGitHubCheckBudget(): boolean {
	const now = Date.now();
	if (githubCheckWindow.resetAt <= now) {
		githubCheckWindow = { count: 1, resetAt: now + GITHUB_CHECK_RATE_WINDOW_MS };
		return true;
	}
	if (githubCheckWindow.count >= GITHUB_CHECK_RATE_MAX) return false;
	githubCheckWindow.count++;
	return true;
}

/** Whole seconds until the GitHub identity-check budget refills, for a `Retry-After` header. */
export function githubCheckRetryAfterSeconds(now: number = Date.now()): number {
	return Math.max(1, Math.ceil((githubCheckWindow.resetAt - now) / 1000));
}

/** Removes all expired entries from the auth/rate-limit maps to keep memory bounded. */
export function sweepExpiredAuthEntries(now: number = Date.now()): void {
	for (const [key, value] of tokenCache) if (value.expiresAt <= now) tokenCache.delete(key);
	for (const [key, value] of negativeCache) if (value.bannedUntil <= now) negativeCache.delete(key);
	for (const [key, value] of uploadRateMap) if (value.resetAt <= now) uploadRateMap.delete(key);
	for (const [key, value] of ipRateMap) if (value.resetAt <= now) ipRateMap.delete(key);
	for (const [key, value] of orgCheckCache) if (value.expiresAt <= now) orgCheckCache.delete(key);
}

/**
 * Ensures `map` has room for one more entry. Expired entries are swept first;
 * if the map is still at capacity, the oldest entries (Map insertion order)
 * are evicted so an attacker rotating tokens or spoofed IPs cannot grow the
 * maps without bound.
 */
function ensureMapCapacity<K, V>(map: Map<K, V>): void {
	if (map.size < AUTH_MAP_MAX_ENTRIES) return;
	sweepExpiredAuthEntries();
	while (map.size >= AUTH_MAP_MAX_ENTRIES) {
		const oldest = map.keys().next();
		if (oldest.done) break;
		map.delete(oldest.value);
	}
}

// Periodic background sweep so expired entries are reclaimed even without new
// inserts. unref() keeps the timer from holding the process open.
setInterval(sweepExpiredAuthEntries, AUTH_MAP_SWEEP_INTERVAL_MS).unref();

/**
 * Validates a GitHub Bearer token supplied by the client (e.g. the VS Code extension).
 * Resolves the token to a local user row, or returns null if the token is invalid,
 * the GitHub API is unreachable, or the user is not a member of ALLOWED_GITHUB_ORG.
 *
 * Results are cached for 10 minutes (positive) or 1 minute (negative) to reduce
 * outbound GitHub API calls. Also returns null, without caching, when the server-wide
 * GitHub identity-check budget is exhausted (see GITHUB_CHECK_RATE_MAX).
 */
export async function validateGitHubToken(token: string): Promise<UserRow | null> {
	const result = await resolveGitHubToken(token);
	return result === THROTTLED ? null : result;
}

const THROTTLED = Symbol('throttled');

/** validateGitHubToken, but reports an exhausted GitHub-check budget as THROTTLED instead of null. */
async function resolveGitHubToken(token: string): Promise<UserRow | null | typeof THROTTLED> {
	const cacheKey = createHash('sha256').update(token).digest('hex');

	// Check negative cache first
	const negative = negativeCache.get(cacheKey);
	if (negative && negative.bannedUntil > Date.now()) {
		return null;
	}

	// Check positive cache
	const cached = tokenCache.get(cacheKey);
	if (cached && cached.expiresAt > Date.now()) {
		return cached.user;
	}

	// Cache miss: this would call GitHub. Not cached as invalid — the token may be fine.
	if (!checkGitHubCheckBudget()) {
		return THROTTLED;
	}

	let response: Response;
	try {
		response = await fetch('https://api.github.com/user', {
			headers: {
				Authorization: `Bearer ${token}`,
				'User-Agent': 'copilot-sharing-server/1.0',
				Accept: 'application/vnd.github+json',
			},
			signal: AbortSignal.timeout(10_000),
		});
	} catch {
		// Network error — don't cache, let the caller retry
		return null;
	}

	if (!response.ok) {
		ensureMapCapacity(negativeCache);
		negativeCache.set(cacheKey, { bannedUntil: Date.now() + NEGATIVE_CACHE_TTL_MS });
		return null;
	}

	let rawData: unknown;
	try {
		rawData = await response.json();
	} catch {
		// Malformed JSON from GitHub API — don't cache, treat as transient failure
		return null;
	}

	if (!isValidGitHubUserResponse(rawData)) {
		// GitHub API returned an unexpected data shape — could indicate API version change
		console.warn('[auth] GitHub /user response failed schema validation');
		return null;
	}

	const data = rawData;

	// Optional org membership check
	const allowedOrg = process.env.ALLOWED_GITHUB_ORG;
	if (allowedOrg) {
		const isMember = await checkOrgMembership(token, data.login, allowedOrg);
		if (!isMember) {
			ensureMapCapacity(negativeCache);
			negativeCache.set(cacheKey, { bannedUntil: Date.now() + NEGATIVE_CACHE_TTL_MS });
			return null;
		}
	}

	const user = upsertUser(data.id, data.login, data.name, data.avatar_url);
	if (allowedOrg) markOrgVerified(user.id);

	ensureMapCapacity(tokenCache);
	tokenCache.set(cacheKey, { user, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
	return user;
}

/**
 * Checks whether `username` is an active public member of `org`.
 *
 * Uses GITHUB_ORG_CHECK_TOKEN (a server-configured PAT) when set, so that the
 * check works even when the org enforces SAML SSO — the server operator's PAT
 * is pre-authorized for the org, meaning the end user's token never needs
 * read:org scope or SSO authorization.
 *
 * Falls back to the user's own token if no server PAT is configured (works for
 * orgs with public membership and no SAML enforcement).
 */
async function checkOrgMembership(userToken: string, username: string, org: string): Promise<boolean> {
	// Prefer a server-side PAT (already SSO-authorized) so the user's OAuth token
	// doesn't need read:org or SAML SSO authorization.
	const usingServerToken = Boolean(process.env.GITHUB_ORG_CHECK_TOKEN);
	const checkToken = process.env.GITHUB_ORG_CHECK_TOKEN || userToken;
	try {
		const res = await fetch(`https://api.github.com/orgs/${org}/members/${username}`, {
			headers: {
				Authorization: `Bearer ${checkToken}`,
				'User-Agent': 'copilot-sharing-server/1.0',
				Accept: 'application/vnd.github+json',
			},
			signal: AbortSignal.timeout(10_000),
		});
		if (res.status === 204) return true;
		logOrgMembershipFailure(username, org, res.status, usingServerToken);
		return false;
	} catch (err) {
		console.error(`[auth] Org membership check for '${username}' in '${org}' failed with a network/timeout error:`, err);
		return false;
	}
}

/**
 * Logs the reason an org membership check came back negative, distinguishing
 * "the user genuinely isn't a member" (404) from "the check itself is broken"
 * (401/403 — usually an expired/invalid GITHUB_ORG_CHECK_TOKEN, or a user
 * token missing read:org/SSO authorization when no server PAT is configured).
 * Without this, both cases produce the exact same "not a member" outcome,
 * which is impossible to diagnose from the outside.
 */
function logOrgMembershipFailure(username: string, org: string, status: number, usingServerToken: boolean): void {
	if (status === 404) {
		console.info(`[auth] Org membership check: '${username}' is not a member of '${org}' (404).`);
	} else if (status === 401 || status === 403) {
		console.error(
			`[auth] Org membership check for '${username}' in '${org}' returned ${status} — the ` +
			`${usingServerToken ? 'GITHUB_ORG_CHECK_TOKEN' : "user's own"} token appears invalid/expired or lacks permission. ` +
			(usingServerToken
				? 'Rotate GITHUB_ORG_CHECK_TOKEN.'
				: "The user's token may need read:org scope or SSO authorization for this org."),
		);
	} else {
		console.warn(`[auth] Org membership check for '${username}' in '${org}' returned unexpected status ${status}.`);
	}
}

/** Returns true if the IP address is within the pre-auth rate limit window, false if it should be blocked. */
export function checkIpRateLimit(ip: string): boolean {
	const now = Date.now();
	const entry = ipRateMap.get(ip);
	if (!entry || entry.resetAt <= now) {
		ensureMapCapacity(ipRateMap);
		ipRateMap.set(ip, { count: 1, resetAt: now + IP_RATE_WINDOW_MS });
		return true;
	}
	if (entry.count >= IP_RATE_MAX) return false;
	entry.count++;
	return true;
}

/** Returns true if the user is within the upload rate limit window, false if they should be blocked. */
export function checkUploadRateLimit(userId: number): boolean {
	const now = Date.now();
	const entry = uploadRateMap.get(userId);
	if (!entry || entry.resetAt <= now) {
		ensureMapCapacity(uploadRateMap);
		uploadRateMap.set(userId, { count: 1, resetAt: now + UPLOAD_RATE_WINDOW_MS });
		return true;
	}
	if (entry.count >= UPLOAD_RATE_MAX) return false;
	entry.count++;
	return true;
}

/**
 * How a bearer request was authenticated: a server-issued upload token (the default), or a
 * raw GitHub token (legacy, only with ALLOW_GITHUB_TOKEN_UPLOADS=true).
 */
export type BearerAuthKind = 'upload-token' | 'github-token';

export type AuthVariables = { user: UserRow; authKind: BearerAuthKind };

/**
 * Whether bearer auth still accepts raw GitHub tokens (any token GitHub's `/user` accepts,
 * whichever app issued it). Off unless ALLOW_GITHUB_TOKEN_UPLOADS is explicitly true; a
 * migration aid for clients that have not switched to server-issued upload tokens yet.
 * Read per request so tests and operators can flip it without a rebuild.
 */
export function githubTokenUploadsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	return /^(1|true|yes|on)$/i.test((env.ALLOW_GITHUB_TOKEN_UPLOADS ?? '').trim());
}

/**
 * Resolves a server-issued upload token to its owner. Null when the token is unknown,
 * revoked or expired, when the owner row is gone, or when the owner no longer passes the
 * ALLOWED_GITHUB_ORG check; THROTTLED when that check would need GitHub and the
 * server-wide GitHub-check budget is used up.
 */
async function resolveUploadToken(token: string): Promise<UserRow | null | typeof THROTTLED> {
	const found = findActiveUploadToken(token);
	if (!found) return null;
	const user = getUserById(found.userId);
	if (!user) return null;
	const allowedOrg = process.env.ALLOWED_GITHUB_ORG;
	if (allowedOrg) {
		const member = await confirmOrgMembership(user, allowedOrg);
		if (member !== true) return member === THROTTLED ? THROTTLED : null;
	}
	touchUploadToken(found.tokenId);
	return user;
}

/**
 * Whether an upload token's owner is still in ALLOWED_GITHUB_ORG. The server never stores
 * the user's GitHub token, so:
 *  - with GITHUB_ORG_CHECK_TOKEN it asks GitHub again, at most every ORG_RECHECK_INTERVAL_MS
 *    per user (a removed member is refused within that window);
 *  - without it, it trusts the last membership GitHub confirmed (at dashboard sign-in) for
 *    ORG_VERIFICATION_MAX_AGE_MS, after which the user must sign in again.
 */
async function confirmOrgMembership(user: UserRow, org: string): Promise<boolean | typeof THROTTLED> {
	const serverToken = process.env.GITHUB_ORG_CHECK_TOKEN;
	if (!serverToken) {
		return isRecentUtcDatetime(user.org_verified_at, ORG_VERIFICATION_MAX_AGE_MS);
	}
	const cached = orgCheckCache.get(user.id);
	if (cached && cached.expiresAt > Date.now()) return cached.member;
	if (!checkGitHubCheckBudget()) return THROTTLED;
	const member = await checkOrgMembership(serverToken, user.github_login, org);
	if (member) markOrgVerified(user.id);
	ensureMapCapacity(orgCheckCache);
	orgCheckCache.set(user.id, {
		member,
		expiresAt: Date.now() + (member ? ORG_RECHECK_INTERVAL_MS : NEGATIVE_CACHE_TTL_MS),
	});
	return member;
}

/**
 * The client address a rate limit is keyed on. `x-forwarded-for` may carry a comma-separated
 * chain; only the first (client) entry is used. The header is only as trustworthy as the
 * proxy in front of the server, so limits keyed on it are backed by the global
 * GitHub identity-check budget (checkGitHubCheckBudget).
 */
export function clientIp(c: Context): string {
	const forwardedFor = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
	return forwardedFor || c.req.header('x-real-ip') || 'unknown';
}

/**
 * Hono middleware that enforces Bearer token authentication on API routes.
 * Applies IP-level rate limiting before token validation, then resolves the
 * token to a user and stores it (and how it was authenticated, `authKind`) in the
 * Hono context for downstream handlers.
 *
 * Accepts server-issued upload tokens (`aef_…`, created on the dashboard). Raw GitHub
 * tokens are accepted only when ALLOW_GITHUB_TOKEN_UPLOADS=true (legacy clients).
 */
export async function requireBearerAuth(c: Context, next: Next): Promise<Response | void> {
	if (!checkIpRateLimit(clientIp(c))) {
		return c.json({ error: 'Too many requests' }, 429);
	}

	const authHeader = c.req.header('Authorization');
	if (!authHeader?.startsWith('Bearer ')) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	const token = authHeader.slice(7);
	if (!token) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	let user: UserRow | null | typeof THROTTLED;
	let authKind: BearerAuthKind;
	if (token.startsWith(UPLOAD_TOKEN_PREFIX)) {
		user = await resolveUploadToken(token);
		authKind = 'upload-token';
	} else if (githubTokenUploadsAllowed()) {
		user = await resolveGitHubToken(token);
		authKind = 'github-token';
	} else {
		// Not an upload token, and GitHub tokens are switched off: refuse without calling
		// GitHub. The code lets clients tell the user to create an upload token.
		return c.json({
			error: 'Unauthorized',
			code: 'upload_token_required',
			message: 'This server accepts only upload tokens. Create one on the server dashboard and set it in your client.',
		}, 401);
	}
	if (user === THROTTLED) {
		c.header('Retry-After', String(githubCheckRetryAfterSeconds()));
		return c.json({ error: 'Too many requests' }, 429);
	}
	if (!user) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	c.set('user', user);
	c.set('authKind', authKind);
	await next();
}
