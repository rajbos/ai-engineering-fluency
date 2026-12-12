/**
 * SS-12: unauthenticated floods must not turn into unbounded outbound GitHub calls.
 *
 * The per-IP limit keys on `x-forwarded-for`, which a client can rotate freely, so a
 * server-wide GitHub identity-check budget backs it. These tests rotate IPs and tokens
 * the way an attacker would and assert GitHub is called at most GITHUB_CHECK_RATE_MAX
 * times per window, that already-cached tokens keep working, and that the OAuth callback
 * is limited too. GitHub is stubbed (fetch is replaced), the clock is mocked, and the
 * SQLite database is an isolated temporary directory.
 */
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { closeDb } from '../db.js';
import { OAUTH_STATE_COOKIE } from '../session.js';
import { requireBearerAuth, validateGitHubToken, type AuthVariables } from '../auth.js';
import { GITHUB_CHECK_RATE_MAX, GITHUB_CHECK_RATE_WINDOW_MS, IP_RATE_MAX, IP_RATE_WINDOW_MS } from '../config.js';

const KEYS = ['SESSION_SECRET', 'LOCAL_DATA_DIR', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'ALLOWED_GITHUB_ORG', 'GITHUB_ORG_CHECK_TOKEN'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let dataDir: string;
let dashboardApp: Hono;
let githubCalls = 0;
/** Tokens GitHub accepts; any other token gets a 401. */
const validTokens = new Map<string, number>();

const api = new Hono<{ Variables: AuthVariables }>();
api.use('*', requireBearerAuth);
api.get('/me', (c) => c.json({ login: c.get('user').github_login }));

let seq = 0;
/** A request from a fresh spoofed client IP each time, as a flooding client would send. */
function apiRequest(token: string): Promise<Response> {
	return Promise.resolve(api.request('/me', {
		headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': `203.0.113.${seq++ % 250}, spoof-${seq}` },
	}));
}

/** Moves the mocked clock past every rate-limit window so each test starts with fresh budgets. */
function nextWindow(): void {
	mock.timers.setTime(Date.now() + Math.max(GITHUB_CHECK_RATE_WINDOW_MS, IP_RATE_WINDOW_MS) + 1);
}

before(async () => {
	for (const k of KEYS) saved[k] = process.env[k];
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-abuse-limits-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.SESSION_SECRET = 'abuse-limits-test-secret-0123456789abcdef';
	process.env.GITHUB_CLIENT_ID = 'test-client-id';
	process.env.GITHUB_CLIENT_SECRET = 'test-client-secret';
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
	const { createApp } = await import('../app.js');
	dashboardApp = createApp();
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		githubCalls++;
		const url = String(input instanceof Request ? input.url : input);
		if (url === 'https://github.com/login/oauth/access_token') {
			return new Response(JSON.stringify({ access_token: 'gho_oauth_stub' }), { headers: { 'Content-Type': 'application/json' } });
		}
		if (url === 'https://api.github.com/user') {
			const auth = new Headers(init?.headers).get('Authorization') ?? '';
			const token = auth.replace(/^Bearer /, '');
			const id = token === 'gho_oauth_stub' ? 950001 : validTokens.get(token);
			if (id === undefined) return new Response('{"message":"Bad credentials"}', { status: 401 });
			return new Response(JSON.stringify({ id, login: `user-${id}`, name: null, avatar_url: 'https://example.com/a.png' }), {
				headers: { 'Content-Type': 'application/json' },
			});
		}
		throw new Error(`Unexpected fetch: ${url}`);
	}) as typeof fetch;
});

after(() => {
	globalThis.fetch = realFetch;
	mock.timers.reset();
	closeDb();
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
	nextWindow();
	githubCalls = 0;
});

describe('global GitHub identity-check budget (bearer auth)', () => {
	test('rotating IPs and tokens cannot make more than GITHUB_CHECK_RATE_MAX GitHub calls per window', async () => {
		for (let i = 0; i < GITHUB_CHECK_RATE_MAX; i++) {
			const res = await apiRequest(`gho_flood_a_${i}`);
			assert.equal(res.status, 401, `flood request ${i + 1} is checked with GitHub and rejected`);
		}
		assert.equal(githubCalls, GITHUB_CHECK_RATE_MAX);

		for (let i = 0; i < 25; i++) {
			const res = await apiRequest(`gho_flood_b_${i}`);
			assert.equal(res.status, 429);
			assert.deepEqual(await res.json(), { error: 'Too many requests' });
			const retryAfter = Number(res.headers.get('Retry-After'));
			assert.ok(retryAfter >= 1 && retryAfter <= GITHUB_CHECK_RATE_WINDOW_MS / 1000, `Retry-After ${retryAfter}`);
		}
		assert.equal(githubCalls, GITHUB_CHECK_RATE_MAX, 'no GitHub call once the budget is spent');
	});

	test('a cached token keeps working while the budget is exhausted', async () => {
		validTokens.set('gho_cached_member', 960001);
		const first = await apiRequest('gho_cached_member');
		assert.equal(first.status, 200);

		for (let i = 0; i < GITHUB_CHECK_RATE_MAX; i++) await apiRequest(`gho_flood_c_${i}`);
		assert.equal((await apiRequest('gho_flood_c_extra')).status, 429, 'budget is exhausted');

		const callsBefore = githubCalls;
		const cached = await apiRequest('gho_cached_member');
		assert.equal(cached.status, 200);
		assert.deepEqual(await cached.json(), { login: 'user-960001' });
		assert.equal(githubCalls, callsBefore, 'served from the token cache');
	});

	test('a throttled token is not cached as invalid: it validates once the window resets', async () => {
		for (let i = 0; i < GITHUB_CHECK_RATE_MAX; i++) await apiRequest(`gho_flood_d_${i}`);
		validTokens.set('gho_late_member', 960002);
		assert.equal(await validateGitHubToken('gho_late_member'), null, 'throttled: public helper returns null');
		assert.equal((await apiRequest('gho_late_member')).status, 429);

		nextWindow();
		const res = await apiRequest('gho_late_member');
		assert.equal(res.status, 200, 'no stale negative-cache entry from the throttled attempt');
	});
});

describe('OAuth callback limits', () => {
	async function startState(ip: string): Promise<string> {
		const start = await dashboardApp.request('/auth/github', { headers: { 'x-real-ip': ip } });
		assert.equal(start.status, 302);
		return new URL(start.headers.get('location')!).searchParams.get('state')!;
	}

	function callback(state: string, ip: string): Promise<Response> {
		return Promise.resolve(dashboardApp.request(`/auth/github/callback?code=stub&state=${encodeURIComponent(state)}`, {
			headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}`, 'x-real-ip': ip },
		}));
	}

	test('a valid sign-in still works', async () => {
		const state = await startState('198.51.100.1');
		const res = await callback(state, '198.51.100.1');
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), '/dashboard');
	});

	test('one client IP is limited to IP_RATE_MAX callbacks per window, without calling GitHub', async () => {
		for (let i = 0; i < IP_RATE_MAX; i++) {
			const res = await dashboardApp.request('/auth/github/callback?code=x&state=forged', { headers: { 'x-real-ip': '198.51.100.2' } });
			assert.equal(res.status, 400, 'forged state is refused before any GitHub call');
		}
		const state = await startState('198.51.100.2');
		const blocked = await callback(state, '198.51.100.2');
		assert.equal(blocked.status, 429);
		assert.match(await blocked.text(), /Too many sign-in attempts/);
		assert.equal(githubCalls, 0);
	});

	test('the callback spends the global budget, so spoofed IPs cannot flood GitHub through it', async () => {
		for (let i = 0; i < GITHUB_CHECK_RATE_MAX; i++) await apiRequest(`gho_flood_e_${i}`);
		const callsBefore = githubCalls;

		const state = await startState('198.51.100.3');
		const blocked = await callback(state, '198.51.100.3');
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
		assert.equal(githubCalls, callsBefore, 'no token exchange or profile fetch');

		nextWindow();
		const state2 = await startState('198.51.100.3');
		assert.equal((await callback(state2, '198.51.100.3')).status, 302, 'sign-in works again in the next window');
	});
});
