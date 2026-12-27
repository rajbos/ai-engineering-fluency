import type { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { orgMembershipStatus } from './auth.js';
import { TOKEN_CACHE_TTL_MS, NEGATIVE_CACHE_TTL_MS } from './config.js';
import { bumpSessionEpoch, getUserById, type UserRow } from './db.js';
import { decodeSession, sessionCookieName } from './session.js';
import { singleFlight } from './singleFlight.js';

/**
 * The user a dashboard session cookie belongs to, or undefined when the cookie is missing,
 * forged, expired, names no user, or was revoked. Revocation (SS-01): the cookie's `ver`
 * claim must equal the user's current `session_epoch`, which sign-out and a failed org
 * re-check increment. Cookies issued before this existed carry no `ver` and count as 0.
 */
export function resolveSessionUser(cookieValue: string | undefined): UserRow | undefined {
	const claims = cookieValue ? decodeSession(cookieValue) : null;
	if (!claims) return undefined;
	const user = getUserById(claims.sub);
	if (!user) return undefined;
	return (claims.ver ?? 0) === (user.session_epoch ?? 0) ? user : undefined;
}

/** The signed-in dashboard user for this request (see `resolveSessionUser`). */
export function getSessionUserFromRequest(c: Context): UserRow | undefined {
	return resolveSessionUser(getCookie(c, sessionCookieName()));
}

/** Ends every dashboard session of `userId`, on every browser, by moving its session epoch on. */
export function revokeUserSessions(userId: number): void {
	bumpSessionEpoch(userId);
}

// user id -> when the next org re-check is due (epoch ms). Bounded by the number of users.
const nextOrgCheckAt = new Map<number, number>();

// user id -> the org re-check in progress, shared by that user's concurrent requests.
const orgRechecksInFlight = new Map<number, Promise<void>>();

/** Test-only: forget when each user's membership was last re-checked. */
export function resetOrgRecheckForTests(): void {
	nextOrgCheckAt.clear();
}

/**
 * Asks GitHub whether `user` is still in `org`, then schedules the next check or, when GitHub
 * says they are no longer a member, ends their sessions.
 */
async function recheckOrgMembership(user: UserRow, org: string, serverToken: string): Promise<void> {
	const status = await orgMembershipStatus(serverToken, user.github_login, org, true);
	if (status === 'not-member') {
		revokeUserSessions(user.id);
		nextOrgCheckAt.delete(user.id);
		return;
	}
	nextOrgCheckAt.set(user.id, Date.now() + (status === 'member' ? TOKEN_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS));
}

/**
 * Middleware: when ALLOWED_GITHUB_ORG and GITHUB_ORG_CHECK_TOKEN are set, re-checks a
 * cookie session's org membership at most every TOKEN_CACHE_TTL_MS (as the bearer path
 * does) and revokes the user's sessions when GitHub says they are no longer a member.
 * An inconclusive check (expired PAT, rate limit, network) keeps the session and is
 * retried after NEGATIVE_CACHE_TTL_MS, so a broken check token cannot sign everyone out.
 * Concurrent requests from one user wait for the same check, so none of them is served
 * before its outcome is known and only one request reaches GitHub.
 *
 * Without GITHUB_ORG_CHECK_TOKEN there is no token to check with (the user's OAuth token
 * is not stored), so membership is checked only at sign-in.
 */
export async function recheckSessionOrgMembership(c: Context, next: Next): Promise<void> {
	const org = process.env.ALLOWED_GITHUB_ORG;
	const serverToken = process.env.GITHUB_ORG_CHECK_TOKEN;
	if (org && serverToken) {
		const user = getSessionUserFromRequest(c);
		if (user && (nextOrgCheckAt.get(user.id) ?? 0) <= Date.now()) {
			await singleFlight(orgRechecksInFlight, user.id, () => recheckOrgMembership(user, org, serverToken));
		}
	}
	await next();
}
