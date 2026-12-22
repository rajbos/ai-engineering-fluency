import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { SESSION_MAX_AGE_SECONDS } from './config.js';

/** Insecure fallback, used only when NODE_ENV is explicitly `development` or `test`. Public in the source, so it must never sign a real cookie. */
export const DEV_SESSION_SECRET = 'dev-secret-change-me-in-production';
export const MIN_SESSION_SECRET_LENGTH = 32;
/**
 * Placeholder values that appeared in documentation or example configs. They are public,
 * so a copy-pasted one must be refused in production even when it passes the length check.
 * Matched case-insensitively.
 */
export const KNOWN_PLACEHOLDER_SESSION_SECRETS: readonly string[] = [
	'a_long_random_string_min_32_chars',
	'any_long_random_string_at_least_32_chars',
	'change_me_to_a_random_secret',
	'change_me_to_a_random_secret_at_least_32_chars',
	'dev-secret-change-me-in-production',
];
/** Base cookie names. The names on the wire come from sessionCookieName() and oauthStateCookieName(). */
export const COOKIE_NAME = 'sharing-session';
export const OAUTH_STATE_COOKIE = 'oauth-state';

/** Minimal claims stored in the session cookie. User details are re-read from DB on every request. */
export interface SessionClaims {
	sub: number;  // users.id (internal DB id, not github_id)
	iat: number;  // issued-at (epoch seconds)
	exp: number;  // expires-at (epoch seconds)
	/** users.session_epoch when issued; the cookie is revoked once the epoch moves on. Absent means 0. */
	ver?: number;
}

/** NODE_ENV values for which the insecure dev fallback is tolerated. Anything else, including unset, needs a real secret. */
const DEV_FALLBACK_ENVIRONMENTS: readonly string[] = ['development', 'test'];

/**
 * Throw unless `env` either explicitly opts into development/test or has a usable SESSION_SECRET.
 *
 * Admin status is looked up by the cookie's `sub`, so a guessable signing secret means
 * a forgeable admin session. This fails closed: a deployment that forgets NODE_ENV is treated
 * as production, and only `NODE_ENV=development|test` may use the dev fallback. Called from
 * `createApp` and `startServer` (before listening) and again whenever a cookie is signed or
 * verified, so embedders that bypass either entry point are still covered. Evaluated lazily,
 * never at import. A secret that is set must be strong in every environment.
 */
export function assertSessionSecretConfigured(env: NodeJS.ProcessEnv = process.env): void {
	const secret = env.SESSION_SECRET;
	if (!secret && DEV_FALLBACK_ENVIRONMENTS.includes(env.NODE_ENV ?? '')) return;
	const normalized = secret?.trim().toLowerCase();
	const problem = !secret ? 'is not set (and NODE_ENV is not "development" or "test")'
		: secret !== secret.trim() ? 'has leading or trailing whitespace'
		: normalized === DEV_SESSION_SECRET || KNOWN_PLACEHOLDER_SESSION_SECRETS.includes(normalized!) ? 'is a documented example placeholder'
		: secret.length < MIN_SESSION_SECRET_LENGTH ? `is shorter than ${MIN_SESSION_SECRET_LENGTH} characters`
		: undefined;
	if (problem) {
		throw new Error(
			`SESSION_SECRET ${problem}. Refusing to start: session cookies would be forgeable. ` +
			`Set SESSION_SECRET to a random value of at least ${MIN_SESSION_SECRET_LENGTH} characters, e.g. ` +
			`openssl rand -base64 48 (or set NODE_ENV=development for local work only).`,
		);
	}
}

/**
 * Whether cookies set by the dashboard (session and OAuth state) get the `Secure` flag.
 *
 * Fails closed like `assertSessionSecretConfigured`: only an explicit
 * `NODE_ENV=development|test` turns it off, so a deployment that forgets NODE_ENV (or sets
 * something like `staging`) still keeps the session cookie off plain HTTP. Browsers treat
 * `http://localhost` as a secure context, so local sign-in works either way.
 */
export function shouldUseSecureCookies(env: NodeJS.ProcessEnv = process.env): boolean {
	return !DEV_FALLBACK_ENVIRONMENTS.includes(env.NODE_ENV ?? '');
}

/** `http://` on a loopback host: local use of a production build, where `__Host-` cannot be relied on. */
function isLoopbackHttpUrl(url: string | undefined): boolean {
	try {
		const { protocol, hostname } = new URL(url ?? '');
		return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
	} catch {
		return false;
	}
}

/**
 * Adds the `__Host-` prefix to a cookie name: a browser accepts such a cookie only from this
 * exact host over HTTPS (Secure, Path=/, no Domain), so a sibling subdomain cannot plant one
 * (login CSRF). Left off where cookies are not Secure, and for a `BASE_URL` of plain HTTP on
 * loopback, because not every browser accepts the prefix there. An unset BASE_URL keeps it.
 */
function hostCookieName(name: string, env: NodeJS.ProcessEnv): string {
	return shouldUseSecureCookies(env) && !isLoopbackHttpUrl(env.BASE_URL) ? `__Host-${name}` : name;
}

/** Name of the dashboard session cookie on this deployment (`COOKIE_NAME`, prefixed when possible). */
export function sessionCookieName(env: NodeJS.ProcessEnv = process.env): string {
	return hostCookieName(COOKIE_NAME, env);
}

/** Name of the OAuth state cookie on this deployment (`OAUTH_STATE_COOKIE`, prefixed when possible). */
export function oauthStateCookieName(env: NodeJS.ProcessEnv = process.env): string {
	return hostCookieName(OAUTH_STATE_COOKIE, env);
}

let devSecretWarned = false;

/** Test-only: forget that the one-time dev-fallback warning was emitted. */
export function resetDevSecretWarningForTests(): void {
	devSecretWarned = false;
}

/** Resolve the signing secret; falls back to the dev default (one-time warning) only when NODE_ENV is explicitly `development` or `test`. */
function getSessionSecret(): string {
	assertSessionSecretConfigured();
	const secret = process.env.SESSION_SECRET;
	if (secret) return secret;
	if (!devSecretWarned) {
		devSecretWarned = true;
		console.warn('[session] SESSION_SECRET is not set; using the insecure development default. Set SESSION_SECRET before deploying.');
	}
	return DEV_SESSION_SECRET;
}

function sign(payload: string): string {
	return createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
}

export function encodeSession(claims: SessionClaims): string {
	const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
	const signature = sign(payload);
	return `${payload}.${signature}`;
}

export function decodeSession(cookie: string): SessionClaims | null {
	const dotIndex = cookie.lastIndexOf('.');
	if (dotIndex < 0) return null;
	const payload = cookie.slice(0, dotIndex);
	const signature = cookie.slice(dotIndex + 1);

	// Compare the signature text, not its decoded bytes: Node's base64url decoder skips
	// characters outside the alphabet, so a byte comparison would accept many spellings
	// of one signature. Only the exact string the server issued is valid.
	if (!constantTimeEqual(signature, sign(payload))) return null;

	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as unknown;
		return isLiveSessionClaims(claims) ? claims : null;
	} catch {
		return null;
	}
}

/** Shape and expiry check for verified claims: `sub` must be a real row id and `exp` in the future. */
function isLiveSessionClaims(claims: unknown): claims is SessionClaims {
	if (!claims || typeof claims !== 'object') return false;
	const c = claims as Record<string, unknown>;
	return Number.isSafeInteger(c.sub) && (c.sub as number) > 0
		&& typeof c.exp === 'number' && Number.isFinite(c.exp) && c.exp >= Date.now() / 1000
		&& (c.ver === undefined || (Number.isSafeInteger(c.ver) && (c.ver as number) >= 0));
}

/** Constant-time string comparison; unequal lengths are unequal without comparing contents. */
function constantTimeEqual(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, 'utf8');
	const bBuf = Buffer.from(b, 'utf8');
	return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

/**
 * A fresh OAuth `state` value: 256 bits from the OS CSPRNG. It binds the GitHub callback to
 * the browser that started sign-in, so it must not be predictable (`Math.random` is not a
 * CSPRNG and its outputs can be reconstructed from earlier ones).
 */
export function createOAuthState(): string {
	return randomBytes(32).toString('base64url');
}

/** Whether the callback's `state` query value matches the one stored in the state cookie. */
export function oauthStateMatches(fromQuery: string | undefined, fromCookie: string | undefined): boolean {
	return Boolean(fromQuery) && Boolean(fromCookie) && constantTimeEqual(fromQuery!, fromCookie!);
}

export function makeClaims(userId: number, sessionEpoch = 0): SessionClaims {
	const now = Math.floor(Date.now() / 1000);
	return { sub: userId, iat: now, exp: now + SESSION_MAX_AGE_SECONDS, ver: sessionEpoch };
}

export const SESSION_MAX_AGE = SESSION_MAX_AGE_SECONDS;

/**
 * CSRF token for the dashboard's cookie-authenticated forms (upload-token create/revoke).
 * Derived from the session cookie with the server secret, so it needs no server-side state,
 * changes with every new sign-in, and cannot be computed by a page that only makes the
 * browser send the cookie.
 */
export function csrfTokenForSession(sessionCookie: string): string {
	return createHmac('sha256', getSessionSecret()).update(`csrf:${sessionCookie}`).digest('base64url');
}

/** Whether `provided` is the CSRF token for `sessionCookie` (constant-time). */
export function csrfTokenMatches(sessionCookie: string, provided: string | undefined): boolean {
	return typeof provided === 'string' && provided.length > 0 && constantTimeEqual(provided, csrfTokenForSession(sessionCookie));
}
