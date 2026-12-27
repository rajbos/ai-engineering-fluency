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
import { NEGATIVE_CACHE_TTL_MS } from '../config.js';
import { closeDb, getUserById, upsertUser, type UserRow } from '../db.js';
import { resetOrgRecheckForTests, revokeUserSessions } from '../sessionUser.js';
import {
	COOKIE_NAME, OAUTH_STATE_COOKIE, createOAuthState, decodeSession, encodeSession,
	makeClaims, oauthStateMatches, type SessionClaims,
} from '../session.js';

const KEYS = [
	'SESSION_SECRET', 'LOCAL_DATA_DIR', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET',
	'ALLOWED_GITHUB_ORG', 'GITHUB_ORG_CHECK_TOKEN', 'ADMIN_GITHUB_LOGINS', 'BASE_URL',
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
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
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

describe('server-side session revocation', () => {
	function cookieFor(user: UserRow, ver?: number): string {
		const claims = makeClaims(user.id, ver ?? getUserById(user.id)!.session_epoch);
		return encodeSession(claims);
	}
	async function signedIn(cookie: string): Promise<boolean> {
		const html = await (await app.request('/dashboard', withSession(cookie))).text();
		return html.includes('/auth/logout');
	}

	test('sign-out revokes the cookie server-side, on every browser, not just the one that signed out', async () => {
		const user = upsertUser(951010, 'ss01-revoke', null, null);
		const laptop = cookieFor(user);
		const desktop = cookieFor(user);
		assert.equal(await signedIn(laptop), true);
		assert.equal(await signedIn(desktop), true);

		const logout = await app.request('/auth/logout', { headers: { Cookie: `${COOKIE_NAME}=${laptop}`, 'Sec-Fetch-Site': 'same-origin' } });
		assert.equal(logout.status, 302);
		assert.match(setCookieFor(logout, COOKIE_NAME)!, /Max-Age=0/i);
		assert.equal(getUserById(user.id)!.session_epoch, 1);

		for (const copied of [laptop, desktop]) {
			assert.equal(await signedIn(copied), false, 'a copied cookie must not outlive sign-out');
			assert.equal((await app.request('/team', withSession(copied))).headers.get('location'), '/dashboard');
		}
		assert.equal(await signedIn(cookieFor(user)), true, 'a cookie issued after sign-out works');
	});

	test('a revoked admin cookie no longer reaches /admin', async () => {
		const cookie = cookieFor(admin);
		assert.equal((await app.request('/admin', withSession(cookie))).status, 200);
		revokeUserSessions(admin.id);
		const res = await app.request('/admin', withSession(cookie));
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), '/dashboard');
	});

	test('a stale or future epoch is rejected; a cookie without one is epoch 0', async () => {
		const user = upsertUser(951012, 'ss01-epoch', null, null);
		assert.equal(user.session_epoch, 0);
		const legacy = signWith(b64({ sub: user.id, iat: 0, exp: Math.floor(Date.now() / 1000) + 3600 }));
		assert.equal(await signedIn(legacy), true, 'cookies issued before revocation existed keep working');
		assert.equal(await signedIn(cookieFor(user, 1)), false, 'an epoch the server never issued is rejected');
		revokeUserSessions(user.id);
		assert.equal(await signedIn(legacy), false);
		assert.equal(await signedIn(cookieFor(user, 0)), false);
		assert.equal(await signedIn(cookieFor(user, 1)), true);
		for (const ver of [-1, 1.5, '1']) {
			const bad = signWith(b64({ sub: user.id, iat: 0, exp: Math.floor(Date.now() / 1000) + 3600, ver }));
			assert.equal(decodeSession(bad), null, `ver ${JSON.stringify(ver)}`);
		}
	});

	test('sign-out with no cookie or a forged cookie revokes nobody', async () => {
		const before = getUserById(admin.id)!.session_epoch;
		const forged = signWith(b64({ sub: admin.id, iat: 0, exp: 9e9 }), 'wrong-secret-0123456789abcdef0123456789');
		await app.request('/auth/logout', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
		await app.request('/auth/logout', { headers: { Cookie: `${COOKIE_NAME}=${forged}`, 'Sec-Fetch-Site': 'same-origin' } });
		assert.equal(getUserById(admin.id)!.session_epoch, before);
	});

	const logoutCases: Array<[string, Record<string, string>, boolean]> = [
		['same-origin click', { 'Sec-Fetch-Site': 'same-origin' }, true],
		['typed or bookmarked URL', { 'Sec-Fetch-Site': 'none' }, true],
		['same-origin Referer without Fetch Metadata', { Referer: `${BASE_URL}/dashboard` }, true],
		['cross-site navigation', { 'Sec-Fetch-Site': 'cross-site', Referer: 'https://attacker.example.test/' }, false],
		['same-site sibling origin', { 'Sec-Fetch-Site': 'same-site' }, false],
		['foreign Referer without Fetch Metadata', { Referer: 'https://attacker.example.test/' }, false],
		['no Fetch Metadata and no Referer', {}, false],
		['same-origin prefetch', { 'Sec-Fetch-Site': 'same-origin', 'Sec-Purpose': 'prefetch' }, false],
	];
	for (const [label, headers, revokes] of logoutCases) {
		test(`sign-out from a ${label} ${revokes ? 'revokes server-side' : 'only clears the cookie'}`, async () => {
			const user = upsertUser(951050 + logoutCases.findIndex(([l]) => l === label), `ss01-logout-${label}`, null, null);
			const cookie = cookieFor(user);
			const res = await app.request('/auth/logout', { headers: { Cookie: `${COOKIE_NAME}=${cookie}`, ...headers } });
			assert.equal(res.status, 302);
			assert.match(setCookieFor(res, COOKIE_NAME)!, /Max-Age=0/i);
			assert.equal(getUserById(user.id)!.session_epoch, revokes ? 1 : 0);
			assert.equal(await signedIn(cookie), !revokes);
		});
	}

	test('the OAuth callback issues a cookie for the current epoch', async () => {
		revokeUserSessions(member.id);
		const start = await app.request('/auth/github');
		const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
		const ok = await app.request(`/auth/github/callback?code=c&state=${state}`, {
			headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` },
		});
		const value = setCookieFor(ok, COOKIE_NAME)!.slice(COOKIE_NAME.length + 1).split(';')[0];
		assert.equal(decodeSession(value)?.ver, getUserById(member.id)!.session_epoch);
		assert.equal(await signedIn(value), true);
	});
});

describe('org membership re-check for cookie sessions', () => {
	const ORG = 'ss01-org';
	let orgCalls: Array<{ url: string; auth: string | null }> = [];
	let orgStatus: number | 'network-error' = 204;
	/** When set, GitHub's answer waits for it, so requests can pile up behind a running check. */
	let orgGate: Promise<void> | undefined;
	let stub: typeof fetch;

	beforeEach(() => {
		orgGate = undefined;
		stub = globalThis.fetch;
		orgCalls = [];
		orgStatus = 204;
		resetOrgRecheckForTests();
		process.env.ALLOWED_GITHUB_ORG = ORG;
		process.env.GITHUB_ORG_CHECK_TOKEN = 'ghp_ss01_server_check_token';
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.startsWith('https://api.github.com/orgs/')) {
				orgCalls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
				await orgGate;
				if (orgStatus === 'network-error') throw new Error('stubbed network failure');
				return new Response(null, { status: orgStatus });
			}
			return stub(input, init);
		}) as typeof fetch;
	});

	after(() => {
		delete process.env.ALLOWED_GITHUB_ORG;
		delete process.env.GITHUB_ORG_CHECK_TOKEN;
	});

	function teardown(): void {
		globalThis.fetch = stub;
	}

	test('a current member keeps access and is re-checked at most once per TTL with the server token', async (t) => {
		t.after(teardown);
		const user = upsertUser(951020, 'ss01-org-member', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		assert.equal((await app.request('/team', withSession(cookie))).status, 200);
		assert.equal((await app.request('/team', withSession(cookie))).status, 200);
		assert.deepEqual(orgCalls, [{
			url: `https://api.github.com/orgs/${ORG}/members/ss01-org-member`,
			auth: 'Bearer ghp_ss01_server_check_token',
		}]);
	});

	test('a member removed from the org loses every cookie session on the next re-check', async (t) => {
		t.after(teardown);
		const user = upsertUser(951021, 'ss01-org-leaver', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		orgStatus = 404;
		const res = await app.request('/team', withSession(cookie));
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), '/dashboard');
		assert.equal(getUserById(user.id)!.session_epoch, user.session_epoch + 1);

		// Revocation sticks even once the org gate is lifted.
		delete process.env.ALLOWED_GITHUB_ORG;
		assert.equal((await app.request('/team', withSession(cookie))).status, 302);
	});

	for (const status of [401, 403, 500, 'network-error'] as const) {
		test(`an inconclusive check (${status}) keeps the session and does not revoke`, async (t) => {
			t.after(teardown);
			const user = upsertUser(951030 + (typeof status === 'number' ? status : 0), `ss01-org-unknown-${status}`, null, null);
			const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
			orgStatus = status;
			assert.equal((await app.request('/team', withSession(cookie))).status, 200);
			assert.equal(getUserById(user.id)!.session_epoch, user.session_epoch);
			assert.equal((await app.request('/team', withSession(cookie))).status, 200);
			assert.equal(orgCalls.length, 1, 'retried only after NEGATIVE_CACHE_TTL_MS');
		});
	}

	/** Sends `count` requests that all arrive while the first one's membership check is still running. */
	async function concurrentStatuses(cookie: string, count = 10): Promise<number[]> {
		let release!: () => void;
		orgGate = new Promise((resolve) => { release = resolve; });
		const pending = Array.from({ length: count }, () => app.request('/team', withSession(cookie)));
		await new Promise((resolve) => setImmediate(resolve));
		release();
		return (await Promise.all(pending)).map((r) => r.status);
	}

	test('concurrent requests from one user share one check', async (t) => {
		t.after(teardown);
		const user = upsertUser(951050, 'ss01-org-concurrent', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		assert.deepEqual(await concurrentStatuses(cookie), Array(10).fill(200));
		assert.equal(orgCalls.length, 1);
	});

	test('concurrent requests from a removed member are all refused, after one check and one revocation', async (t) => {
		t.after(teardown);
		const user = upsertUser(951051, 'ss01-org-concurrent-leaver', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		orgStatus = 404;
		assert.deepEqual(await concurrentStatuses(cookie), Array(10).fill(302));
		assert.equal(orgCalls.length, 1);
		assert.equal(getUserById(user.id)!.session_epoch, user.session_epoch + 1);
	});

	test('an inconclusive check shared by concurrent requests keeps the session and is retried after NEGATIVE_CACHE_TTL_MS', async (t) => {
		t.after(teardown);
		t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const user = upsertUser(951052, 'ss01-org-concurrent-unknown', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		orgStatus = 'network-error';
		assert.deepEqual(await concurrentStatuses(cookie), Array(10).fill(200));
		assert.equal(orgCalls.length, 1);

		t.mock.timers.tick(NEGATIVE_CACHE_TTL_MS - 1);
		assert.equal((await app.request('/team', withSession(cookie))).status, 200);
		assert.equal(orgCalls.length, 1, 'not retried early');

		t.mock.timers.tick(2);
		orgStatus = 404;
		assert.equal((await app.request('/team', withSession(cookie))).status, 302, 'the retry sees the removal');
		assert.equal(orgCalls.length, 2);
	});

	test('without GITHUB_ORG_CHECK_TOKEN no re-check is attempted', async (t) => {
		t.after(teardown);
		delete process.env.GITHUB_ORG_CHECK_TOKEN;
		const user = upsertUser(951040, 'ss01-org-nopat', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		assert.equal((await app.request('/team', withSession(cookie))).status, 200);
		assert.deepEqual(orgCalls, []);
	});

	test('the user login is URL-encoded in the membership request', async (t) => {
		t.after(teardown);
		const user = upsertUser(951041, 'odd/login?x=1', null, null);
		const cookie = encodeSession(makeClaims(user.id, user.session_epoch));
		await app.request('/team', withSession(cookie));
		assert.equal(orgCalls[0].url, `https://api.github.com/orgs/${ORG}/members/odd%2Flogin%3Fx%3D1`);
	});
});
