/**
 * SS-01 (docs/SECURITY-TESTING.md): spoofing review of the dashboard session cookie, the
 * GitHub OAuth callback and the API bearer path. Every request goes through the real routes
 * with GitHub stubbed (fetch is replaced) and an isolated temporary SQLite database.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { closeDb, upsertUser, type UserRow } from '../db.js';
import {
	COOKIE_NAME, OAUTH_STATE_COOKIE, createOAuthState, decodeSession, encodeSession,
	makeClaims, oauthStateMatches, type SessionClaims,
} from '../session.js';

const KEYS = [
	'SESSION_SECRET', 'LOCAL_DATA_DIR', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET',
	'ALLOWED_GITHUB_ORG', 'ADMIN_GITHUB_LOGINS', 'BASE_URL',
] as const;
const SECRET = 'ss01-spoofing-test-secret-0123456789abcdef';
const BASE_URL = 'https://sharing.example.test';
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let dataDir: string;
let app: Hono;
let admin: UserRow;
let member: UserRow;
let githubCalls: string[] = [];

/** The Set-Cookie header for `name`, or undefined. */
function setCookieFor(res: Response, name: string): string | undefined {
	return res.headers.getSetCookie().find(h => h.startsWith(`${name}=`));
}

function b64(value: unknown): string {
	return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

/** `payload.signature` signed with `secret`, the way session.ts signs, for claims the server would never issue. */
function signWith(payload: string, secret = SECRET): string {
	return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

function withSession(cookie: string): RequestInit {
	return { headers: { Cookie: `${COOKIE_NAME}=${cookie}` } };
}

before(async () => {
	for (const k of KEYS) saved[k] = process.env[k];
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-ss01-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.SESSION_SECRET = SECRET;
	// Read when the dashboard module loads, so set before importing the app.
	process.env.GITHUB_CLIENT_ID = 'ss01-client-id';
	process.env.GITHUB_CLIENT_SECRET = 'ss01-client-secret';
	process.env.BASE_URL = BASE_URL;
	process.env.ADMIN_GITHUB_LOGINS = 'ss01-admin';
	delete process.env.ALLOWED_GITHUB_ORG;
	const { createApp } = await import('../app.js');
	app = createApp();
	admin = upsertUser(951001, 'ss01-admin', 'SS01 Admin', null);
	member = upsertUser(951002, 'ss01-member', 'SS01 Member', null);
	assert.equal(admin.is_admin, 1);
	assert.equal(member.is_admin, 0);
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input);
		githubCalls.push(url);
		if (url === 'https://github.com/login/oauth/access_token') {
			return new Response(JSON.stringify({ access_token: 'gho_ss01_stub' }), { headers: { 'Content-Type': 'application/json' } });
		}
		if (url === 'https://api.github.com/user') {
			return new Response(JSON.stringify({ id: 951002, login: 'ss01-member', name: 'SS01 Member', avatar_url: 'https://avatars.example.test/1' }), { headers: { 'Content-Type': 'application/json' } });
		}
		throw new Error(`Unexpected fetch: ${url}`);
	}) as typeof fetch;
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => { githubCalls = []; });

describe('OAuth state', () => {
	test('createOAuthState returns 256-bit base64url values that do not repeat', () => {
		const states = new Set(Array.from({ length: 200 }, () => createOAuthState()));
		assert.equal(states.size, 200);
		for (const s of states) assert.match(s, /^[A-Za-z0-9_-]{43}$/);
	});

	test('oauthStateMatches needs both values and an exact match', () => {
		const s = createOAuthState();
		assert.equal(oauthStateMatches(s, s), true);
		for (const [q, c] of [
			[undefined, s], [s, undefined], ['', ''], [undefined, undefined],
			[s, `${s}x`], [`${s}x`, s], [s.slice(0, -1), s], [createOAuthState(), s],
		] as Array<[string | undefined, string | undefined]>) {
			assert.equal(oauthStateMatches(q, c), false, `${q} vs ${c}`);
		}
	});

	test('/auth/github binds a fresh random state to a short-lived HttpOnly Lax cookie', async () => {
		const res = await app.request('/auth/github');
		assert.equal(res.status, 302);
		const location = new URL(res.headers.get('location')!);
		assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
		const state = location.searchParams.get('state')!;
		assert.match(state, /^[A-Za-z0-9_-]{43}$/);
		const cookie = setCookieFor(res, OAUTH_STATE_COOKIE)!;
		assert.ok(cookie.startsWith(`${OAUTH_STATE_COOKIE}=${state};`), cookie);
		assert.match(cookie, /;\s*HttpOnly/i);
		assert.match(cookie, /;\s*SameSite=Lax/i);
		assert.match(cookie, /;\s*Max-Age=300\b/i);

		const again = new URL((await app.request('/auth/github')).headers.get('location')!);
		assert.notEqual(again.searchParams.get('state'), state);
	});

	test('redirect_uri is the configured BASE_URL, whatever Host or X-Forwarded-* the request claims', async () => {
		const res = await app.request('http://attacker.example.test/auth/github', {
			headers: {
				Host: 'attacker.example.test',
				'X-Forwarded-Host': 'attacker.example.test',
				'X-Forwarded-Proto': 'http',
			},
		});
		const location = new URL(res.headers.get('location')!);
		assert.equal(location.searchParams.get('redirect_uri'), `${BASE_URL}/auth/github/callback`);
		assert.equal(location.searchParams.get('scope'), 'read:user');
	});
});

describe('OAuth callback rejects forged or replayed state before calling GitHub', () => {
	const good = createOAuthState();
	const cases: Array<[string, string, string | undefined]> = [
		['no state cookie', `/auth/github/callback?code=c&state=${good}`, undefined],
		['no state in the query', '/auth/github/callback?code=c', good],
		['no code', `/auth/github/callback?state=${good}`, good],
		['mismatched state', `/auth/github/callback?code=c&state=${createOAuthState()}`, good],
		['state cookie is a prefix of the query', `/auth/github/callback?code=c&state=${good}x`, good],
		['empty state and empty cookie', '/auth/github/callback?code=c&state=', ''],
		['repeated state parameter', `/auth/github/callback?code=c&state=x&state=${good}`, good],
	];
	for (const [label, path, cookieState] of cases) {
		test(label, async () => {
			const init = cookieState === undefined ? {} : { headers: { Cookie: `${OAUTH_STATE_COOKIE}=${cookieState}` } };
			const res = await app.request(path, init);
			assert.equal(res.status, 400);
			assert.equal(setCookieFor(res, COOKIE_NAME), undefined, 'no session cookie may be issued');
			const cleared = setCookieFor(res, OAUTH_STATE_COOKIE);
			assert.ok(cleared && /Max-Age=0/i.test(cleared), 'the state cookie is cleared so it cannot be replayed');
			assert.deepEqual(githubCalls, [], 'GitHub is never called for a bad state');
		});
	}

	test('a matching state signs in, and the same state cannot be replayed without its cookie', async () => {
		const start = await app.request('/auth/github');
		const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
		const ok = await app.request(`/auth/github/callback?code=c&state=${state}`, {
			headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` },
		});
		assert.equal(ok.status, 302);
		const session = setCookieFor(ok, COOKIE_NAME)!;
		assert.match(session, /;\s*HttpOnly/i);
		assert.match(session, /;\s*SameSite=Lax/i);
		const value = session.slice(COOKIE_NAME.length + 1).split(';')[0];
		assert.equal(decodeSession(value)?.sub, member.id);
		assert.match(setCookieFor(ok, OAUTH_STATE_COOKIE)!, /Max-Age=0/i);

		githubCalls = [];
		const replay = await app.request(`/auth/github/callback?code=c&state=${state}`);
		assert.equal(replay.status, 400);
		assert.deepEqual(githubCalls, []);
	});
});

describe('forged session cookies', () => {
	const exp = () => Math.floor(Date.now() / 1000) + 3600;
	const adminClaims = () => b64({ sub: admin.id, iat: 0, exp: exp() });
	const forgeries: Array<[string, () => string]> = [
		['unsigned admin claims', () => adminClaims()],
		['admin claims with an empty signature', () => `${adminClaims()}.`],
		['admin claims signed with another secret', () => signWith(adminClaims(), 'not-the-server-secret-0123456789abcdef')],
		['admin claims signed with the dev default secret', () => signWith(adminClaims(), 'dev-secret-change-me-in-production')],
		['member cookie with the sub swapped to the admin', () => {
			const real = encodeSession(makeClaims(member.id));
			return `${adminClaims()}.${real.split('.')[1]}`;
		}],
		['valid admin cookie with junk appended to the signature', () => `${encodeSession(makeClaims(admin.id))}!!`],
		['valid admin cookie with a non-alphabet character inside the signature', () => {
			const [p, s] = encodeSession(makeClaims(admin.id)).split('.');
			return `${p}.${s.slice(0, 10)}*${s.slice(10)}`;
		}],
		['expired admin claims, correctly signed', () => signWith(b64({ sub: admin.id, iat: 0, exp: 1 }))],
		['admin claims without exp, correctly signed', () => signWith(b64({ sub: admin.id, iat: 0 }))],
		['string sub, correctly signed', () => signWith(b64({ sub: String(admin.id), iat: 0, exp: exp() }))],
		['fractional sub, correctly signed', () => signWith(b64({ sub: admin.id + 0.5, iat: 0, exp: exp() }))],
		['zero sub, correctly signed', () => signWith(b64({ sub: 0, iat: 0, exp: exp() }))],
		['non-JSON payload, correctly signed', () => signWith(b64('not json'))],
		['JSON null payload, correctly signed', () => signWith(b64('null'))],
		['no separator', () => 'garbage'],
		['empty value', () => ''],
	];

	test('the genuine admin cookie reaches /admin (baseline)', async () => {
		const res = await app.request('/admin', withSession(encodeSession(makeClaims(admin.id))));
		assert.equal(res.status, 200);
	});

	for (const [label, forge] of forgeries) {
		test(`${label} is rejected on every cookie-authenticated surface`, async () => {
			const cookie = forge();
			assert.equal(decodeSession(cookie), null);

			const adminPage = await app.request('/admin', withSession(cookie));
			assert.equal(adminPage.status, 302);
			assert.equal(adminPage.headers.get('location'), '/dashboard');

			const team = await app.request('/team', withSession(cookie));
			assert.equal(team.status, 302);
			assert.equal(team.headers.get('location'), '/dashboard');

			const dashboard = await app.request('/dashboard', withSession(cookie));
			assert.equal(dashboard.status, 200);
			const html = await dashboard.text();
			assert.ok(html.includes('/auth/github'), 'expected the sign-in page');
			assert.ok(!html.includes('/auth/logout'), 'a forged cookie must not get a signed-in page');
		});
	}

	test('decodeSession type-narrows claims it accepts', () => {
		const claims: SessionClaims | null = decodeSession(encodeSession(makeClaims(member.id)));
		assert.equal(claims?.sub, member.id);
	});
});

describe('bearer API does not accept the session cookie', () => {
	test('a valid session cookie without a bearer token is 401 on /api routes', async () => {
		const cookie = encodeSession(makeClaims(admin.id));
		for (const path of ['/api/me', '/api/data', '/api/team-insights']) {
			const res = await app.request(path, withSession(cookie));
			assert.equal(res.status, 401, path);
		}
		// The former admin API refuses everyone, a session cookie included.
		assert.equal((await app.request('/api/admin/budget/members', withSession(cookie))).status, 403);
		assert.deepEqual(githubCalls, []);
	});

	test('the session cookie value is not accepted as a bearer token without GitHub vouching for it', async () => {
		const stub = globalThis.fetch;
		globalThis.fetch = (async () => new Response('{"message":"Bad credentials"}', { status: 401 })) as typeof fetch;
		try {
			const res = await app.request('/api/me', {
				headers: { Authorization: `Bearer ${encodeSession(makeClaims(admin.id))}` },
			});
			assert.equal(res.status, 401);
		} finally {
			globalThis.fetch = stub;
		}
	});
});
