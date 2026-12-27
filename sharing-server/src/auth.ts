import { createHash } from 'crypto';
import type { Context, Next } from 'hono';
import { getUserById, upsertUser, type UserRow } from './db.js';
import { singleFlight } from './singleFlight.js';
import { classifyBearerToken, isPlausibleGitHubToken } from './tokenFormat.js';
import {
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
	GITHUB_CHECK_BEARER_RATE_MAX,
	GITHUB_CHECK_KNOWN_BEARER_RATE_MAX,
	GITHUB_CHECK_OAUTH_RATE_MAX,
	GITHUB_CHECK_RATE_WINDOW_MS,
	IP_GITHUB_CHECK_RATE_MAX,
	KNOWN_TOKEN_TTL_MS,
	AZURE_CONTAINER_APPS_PROXY_HOPS,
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

// Upload-token org re-checks in progress: users.id → whether the user is a member
const orgChecksInFlight = new Map<number, Promise<boolean>>();

// GitHub token validations in progress: SHA-256(token) → the resolved user
const tokenChecksInFlight = new Map<string, Promise<UserRow | null>>();

// Recently validated tokens: SHA-256(token) → { expiresAt }. Being known never authenticates
// a request; it only lets the token be re-checked with GitHub from a reserved budget, so a
// flood of unknown tokens cannot lock members out.
const knownTokens = new Map<string, { expiresAt: number }>();

/** What clientIp() returns when the request carries no usable client address. */
const UNKNOWN_CLIENT = 'unknown';

/**
 * The GitHub identity-check paths; each has its own budget so none can starve another.
 * `known-bearer` is the reserve for re-checking bearer tokens GitHub accepted recently.
 */
export type GitHubCheckPath = 'bearer' | 'known-bearer' | 'oauth';

const GITHUB_CHECK_PATH_MAX: Record<GitHubCheckPath, number> = {
	bearer: GITHUB_CHECK_BEARER_RATE_MAX,
	'known-bearer': GITHUB_CHECK_KNOWN_BEARER_RATE_MAX,
	oauth: GITHUB_CHECK_OAUTH_RATE_MAX,
};

// Global (not per-IP) budgets of GitHub identity checks, one per path: the backstop for many addresses.
const githubCheckWindows: Record<GitHubCheckPath, { count: number; resetAt: number }> = {
	bearer: { count: 0, resetAt: 0 },
	'known-bearer': { count: 0, resetAt: 0 },
	oauth: { count: 0, resetAt: 0 },
};

// Per-client, per-path GitHub identity checks: `${path}|${clientKey}` → { count, resetAt }.
const ipGithubCheckMap = new Map<string, { count: number; resetAt: number }>();

/**
 * Spends one unit of the GitHub identity-check budget for `path`, charged to both the
 * client's own share (IP_GITHUB_CHECK_RATE_MAX) and the server-wide budget for that path.
 * Returns false when either is used up: the caller must then refuse the request without
 * calling GitHub. A single client cannot exhaust a server-wide budget, and the paths cannot
 * starve each other. `clientKey` should come from `clientIp(c)`;
 * without one (or with 'unknown') only the server-wide budget applies.
 */
export function checkGitHubCheckBudget(path: GitHubCheckPath, client?: string): boolean {
	const now = Date.now();
	// 'unknown' means the deployment gives no client address at all (no proxy header, no
	// socket): sharing one per-client bucket would let one client lock out everyone, so
	// only the server-wide budget applies, as for callers that pass no key.
	const clientKey = client === UNKNOWN_CLIENT ? undefined : client;
	const ipKey = `${path}|${clientKey}`;
	const ipEntry = clientKey === undefined ? undefined : ipGithubCheckMap.get(ipKey);
	const ipLive = ipEntry && ipEntry.resetAt > now ? ipEntry : undefined;
	if (ipLive && ipLive.count >= IP_GITHUB_CHECK_RATE_MAX) return false;

	const window = githubCheckWindows[path];
	if (window.resetAt <= now) {
		window.count = 0;
		window.resetAt = now + GITHUB_CHECK_RATE_WINDOW_MS;
	}
	if (window.count >= GITHUB_CHECK_PATH_MAX[path]) return false;
	window.count++;

	if (clientKey === undefined) return true;
	if (ipLive) {
		ipLive.count++;
	} else {
		ipGithubCheckMap.delete(ipKey); // an expired entry; re-insert at the newest position
		ensureMapCapacity(ipGithubCheckMap);
		ipGithubCheckMap.set(ipKey, { count: 1, resetAt: now + GITHUB_CHECK_RATE_WINDOW_MS });
	}
	return true;
}

/**
 * Whole seconds until `path`'s GitHub identity-check budget refills for `clientKey`, for a
 * `Retry-After` header: the later of the server-wide and the client's own window.
 */
export function githubCheckRetryAfterSeconds(path: GitHubCheckPath, clientKey?: string, now: number = Date.now()): number {
	const ipEntry = ipGithubCheckMap.get(`${path}|${clientKey}`);
	const ipBlockedUntil = ipEntry && ipEntry.count >= IP_GITHUB_CHECK_RATE_MAX ? ipEntry.resetAt : 0;
	const resetAt = Math.max(githubCheckWindows[path].resetAt, ipBlockedUntil);
	return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

/** Removes all expired entries from the auth/rate-limit maps to keep memory bounded. */
export function sweepExpiredAuthEntries(now: number = Date.now()): void {
	for (const [key, value] of tokenCache) if (value.expiresAt <= now) tokenCache.delete(key);
	for (const [key, value] of negativeCache) if (value.bannedUntil <= now) negativeCache.delete(key);
	for (const [key, value] of uploadRateMap) if (value.resetAt <= now) uploadRateMap.delete(key);
	for (const [key, value] of ipRateMap) if (value.resetAt <= now) ipRateMap.delete(key);
	for (const [key, value] of ipGithubCheckMap) if (value.resetAt <= now) ipGithubCheckMap.delete(key);
	for (const [key, value] of knownTokens) if (value.expiresAt <= now) knownTokens.delete(key);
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
 * outbound GitHub API calls. A string that cannot be a GitHub token (see tokenFormat.ts)
 * is rejected without any lookup. Also returns null, without caching, when the GitHub
 * identity-check budget is exhausted (see GITHUB_CHECK_BEARER_RATE_MAX) and the token has no
 * claim on the reserve for known tokens (GITHUB_CHECK_KNOWN_BEARER_RATE_MAX). Pass
 * `clientKey` (from `clientIp(c)`) to also apply the per-client share of those budgets
 * (IP_GITHUB_CHECK_RATE_MAX), as requireBearerAuth does; omitted, only the server-wide
 * budgets apply.
 */
export async function validateGitHubToken(token: string, clientKey?: string): Promise<UserRow | null> {
	const result = await resolveGitHubToken(token, clientKey);
	return result === THROTTLED ? null : result;
}

const THROTTLED = Symbol('throttled');

/** Refuses a token for NEGATIVE_CACHE_TTL_MS without asking GitHub again. */
function refuseToken(cacheKey: string): void {
	tokenCache.delete(cacheKey);
	ensureMapCapacity(negativeCache);
	negativeCache.set(cacheKey, { bannedUntil: Date.now() + NEGATIVE_CACHE_TTL_MS });
}

/** Refuses a token GitHub has definitively rejected, and ends its claim on the reserved budget. */
function forgetToken(cacheKey: string): void {
	knownTokens.delete(cacheKey);
	refuseToken(cacheKey);
}

/**
 * Spends one GitHub check for a bearer token that missed the caches. When the ordinary budget
 * is used up, a token GitHub accepted within KNOWN_TOKEN_TTL_MS may draw on the reserve, which
 * unknown tokens cannot touch. Either way the token is then checked with GitHub: an exhausted
 * budget never turns into an unchecked acceptance (CWE-863).
 */
function spendTokenCheck(cacheKey: string, clientKey: string | undefined): boolean {
	if (checkGitHubCheckBudget('bearer', clientKey)) { return true; }
	const known = knownTokens.get(cacheKey);
	return known !== undefined && known.expiresAt > Date.now() && checkGitHubCheckBudget('known-bearer', clientKey);
}

/** validateGitHubToken, but reports an exhausted GitHub-check budget as THROTTLED instead of null. */
async function resolveGitHubToken(token: string, clientKey: string | undefined): Promise<UserRow | null | typeof THROTTLED> {
	// Cheap shape check first: garbage never touches the caches, the budget or GitHub.
	if (!isPlausibleGitHubToken(token)) return null;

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

	// Cache miss: this calls GitHub. Concurrent requests with the same token share one check,
	// and only the request that starts it spends budget. Without budget the token is throttled
	// (not cached as invalid — it may be fine).
	if (!tokenChecksInFlight.has(cacheKey) && !spendTokenCheck(cacheKey, clientKey)) { return THROTTLED; }
	return singleFlight(tokenChecksInFlight, cacheKey, () => checkTokenWithGitHub(token, cacheKey));
}

/** Asks GitHub who `token` belongs to (and whether they are in ALLOWED_GITHUB_ORG) and caches the answer. */
async function checkTokenWithGitHub(token: string, cacheKey: string): Promise<UserRow | null> {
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
		// 401: revoked, expired or bogus, so it leaves the known set at once. Anything else
		// (rate limit, outage) refuses this request but says nothing about the token.
		if (response.status === 401) { forgetToken(cacheKey); }
		else { refuseToken(cacheKey); }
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
		const membership = await checkOrgMembership(token, data.login, allowedOrg);
		if (membership !== 'member') {
			if (membership === 'not-member') { forgetToken(cacheKey); }
			else { refuseToken(cacheKey); }
			return null;
		}
	}

	const user = upsertUser(data.id, data.login, data.name, data.avatar_url);
	if (allowedOrg) markOrgVerified(user.id);

	ensureMapCapacity(tokenCache);
	tokenCache.set(cacheKey, { user, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
	knownTokens.delete(cacheKey); // re-insert so Map order tracks the latest validation
	ensureMapCapacity(knownTokens);
	knownTokens.set(cacheKey, { expiresAt: Date.now() + KNOWN_TOKEN_TTL_MS });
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
async function checkOrgMembership(userToken: string, username: string, org: string): Promise<OrgMembership> {
	// Prefer a server-side PAT (already SSO-authorized) so the user's OAuth token
	// doesn't need read:org or SAML SSO authorization.
	const usingServerToken = Boolean(process.env.GITHUB_ORG_CHECK_TOKEN);
	const checkToken = process.env.GITHUB_ORG_CHECK_TOKEN || userToken;
	return orgMembershipStatus(checkToken, username, org, usingServerToken);
}

export type OrgMembership = 'member' | 'not-member' | 'unknown';

/**
 * GitHub's answer to "is `username` a member of `org`": `member` (204), `not-member` (404),
 * or `unknown` when the check itself failed (bad token, rate limit, network). Callers that
 * revoke access act only on `not-member`, so an expired check token cannot sign everyone out.
 */
export async function orgMembershipStatus(
	checkToken: string, username: string, org: string, usingServerToken: boolean,
): Promise<OrgMembership> {
	try {
		const res = await fetch(`https://api.github.com/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(username)}`, {
			headers: {
				Authorization: `Bearer ${checkToken}`,
				'User-Agent': 'copilot-sharing-server/1.0',
				Accept: 'application/vnd.github+json',
			},
			signal: AbortSignal.timeout(10_000),
		});
		if (res.status === 204) return 'member';
		logOrgMembershipFailure(username, org, res.status, usingServerToken);
		return res.status === 404 ? 'not-member' : 'unknown';
	} catch (err) {
		console.error(`[auth] Org membership check for '${username}' in '${org}' failed with a network/timeout error:`, err);
		return 'unknown';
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
 * GitHub-check budget is used up.
 */
async function resolveUploadToken(token: string, clientKey: string | undefined): Promise<UserRow | null | typeof THROTTLED> {
	const found = findActiveUploadToken(token);
	if (!found) return null;
	const user = getUserById(found.userId);
	if (!user) return null;
	const allowedOrg = process.env.ALLOWED_GITHUB_ORG;
	if (allowedOrg) {
		const member = await confirmOrgMembership(user, allowedOrg, clientKey);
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
 * Concurrent requests from one user share one check; only the one that starts it spends budget.
 */
async function confirmOrgMembership(user: UserRow, org: string, clientKey: string | undefined): Promise<boolean | typeof THROTTLED> {
	const serverToken = process.env.GITHUB_ORG_CHECK_TOKEN;
	if (!serverToken) {
		return isRecentUtcDatetime(user.org_verified_at, ORG_VERIFICATION_MAX_AGE_MS);
	}
	const cached = orgCheckCache.get(user.id);
	if (cached && cached.expiresAt > Date.now()) return cached.member;
	if (!orgChecksInFlight.has(user.id) && !checkGitHubCheckBudget('bearer', clientKey)) { return THROTTLED; }
	return singleFlight(orgChecksInFlight, user.id, () => checkOwnerMembership(user, serverToken, org));
}

/** Asks GitHub whether an upload token's owner is in `org` and caches the answer. */
async function checkOwnerMembership(user: UserRow, serverToken: string, org: string): Promise<boolean> {
	const member = (await checkOrgMembership(serverToken, user.github_login, org)) === 'member';
	if (member) markOrgVerified(user.id);
	ensureMapCapacity(orgCheckCache);
	orgCheckCache.set(user.id, {
		member,
		expiresAt: Date.now() + (member ? ORG_RECHECK_INTERVAL_MS : NEGATIVE_CACHE_TTL_MS),
	});
	return member;
}

/** TRUSTED_PROXY_HOPS as a whole number from 0 to 10, or undefined when unset or invalid. */
function configuredProxyHops(): number | undefined {
	const raw = process.env.TRUSTED_PROXY_HOPS?.trim();
	if (!raw) return undefined;
	const hops = Number(raw);
	return Number.isInteger(hops) && hops >= 0 && hops <= 10 ? hops : undefined;
}

/**
 * Number of trusted reverse-proxy hops (env TRUSTED_PROXY_HOPS). Unset or invalid means 0,
 * trusting no proxy, except on Azure Container Apps (AZURE_CONTAINER_APPS_PROXY_HOPS).
 * Read per call so tests and embedders can change it.
 */
export function trustedProxyHops(): number {
	return configuredProxyHops() ?? (process.env.CONTAINER_APP_NAME ? AZURE_CONTAINER_APPS_PROXY_HOPS : 0);
}

let ignoredForwardedForWarned = false;

/** Test-only: forget that the ignored-`x-forwarded-for` warning was emitted. */
export function resetForwardedForWarningForTests(): void {
	ignoredForwardedForWarned = false;
}

/** One-time hint for an operator behind a proxy who has not set TRUSTED_PROXY_HOPS. */
function warnIgnoredForwardedFor(c: Context): void {
	if (ignoredForwardedForWarned || configuredProxyHops() !== undefined || !c.req.header('x-forwarded-for')) { return; }
	ignoredForwardedForWarned = true;
	console.warn(
		'[auth] Ignoring x-forwarded-for because TRUSTED_PROXY_HOPS is not set to a valid number. ' +
		'Behind a reverse proxy, set it to the number of proxies (usually 1), or all clients share ' +
		'the proxy address in the per-IP limits. With no proxy, set it to 0 to silence this.',
	);
}

/** The TCP peer address, when the request came through @hono/node-server. */
function socketAddress(c: Context): string | undefined {
	const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; server?: { incoming?: { socket?: { remoteAddress?: string } } } } | undefined;
	return (env?.server ?? env)?.incoming?.socket?.remoteAddress;
}

/**
 * The client address rate limits are keyed on. Every trusted proxy appends the address it
 * received the request from to `x-forwarded-for`, so the client is the entry
 * `trustedProxyHops()` places from the right; anything further left was written by the
 * client and is ignored (a spoofed prefix can neither dodge a limit nor spend a chosen
 * victim's quota). If the chain is shorter than the configured hops, its left-most entry
 * is used. With 0 hops, or without the header, the TCP peer address is used.
 * `x-real-ip` is never trusted: a client can set it and ACA's ingress does not overwrite it.
 */
export function clientIp(c: Context): string {
	const hops = trustedProxyHops();
	if (hops > 0) {
		const chain = (c.req.header('x-forwarded-for') ?? '')
			.split(',')
			.map((entry) => entry.trim())
			.filter(Boolean);
		if (chain.length > 0) return chain[Math.max(0, chain.length - hops)];
	} else {
		warnIgnoredForwardedFor(c);
	}
	return socketAddress(c) || UNKNOWN_CLIENT;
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
	// Shape check before any lookup or budget: a string that cannot be a GitHub token is
	// refused outright. Server-issued token types belong here too, dispatched before the
	// GitHub path so they never spend GitHub budget (see tokenFormat.ts).
	const kind = token ? classifyBearerToken(token) : 'invalid';
	if (kind === 'invalid') {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	const ip = clientIp(c);
	let user: UserRow | null | typeof THROTTLED;
	let authKind: BearerAuthKind;
	if (kind === 'upload') {
		user = await resolveUploadToken(token, ip);
		authKind = 'upload-token';
	} else if (githubTokenUploadsAllowed()) {
		user = await resolveGitHubToken(token, ip);
		authKind = 'github-token';
	} else {
		// A GitHub-shaped token while GitHub tokens are switched off: refuse without calling
		// GitHub. The code lets clients tell the user to create an upload token.
		return c.json({
			error: 'Unauthorized',
			code: 'upload_token_required',
			message: 'This server accepts only upload tokens. Create one on the server dashboard and set it in your client.',
		}, 401);
	}
	if (user === THROTTLED) {
		c.header('Retry-After', String(githubCheckRetryAfterSeconds('bearer', ip)));
		return c.json({ error: 'Too many requests' }, 429);
	}
	if (!user) {
		return c.json({ error: 'Unauthorized' }, 401);
	}

	c.set('user', user);
	c.set('authKind', authKind);
	await next();
}
