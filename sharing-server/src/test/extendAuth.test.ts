/**
 * SS-14: routes a downstream server mounts through `createApp({ extend })` must
 * authenticate themselves.
 *
 * `createApp` wraps nothing in `extend`: the routes are registered before every
 * built-in route and receive no implicit authentication, so a route that skips it
 * is public, and an override of a protected built-in path drops that path's
 * protection. These tests pin that behaviour (so the README's warning stays true)
 * and show the supported patterns working through real HTTP requests:
 *  - bearer routes via the exported `requireBearerAuth`
 *  - cookie pages via the exported `resolveSessionUser` (rejects revoked cookies)
 *  - admin routes via a server-side `is_admin` check, not a hidden link
 * In each pattern the identity comes from the credential, never a query parameter.
 *
 * Isolation: a temp SQLite directory, GitHub's API replaced by a stub, and no IDE.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono, type Context, type Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { createApp } from '../app.js';
import { requireBearerAuth, type AuthVariables } from '../auth.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { closeDb, upsertUser, type UserRow } from '../db.js';
import { resolveSessionUser, revokeUserSessions } from '../sessionUser.js';

const VALID_TOKEN = 'gho_fixture00000000000000000000000000000-ss14-valid-token';
const ADMIN_LOGIN = 'ss14-admin';
const realFetch = globalThis.fetch;
const originalEnv = {
	LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
	ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG,
	ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS,
};
let dataDir: string;
let fetchCalls = 0;

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'ss14-extend-auth-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	process.env.ADMIN_GITHUB_LOGINS = ADMIN_LOGIN;
	// Stand-in for GET https://api.github.com/user: only VALID_TOKEN resolves to a user.
	globalThis.fetch = (async (_input: unknown, init?: { headers?: Record<string, string> }) => {
		fetchCalls++;
		const ok = init?.headers?.Authorization === `Bearer ${VALID_TOKEN}`;
		return {
			ok,
			status: ok ? 200 : 401,
			json: async () => (ok
				? { id: 914_001, login: 'ss14-member', name: 'SS14 Member', avatar_url: 'https://example.com/a.png' }
				: { message: 'Bad credentials' }),
		} as unknown as Response;
	}) as typeof fetch;
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	rmSync(dataDir, { recursive: true, force: true });
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

beforeEach(() => { fetchCalls = 0; });

/** The cookie-session guard a downstream page builds from the exported helpers. */
type SessionVariables = { sessionUser: UserRow };
async function requireSessionUser(c: Context<{ Variables: SessionVariables }>, next: Next) {
	const user = resolveSessionUser(getCookie(c, COOKIE_NAME));
	if (!user) return c.json({ error: 'Unauthorized' }, 401);
	c.set('sessionUser', user);
	await next();
}

function sessionCookie(user: UserRow): string {
	return `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}`;
}

describe('createApp extend routes are not authenticated for you', () => {
	test('a route registered through extend without auth is public', async () => {
		const app = createApp({
			extend: (a) => { a.get('/api/vendor/open', (c) => c.json({ reached: true })); },
		});
		const res = await app.request('/api/vendor/open');
		assert.equal(res.status, 200, 'createApp must not be assumed to guard extend routes');
		assert.deepEqual(await res.json(), { reached: true });
	});

	test('overriding a protected built-in path drops its auth unless the override re-applies it', async () => {
		// Built-in: /api/team-insights rejects an unauthenticated request.
		assert.equal((await createApp().request('/api/team-insights')).status, 401);

		// Override without auth: the same path is now public. This is the hazard.
		const unguarded = createApp({
			extend: (a) => { a.get('/api/team-insights', (c) => c.json({ overridden: true })); },
		});
		assert.equal((await unguarded.request('/api/team-insights')).status, 200);

		// Override that re-applies requireBearerAuth keeps the boundary.
		const guarded = createApp({
			extend: (a) => {
				a.get('/api/team-insights', requireBearerAuth, (c) => c.json({ overridden: true }));
			},
		});
		assert.equal((await guarded.request('/api/team-insights')).status, 401);
	});
});

describe('bearer-authenticated extend routes (requireBearerAuth)', () => {
	function vendorApp() {
		const routes = new Hono<{ Variables: AuthVariables }>();
		// The owner comes from the authenticated token, never from the request.
		routes.get('/mine', requireBearerAuth, (c) => c.json({ userId: c.get('user').id }));
		return createApp({ extend: (a) => { a.route('/api/vendor', routes); } });
	}

	const rejected: Array<[string, Record<string, string>]> = [
		['no Authorization header', {}],
		['a non-Bearer gho_fixture00000000000000000000000000000-scheme', { Authorization: `Basic ${VALID_TOKEN}` }],
		['an empty bearer token', { Authorization: 'Bearer ' }],
		['a token GitHub rejects', { Authorization: 'Bearer gho_fixture00000000000000000000000000000-ss14-forged-token' }],
	];
	for (const [label, headers] of rejected) {
		test(`rejects ${label} with 401`, async () => {
			const res = await vendorApp().request('/api/vendor/mine', { headers });
			assert.equal(res.status, 401);
			assert.deepEqual(await res.json(), { error: 'Unauthorized' });
		});
	}

	test('resolves the caller from the token and ignores identity in the query', async () => {
		const res = await vendorApp().request('/api/vendor/mine?userId=999&user_id=999', {
			headers: { Authorization: `Bearer ${VALID_TOKEN}` },
		});
		assert.equal(res.status, 200);
		const body = await res.json() as { userId: number };
		const member = upsertUser(914_001, 'ss14-member', null, null);
		assert.equal(body.userId, member.id);
		assert.equal(fetchCalls, 1, 'GitHub stub must be the only identity source');
	});
});

describe('cookie-authenticated extend pages (resolveSessionUser)', () => {
	function pageApp() {
		const page = new Hono<{ Variables: SessionVariables }>();
		page.get('/vendor/me', requireSessionUser, (c) => c.json({ userId: c.get('sessionUser').id }));
		page.get('/vendor/admin', requireSessionUser, (c) => {
			// Server-side authorization: a hidden link is not access control.
			if (c.get('sessionUser').is_admin !== 1) return c.json({ error: 'Forbidden' }, 403);
			return c.json({ admin: true });
		});
		return createApp({ extend: (a) => { a.route('/', page); } });
	}

	test('rejects a request without a session cookie', async () => {
		assert.equal((await pageApp().request('/vendor/me')).status, 401);
	});

	test('rejects a forged or tampered session cookie', async () => {
		const member = upsertUser(914_002, 'ss14-cookie-member', null, null);
		const victim = upsertUser(914_007, 'ss14-cookie-victim', null, null);
		const [payload, sig] = encodeSession(makeClaims(member.id)).split('.');
		// Re-point a genuine signature at another real user: the HMAC must not match.
		const forged = Buffer.from(JSON.stringify({ ...makeClaims(member.id), sub: victim.id })).toString('base64url');
		for (const value of [`${forged}.${sig}`, `${payload}.AAAA`, 'not-a-session']) {
			const res = await pageApp().request('/vendor/me', { headers: { Cookie: `${COOKIE_NAME}=${value}` } });
			assert.equal(res.status, 401, `cookie ${value.slice(0, 12)}… must be rejected`);
		}
	});

	test('rejects a cookie once the user\'s sessions are revoked', async () => {
		const member = upsertUser(914_008, 'ss14-cookie-revoked', null, null);
		const cookie = sessionCookie(member);
		assert.equal((await pageApp().request('/vendor/me', { headers: { Cookie: cookie } })).status, 200);
		revokeUserSessions(member.id);
		assert.equal((await pageApp().request('/vendor/me', { headers: { Cookie: cookie } })).status, 401);
	});

	test('serves the cookie owner and ignores identity in the query', async () => {
		const member = upsertUser(914_003, 'ss14-cookie-owner', null, null);
		const other = upsertUser(914_004, 'ss14-cookie-other', null, null);
		const res = await pageApp().request(`/vendor/me?userId=${other.id}`, {
			headers: { Cookie: sessionCookie(member) },
		});
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { userId: member.id });
	});

	test('denies a non-admin an admin extend route and allows an admin', async () => {
		const member = upsertUser(914_005, 'ss14-plain-member', null, null);
		const admin = upsertUser(914_006, ADMIN_LOGIN, null, null);
		assert.equal(admin.is_admin, 1, 'fixture admin must be granted via ADMIN_GITHUB_LOGINS');

		const denied = await pageApp().request('/vendor/admin?admin=1', { headers: { Cookie: sessionCookie(member) } });
		assert.equal(denied.status, 403);
		const allowed = await pageApp().request('/vendor/admin', { headers: { Cookie: sessionCookie(admin) } });
		assert.equal(allowed.status, 200);
	});
});
