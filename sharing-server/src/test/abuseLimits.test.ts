/**
 * SS-12: unauthenticated floods must neither turn into unbounded outbound GitHub calls nor
 * lock members out of uploads and sign-in.
 *
 * Layers under test:
 *  - malformed tokens are refused before any cache, budget or GitHub call;
 *  - each client address may spend at most IP_GITHUB_CHECK_RATE_MAX GitHub checks per window,
 *    keyed on the trusted-hop `x-forwarded-for` entry (spoofed prefixes are ignored);
 *  - the bearer path and the OAuth sign-in path have separate server-wide budgets;
 *  - while the bearer budget is exhausted, a token GitHub accepted within KNOWN_TOKEN_TTL_MS
 *    is re-checked from a reserved budget and never accepted unchecked (CWE-863), and a token
 *    GitHub rejects drops out of that set at once;
 *  - concurrent requests with one token share one check (CWE-770).
 *
 * GitHub is stubbed (fetch is replaced), the clock is mocked, and the SQLite database is an
 * isolated temporary directory.
 */
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { closeDb } from '../db.js';
import { OAUTH_STATE_COOKIE } from '../session.js';
import { clientIp, requireBearerAuth, validateGitHubToken, resetForwardedForWarningForTests, type AuthVariables } from '../auth.js';
import { isPlausibleGitHubToken } from '../tokenFormat.js';
import {
	GITHUB_CHECK_BEARER_RATE_MAX,
	GITHUB_CHECK_KNOWN_BEARER_RATE_MAX,
	GITHUB_CHECK_OAUTH_RATE_MAX,
	GITHUB_CHECK_RATE_WINDOW_MS,
	IP_GITHUB_CHECK_RATE_MAX,
	IP_RATE_MAX,
	IP_RATE_WINDOW_MS,
	KNOWN_TOKEN_TTL_MS,
	NEGATIVE_CACHE_TTL_MS,
	TOKEN_CACHE_TTL_MS,
} from '../config.js';

const KEYS = ['SESSION_SECRET', 'LOCAL_DATA_DIR', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'ALLOWED_GITHUB_ORG', 'GITHUB_ORG_CHECK_TOKEN', 'TRUSTED_PROXY_HOPS', 'CONTAINER_APP_NAME'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let dataDir: string;
let dashboardApp: Hono;
let githubCalls = 0;
/** Tokens GitHub accepts; any other token gets a 401. */
const validTokens = new Map<string, number>();
/** Logins in ALLOWED_GITHUB_ORG, for the tests that set it. */
const orgMembers = new Set<string>();
/** When set, GitHub answers every /user call with this status (a rate limit or an outage). */
let userStatus: number | undefined;
/** When set, GitHub's answers wait for it, so requests can pile up behind a running check. */
let githubGate: Promise<void> | undefined;

const api = new Hono<{ Variables: AuthVariables }>();
api.use('*', requireBearerAuth);
api.get('/me', (c) => c.json({ login: c.get('user').github_login }));

/** A well-formed (GitHub-shaped) token: it passes the format check and needs a GitHub call. */
function ghToken(label: string): string {
	return `gho_${'0'.repeat(36)}${label.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

let seq = 0;
/** A request from a fresh client address each time, as a distributed flood would send. */
function apiRequest(token: string): Promise<Response> {
	seq++;
	return Promise.resolve(api.request('/me', {
		headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': `spoof-${seq}, 10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}` },
	}));
}

/** A request whose trusted (right-most) address is `ip`, behind any client-written prefix. */
function apiRequestFrom(ip: string, token: string, spoofedPrefix = `spoof-${++seq}`): Promise<Response> {
	return Promise.resolve(api.request('/me', {
		headers: { Authorization: `Bearer ${token}`, 'x-forwarded-for': `${spoofedPrefix}, ${ip}` },
	}));
}

/**
 * Spends what is left of the server-wide bearer budget with unknown, well-formed tokens from
 * many addresses (each spends one unit and is rejected by GitHub), until the server throttles.
 */
async function exhaustBearerBudget(label: string): Promise<void> {
	for (let i = 0; i <= GITHUB_CHECK_BEARER_RATE_MAX; i++) {
		const status = (await apiRequest(ghToken(`${label}_${i}`))).status;
		if (status === 429) return;
		assert.equal(status, 401, 'flood token is checked with GitHub and rejected');
	}
	assert.fail('bearer budget was never exhausted');
}

/** Moves the mocked clock past every rate-limit window so each test starts with fresh budgets. */
function advance(ms: number = Math.max(GITHUB_CHECK_RATE_WINDOW_MS, IP_RATE_WINDOW_MS) + 1): void {
	mock.timers.setTime(Date.now() + ms);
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
	delete process.env.CONTAINER_APP_NAME;
	delete process.env.TRUSTED_PROXY_HOPS;
	mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
	const { createApp } = await import('../app.js');
	dashboardApp = createApp();
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		githubCalls++;
		const url = String(input instanceof Request ? input.url : input);
		await githubGate;
		if (url === 'https://github.com/login/oauth/access_token') {
			return new Response(JSON.stringify({ access_token: 'gho_oauth_stub' }), { headers: { 'Content-Type': 'application/json' } });
		}
		const org = url.match(/^https:\/\/api\.github\.com\/orgs\/abuse-org\/members\/([^/]+)$/);
		if (org) return new Response(null, { status: orgMembers.has(org[1]) ? 204 : 404 });
		if (url === 'https://api.github.com/user') {
			if (userStatus !== undefined) return new Response(null, { status: userStatus });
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
	advance();
	githubCalls = 0;
	userStatus = undefined;
	githubGate = undefined;
	delete process.env.ALLOWED_GITHUB_ORG;
	process.env.TRUSTED_PROXY_HOPS = '1';
});

describe('token format pre-filter', () => {
	test('accepts every documented GitHub token shape', () => {
		const body = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
		for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
			assert.ok(isPlausibleGitHubToken(prefix + body), prefix);
		}
		assert.ok(isPlausibleGitHubToken(`github_pat_11ABCDEFG0${'x'.repeat(12)}_${'Y'.repeat(59)}`), 'fine-grained PAT');
		// Stateless installation tokens (2026): a ghs_-prefixed JWT of ~520 characters with dots and dashes.
		assert.ok(isPlausibleGitHubToken(`ghs_${'a'.repeat(120)}.${'b-c_'.repeat(60)}.${'d'.repeat(150)}`), 'ghs_ JWT form');
	});

	test('rejects strings that cannot be GitHub tokens', () => {
		for (const bad of [
			'', 'not-a-token', 'gho_short', `gho_${'a'.repeat(35)}`, `ghx_${'a'.repeat(36)}`,
			`GHO_${'a'.repeat(36)}`, 'a'.repeat(40) /* pre-2021 40-hex form */, `gho_${'a'.repeat(36)} `,
			`gho_${'a'.repeat(36)}!`, `github_pat_${'a'.repeat(35)}`, `github_pat_${'a'.repeat(40)}.x`,
			`gho_${'a'.repeat(5000)}`,
		]) {
			assert.equal(isPlausibleGitHubToken(bad), false, JSON.stringify(bad.slice(0, 50)));
		}
	});

	test('malformed bearer tokens never reach the budget or GitHub', async () => {
		const garbage = (i: number) => [`random-${i}`, `ghp_${i}`, Math.random().toString(36).repeat(3), `${i}`.padStart(40, 'f')][i % 4];
		for (let i = 0; i < 400; i++) {
			const res = await apiRequest(garbage(i));
			assert.equal(res.status, 401);
		}
		for (let i = 0; i < IP_RATE_MAX - 1; i++) {
			assert.equal((await apiRequestFrom('198.51.100.40', garbage(i))).status, 401);
		}
		assert.equal(githubCalls, 0, 'no GitHub call for a malformed token');
		assert.equal(await validateGitHubToken('ghp_short'), null, 'public helper refuses it too');
		assert.equal(githubCalls, 0);

		// The whole bearer budget is still available afterwards.
		for (let i = 0; i < GITHUB_CHECK_BEARER_RATE_MAX; i++) {
			assert.equal((await apiRequest(ghToken(`after_garbage_${i}`))).status, 401);
		}
		assert.equal(githubCalls, GITHUB_CHECK_BEARER_RATE_MAX);
	});
});

describe('global GitHub identity-check budget (bearer auth)', () => {
	test('a flood of well-formed tokens from many addresses makes at most GITHUB_CHECK_BEARER_RATE_MAX GitHub calls per window', async () => {
		for (let i = 0; i < GITHUB_CHECK_BEARER_RATE_MAX; i++) {
			const res = await apiRequest(ghToken(`flood_a_${i}`));
			assert.equal(res.status, 401, `flood request ${i + 1} is checked with GitHub and rejected`);
		}
		assert.equal(githubCalls, GITHUB_CHECK_BEARER_RATE_MAX);

		for (let i = 0; i < 25; i++) {
			const res = await apiRequest(ghToken(`flood_b_${i}`));
			assert.equal(res.status, 429);
			assert.deepEqual(await res.json(), { error: 'Too many requests' });
			const retryAfter = Number(res.headers.get('Retry-After'));
			assert.ok(retryAfter >= 1 && retryAfter <= GITHUB_CHECK_RATE_WINDOW_MS / 1000, `Retry-After ${retryAfter}`);
		}
		assert.equal(githubCalls, GITHUB_CHECK_BEARER_RATE_MAX, 'no GitHub call once the budget is spent');
	});

	test('one client address can spend only IP_GITHUB_CHECK_RATE_MAX checks, far below the server budget', async () => {
		assert.ok(IP_GITHUB_CHECK_RATE_MAX < GITHUB_CHECK_BEARER_RATE_MAX && IP_GITHUB_CHECK_RATE_MAX < GITHUB_CHECK_OAUTH_RATE_MAX);
		for (let i = 0; i < IP_GITHUB_CHECK_RATE_MAX; i++) {
			assert.equal((await apiRequestFrom('198.51.100.10', ghToken(`one_ip_${i}`))).status, 401);
		}
		const blocked = await apiRequestFrom('198.51.100.10', ghToken('one_ip_over'));
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
		assert.equal(githubCalls, IP_GITHUB_CHECK_RATE_MAX);

		validTokens.set(ghToken('other_ip_member'), 960010);
		assert.equal((await apiRequestFrom('198.51.100.11', ghToken('other_ip_member'))).status, 200, 'other clients still get checked');
	});

	test('a spoofed x-forwarded-for prefix neither dodges the per-address limit nor spends a victim address', async () => {
		// The attacker rotates the client-written part; ingress appends the real address.
		for (let i = 0; i < IP_GITHUB_CHECK_RATE_MAX; i++) {
			await apiRequestFrom('198.51.100.20', ghToken(`spoof_${i}`), `198.51.100.21, 10.9.${i}.1`);
		}
		assert.equal((await apiRequestFrom('198.51.100.20', ghToken('spoof_over'), '192.0.2.99')).status, 429, 'rotation does not help');

		// The prefix named the victim 198.51.100.21; its own quota is untouched.
		validTokens.set(ghToken('victim_member'), 960011);
		assert.equal((await apiRequestFrom('198.51.100.21', ghToken('victim_member'))).status, 200);
	});

	test('a cached token keeps working while the budget is exhausted', async () => {
		validTokens.set(ghToken('cached_member'), 960001);
		assert.equal((await apiRequest(ghToken('cached_member'))).status, 200);

		await exhaustBearerBudget('flood_c');
		const callsBefore = githubCalls;
		const cached = await apiRequest(ghToken('cached_member'));
		assert.equal(cached.status, 200);
		assert.deepEqual(await cached.json(), { login: 'user-960001' });
		assert.equal(githubCalls, callsBefore, 'served from the token cache');
	});

	test('a previously validated member keeps working after the cache expires while the budget is exhausted', async () => {
		validTokens.set(ghToken('known_member'), 960003);
		assert.equal((await apiRequest(ghToken('known_member'))).status, 200);

		advance(TOKEN_CACHE_TTL_MS + 1); // the 10-minute cache has expired
		await exhaustBearerBudget('flood_known');
		const callsBefore = githubCalls;
		const res = await apiRequest(ghToken('known_member'));
		assert.equal(res.status, 200, 'known token accepted instead of 429');
		assert.deepEqual(await res.json(), { login: 'user-960003' });
		assert.equal(githubCalls, callsBefore + 1, 're-checked with GitHub from the reserved budget');
		assert.equal((await apiRequest(ghToken('known_member'))).status, 200);
		assert.equal(githubCalls, callsBefore + 1, 'and cached again');

		validTokens.set(ghToken('never_seen_member'), 960004);
		assert.equal((await apiRequest(ghToken('never_seen_member'))).status, 429, 'an unknown token is still throttled');
	});

	test('the claim on the reserved budget ends after KNOWN_TOKEN_TTL_MS', async () => {
		validTokens.set(ghToken('stale_member'), 960005);
		assert.equal((await apiRequest(ghToken('stale_member'))).status, 200);

		advance(KNOWN_TOKEN_TTL_MS + 1);
		await exhaustBearerBudget('flood_stale');
		assert.equal((await apiRequest(ghToken('stale_member'))).status, 429);
	});

	test('a token GitHub rejects drops out of the known set at once', async () => {
		validTokens.set(ghToken('revoked_member'), 960006);
		assert.equal((await apiRequest(ghToken('revoked_member'))).status, 200);

		validTokens.delete(ghToken('revoked_member')); // revoked on GitHub
		advance(TOKEN_CACHE_TTL_MS + 1);
		assert.equal((await apiRequest(ghToken('revoked_member'))).status, 401, 'revalidation sees the revocation');

		advance(NEGATIVE_CACHE_TTL_MS + 1);
		await exhaustBearerBudget('flood_revoked');
		assert.equal((await apiRequest(ghToken('revoked_member'))).status, 429, 'not served from the known set any more');
	});

	/** Uses up one client address's own share of the bearer budget. */
	async function exhaustClientShare(ip: string, label: string): Promise<void> {
		for (let i = 0; i < IP_GITHUB_CHECK_RATE_MAX; i++) {
			assert.equal((await apiRequestFrom(ip, ghToken(`${label}_${i}`))).status, 401);
		}
		assert.equal((await apiRequestFrom(ip, ghToken(`${label}_over`))).status, 429);
	}

	test('a revoked token is refused when its client has used up its own share', async () => {
		const ip = '198.51.100.60';
		const token = ghToken('revoked_own_share');
		validTokens.set(token, 960020);
		assert.equal((await apiRequestFrom(ip, token)).status, 200);

		validTokens.delete(token); // revoked on GitHub
		advance(TOKEN_CACHE_TTL_MS + 1);
		await exhaustClientShare(ip, 'own_share');
		assert.equal((await apiRequestFrom(ip, token)).status, 401);
	});

	test('a revoked token is refused when the server-wide budget is exhausted', async () => {
		const token = ghToken('revoked_server_wide');
		validTokens.set(token, 960021);
		assert.equal((await apiRequest(token)).status, 200);

		validTokens.delete(token);
		advance(TOKEN_CACHE_TTL_MS + 1);
		await exhaustBearerBudget('flood_revoked_server_wide');
		assert.equal((await apiRequest(token)).status, 401);
	});

	test('a user removed from the organization is refused while either budget is exhausted', async () => {
		process.env.ALLOWED_GITHUB_ORG = 'abuse-org';
		const ip = '198.51.100.61';
		const tokens = [ghToken('leaver_a'), ghToken('leaver_b')];
		for (const [i, token] of tokens.entries()) {
			validTokens.set(token, 960022 + i);
			orgMembers.add(`user-${960022 + i}`);
			assert.equal((await apiRequestFrom(ip, token)).status, 200);
		}

		orgMembers.clear();
		advance(TOKEN_CACHE_TTL_MS + 1);
		await exhaustClientShare(ip, 'leaver_share');
		assert.equal((await apiRequestFrom(ip, tokens[0])).status, 401, 'own share used up');
		await exhaustBearerBudget('flood_leaver');
		assert.equal((await apiRequest(tokens[1])).status, 401, 'server-wide budget used up');
	});

	test('no token is accepted unchecked when the reserve is exhausted too', async () => {
		const tokens = Array.from({ length: GITHUB_CHECK_KNOWN_BEARER_RATE_MAX + 1 }, (_, i) => ghToken(`reserve_${i}`));
		for (const [i, token] of tokens.entries()) {
			if (i === GITHUB_CHECK_BEARER_RATE_MAX) advance(); // they do not all fit in one window
			validTokens.set(token, 961000 + i);
			assert.equal((await apiRequest(token)).status, 200);
		}

		advance(TOKEN_CACHE_TTL_MS + 1);
		await exhaustBearerBudget('flood_reserve');
		const last = tokens.pop()!;
		for (const token of tokens) assert.equal((await apiRequest(token)).status, 200, 'every member in the reserve keeps working');
		validTokens.delete(last);
		const callsBefore = githubCalls;
		const res = await apiRequest(last);
		assert.equal(res.status, 429);
		assert.ok(Number(res.headers.get('Retry-After')) >= 1);
		assert.equal(githubCalls, callsBefore);
	});

	test('a GitHub outage does not cost a member their claim on the reserved budget', async () => {
		const token = ghToken('outage_member');
		validTokens.set(token, 960025);
		assert.equal((await apiRequest(token)).status, 200);

		advance(TOKEN_CACHE_TTL_MS + 1);
		userStatus = 503;
		assert.equal((await apiRequest(token)).status, 401, 'an inconclusive check does not let the token in');

		userStatus = undefined;
		advance(NEGATIVE_CACHE_TTL_MS + 1);
		await exhaustBearerBudget('flood_outage');
		assert.equal((await apiRequest(token)).status, 200);
	});

	test('concurrent requests with one token share one GitHub check and one unit of budget', async () => {
		const token = ghToken('concurrent_member');
		validTokens.set(token, 960026);
		let release!: () => void;
		githubGate = new Promise((resolve) => { release = resolve; });
		const pending = Array.from({ length: IP_GITHUB_CHECK_RATE_MAX + 5 }, () => apiRequestFrom('198.51.100.62', token));
		await new Promise((resolve) => setImmediate(resolve));
		release();
		assert.deepEqual([...new Set((await Promise.all(pending)).map((r) => r.status))], [200]);
		assert.equal(githubCalls, 1);
	});

	test('a throttled token is not cached as invalid: it validates once the window resets', async () => {
		await exhaustBearerBudget('flood_d');
		validTokens.set(ghToken('late_member'), 960002);
		assert.equal(await validateGitHubToken(ghToken('late_member')), null, 'throttled: public helper returns null');
		assert.equal((await apiRequest(ghToken('late_member'))).status, 429);

		advance();
		assert.equal((await apiRequest(ghToken('late_member'))).status, 200, 'no stale negative-cache entry from the throttled attempt');
	});
});

describe('OAuth callback limits', () => {
	async function startState(ip: string): Promise<string> {
		const start = await dashboardApp.request('/auth/github', { headers: { 'x-forwarded-for': ip } });
		assert.equal(start.status, 302);
		return new URL(start.headers.get('location')!).searchParams.get('state')!;
	}

	function callback(state: string, ip: string): Promise<Response> {
		return Promise.resolve(dashboardApp.request(`/auth/github/callback?code=stub&state=${encodeURIComponent(state)}`, {
			headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}`, 'x-forwarded-for': ip },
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
			const res = await dashboardApp.request('/auth/github/callback?code=x&state=forged', { headers: { 'x-forwarded-for': `spoof-${i}, 198.51.100.2` } });
			assert.equal(res.status, 400, 'forged state is refused before any GitHub call');
		}
		const state = await startState('198.51.100.2');
		const blocked = await callback(state, '198.51.100.2');
		assert.equal(blocked.status, 429);
		assert.match(await blocked.text(), /Too many sign-in attempts/);
		assert.equal(githubCalls, 0);
	});

	test('a bearer-token flood cannot block sign-in: the callback has its own budget', async () => {
		await exhaustBearerBudget('flood_e');
		const callsBefore = githubCalls;

		const state = await startState('198.51.100.3');
		const res = await callback(state, '198.51.100.3');
		assert.equal(res.status, 302, 'sign-in works while the bearer budget is exhausted');
		assert.equal(res.headers.get('location'), '/dashboard');
		assert.equal(githubCalls, callsBefore + 2, 'token exchange and profile fetch');
	});

	test('the sign-in budget is bounded and, once spent, does not block bearer checks', async () => {
		for (let i = 0; i < GITHUB_CHECK_OAUTH_RATE_MAX; i++) {
			const ip = `192.0.2.${i + 1}`;
			assert.equal((await callback(await startState(ip), ip)).status, 302);
		}
		const callsBefore = githubCalls;
		const blocked = await callback(await startState('192.0.2.200'), '192.0.2.200');
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
		assert.equal(githubCalls, callsBefore, 'no token exchange or profile fetch');

		validTokens.set(ghToken('bearer_during_signin_flood'), 960007);
		assert.equal((await apiRequest(ghToken('bearer_during_signin_flood'))).status, 200, 'bearer path unaffected');

		advance();
		assert.equal((await callback(await startState('192.0.2.200'), '192.0.2.200')).status, 302, 'sign-in works again in the next window');
	});

	test('one client address can spend only IP_GITHUB_CHECK_RATE_MAX sign-in checks', async () => {
		for (let i = 0; i < IP_GITHUB_CHECK_RATE_MAX; i++) {
			assert.equal((await callback(await startState('198.51.100.4'), `spoof-${i}, 198.51.100.4`)).status, 302);
		}
		const blocked = await callback(await startState('198.51.100.4'), 'fresh-spoof, 198.51.100.4');
		assert.equal(blocked.status, 429);
		assert.equal((await callback(await startState('198.51.100.5'), '198.51.100.5')).status, 302, 'other addresses can still sign in');
	});
});

describe('clientIp trusted proxy hops', () => {
	const probe = new Hono();
	probe.get('/ip', (c) => c.text(clientIp(c)));
	async function ipFor(headers: Record<string, string>): Promise<string> {
		return (await probe.request('/ip', { headers })).text();
	}

	test('1 hop: the right-most entry', async () => {
		assert.equal(await ipFor({ 'x-forwarded-for': 'spoofed, 203.0.113.7' }), '203.0.113.7');
		assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.7' }), '203.0.113.7');
		assert.equal(await ipFor({ 'x-forwarded-for': ' a , b ,, ' }), 'b', 'trims and skips empty entries');
	});

	test('x-real-ip is never trusted', async () => {
		assert.equal(await ipFor({ 'x-real-ip': '203.0.113.8' }), 'unknown');
		assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.8' }), '203.0.113.9');
	});

	test('TRUSTED_PROXY_HOPS=2 (e.g. Front Door in front of ACA) takes the second entry from the right', async () => {
		process.env.TRUSTED_PROXY_HOPS = '2';
		assert.equal(await ipFor({ 'x-forwarded-for': 'spoofed, 203.0.113.7, 10.0.0.1' }), '203.0.113.7');
		assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.7' }), '203.0.113.7', 'shorter chain: left-most entry');
	});

	test('TRUSTED_PROXY_HOPS=0 ignores x-forwarded-for entirely, without a warning', async (t) => {
		const warn = t.mock.method(console, 'warn', () => {});
		resetForwardedForWarningForTests();
		process.env.TRUSTED_PROXY_HOPS = '0';
		assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.7' }), 'unknown', 'no socket in app.request');
		assert.equal(warn.mock.callCount(), 0);
	});

	test('unset or invalid trusts no proxy, and warns once when a forwarded header is ignored', async (t) => {
		const warn = t.mock.method(console, 'warn', () => {});
		for (const value of [undefined, 'lots']) {
			resetForwardedForWarningForTests();
			warn.mock.resetCalls();
			if (value === undefined) delete process.env.TRUSTED_PROXY_HOPS;
			else process.env.TRUSTED_PROXY_HOPS = value;
			assert.equal(await ipFor({}), 'unknown');
			assert.equal(warn.mock.callCount(), 0, 'no header, no warning');
			assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.7' }), 'unknown');
			assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.8' }), 'unknown');
			assert.equal(warn.mock.callCount(), 1);
		}
	});

	test('a directly exposed server cannot be made to change its rate-limit key with x-forwarded-for', async () => {
		delete process.env.TRUSTED_PROXY_HOPS;
		resetForwardedForWarningForTests();
		const env = { incoming: { socket: { remoteAddress: '198.51.100.7' } } };
		for (const forged of ['203.0.113.1', '203.0.113.2']) {
			const res = await probe.request('/ip', { headers: { 'x-forwarded-for': forged } }, env);
			assert.equal(await res.text(), '198.51.100.7');
		}
	});

	test('Azure Container Apps (CONTAINER_APP_NAME) defaults to one hop; the variable still wins', async () => {
		delete process.env.TRUSTED_PROXY_HOPS;
		process.env.CONTAINER_APP_NAME = 'ca-sharing';
		try {
			assert.equal(await ipFor({ 'x-forwarded-for': 'spoofed, 203.0.113.7' }), '203.0.113.7');
			process.env.TRUSTED_PROXY_HOPS = '0';
			assert.equal(await ipFor({ 'x-forwarded-for': '203.0.113.7' }), 'unknown');
		} finally {
			delete process.env.CONTAINER_APP_NAME;
		}
	});
});
