/**
 * SS-09 (docs/SECURITY-TESTING.md): error responses and headers must not disclose internals.
 *
 * Forces failures on real HTTP routes and asserts the client sees a generic message while the
 * underlying exception text (a synthetic sentinel standing in for SQLite errors, schema names,
 * stack traces or network details) never reaches the response body or headers. Database
 * failures are injected with temporary SQLite triggers on an isolated temporary database;
 * GitHub is stubbed through globalThis.fetch, so no live network call is made.
 */
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { closeDb, getDb, upsertUser } from '../db.js';
import { OAUTH_STATE_COOKIE } from '../session.js';

const SENTINEL = 'SS09_INTERNAL_SENTINEL';
const KEYS = ['SESSION_SECRET', 'LOCAL_DATA_DIR', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'ALLOWED_GITHUB_ORG', 'ADMIN_GITHUB_LOGINS'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const realConsoleError = console.error;
let dataDir: string;
let app: Hono;

before(async () => {
	for (const k of KEYS) saved[k] = process.env[k];
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-error-disclosure-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.SESSION_SECRET = 'error-disclosure-test-secret-0123456789abcdef';
	// Read when the dashboard module loads, so set before importing the app.
	process.env.GITHUB_CLIENT_ID = 'test-client-id';
	process.env.GITHUB_CLIENT_SECRET = 'test-client-secret';
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.ADMIN_GITHUB_LOGINS;
	const { createApp } = await import('../app.js');
	app = createApp({
		extend: (a) => {
			a.get('/ss09/throw', () => { throw new Error(`${SENTINEL} at /srv/app/dist/secret.js:1:1`); });
		},
	});
	// The server logs the real error by design; keep test output quiet.
	console.error = () => {};
});

afterEach(() => {
	globalThis.fetch = realFetch;
	getDb().exec('DROP TRIGGER IF EXISTS temp.ss09_fail_upload; DROP TRIGGER IF EXISTS temp.ss09_fail_spend; DROP TRIGGER IF EXISTS temp.ss09_fail_user_insert; DROP TRIGGER IF EXISTS temp.ss09_fail_user_update;');
});

after(() => {
	console.error = realConsoleError;
	globalThis.fetch = realFetch;
	closeDb();
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	rmSync(dataDir, { recursive: true, force: true });
});

/** Assert neither the body nor any header carries the sentinel or stack/driver details. */
async function assertNoInternals(res: Response): Promise<string> {
	const body = await res.text();
	for (const marker of [SENTINEL, 'SqliteError', 'SQLITE_', '/srv/app', '    at ']) {
		assert.ok(!body.includes(marker), `response body leaks "${marker}": ${body.slice(0, 300)}`);
	}
	for (const [name, value] of res.headers) {
		assert.ok(!value.includes(SENTINEL), `header ${name} leaks the sentinel`);
	}
	assert.equal(res.headers.get('x-powered-by'), null, 'no X-Powered-By header');
	assert.equal(res.headers.get('server'), null, 'no Server header');
	return body;
}

/** Make the bearer token resolve to a stored user via a stubbed GitHub /user call. */
function stubBearerUser(id: number, login: string): void {
	upsertUser(id, login, login, null);
	globalThis.fetch = async () => Response.json({ id, login, name: login, avatar_url: 'https://example.test/a' });
}

const bearer = (token: string) => ({ Authorization: `Bearer gho_fixture00000000000000000000000000000-${token}`, 'Content-Type': 'application/json' });

/** Start the OAuth flow and return the callback request init carrying the state cookie. */
async function oauthCallbackUrl(): Promise<{ url: string; init: RequestInit }> {
	const start = await app.request('/auth/github');
	const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
	return {
		url: `/auth/github/callback?code=stub&state=${encodeURIComponent(state)}`,
		init: { headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` } },
	};
}

describe('unhandled errors and fallbacks', () => {
	test('an exception thrown by a route returns a generic 500 without message or stack', async () => {
		const res = await app.request('/ss09/throw');
		assert.equal(res.status, 500);
		assert.equal(await assertNoInternals(res), 'Internal Server Error');
	});

	test('unknown paths return a generic JSON 404', async () => {
		const res = await app.request('/ss09/does-not-exist');
		assert.equal(res.status, 404);
		assert.deepEqual(JSON.parse(await assertNoInternals(res)), { error: 'Not found' });
	});

	test('/health and the dashboard carry no server banner headers', async () => {
		await assertNoInternals(await app.request('/health'));
		await assertNoInternals(await app.request('/dashboard'));
	});
});

describe('database failures on API routes', () => {
	test('POST /api/upload reports a failed dataset without the database error', async () => {
		stubBearerUser(990901, 'ss09-uploader');
		getDb().exec(`CREATE TEMP TRIGGER ss09_fail_upload BEFORE INSERT ON usage_uploads BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END;`);
		const { day } = getDb().prepare("SELECT date('now') AS day").get() as { day: string };
		const res = await app.request('/api/upload', {
			method: 'POST',
			headers: bearer('ss09-upload-token'),
			body: JSON.stringify([{ day, model: 'm', workspaceId: 'ws', machineId: 'mc', inputTokens: 1, outputTokens: 1, interactions: 1 }]),
		});
		assert.equal(res.status, 200);
		const json = JSON.parse(await assertNoInternals(res)) as { uploaded: number; errors?: string[] };
		assert.equal(json.uploaded, 0);
		assert.deepEqual(json.errors, ['Dataset "default": could not be stored.']);
	});

	test('POST /api/repos/:owner/:repo/ai-spend returns a generic 500 when storing fails', async () => {
		stubBearerUser(990902, 'ss09-spender');
		getDb().exec(`CREATE TEMP TRIGGER ss09_fail_spend BEFORE INSERT ON repo_ai_spend BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END;`);
		const res = await app.request('/api/repos/octo/repo/ai-spend', {
			method: 'POST',
			headers: bearer('ss09-spend-token'),
			body: JSON.stringify({ period: '2026-11', windowDays: 30, sessions: 1, interactions: 1, tokens: 1 }),
		});
		assert.equal(res.status, 500);
		assert.deepEqual(JSON.parse(await assertNoInternals(res)), { error: 'Could not store report.' });
	});
});

describe('OAuth callback failures', () => {
	test('a network error reaching GitHub for the token is not echoed', async () => {
		const { url, init } = await oauthCallbackUrl();
		globalThis.fetch = async () => { throw new Error(`${SENTINEL} connect ECONNREFUSED 10.0.0.1:443`); };
		const res = await app.request(url, init);
		assert.equal(res.status, 502);
		assert.match(await assertNoInternals(res), /Failed to reach GitHub\. Please try again\./);
	});

	test('a network error fetching the GitHub profile is not echoed', async () => {
		const { url, init } = await oauthCallbackUrl();
		globalThis.fetch = (async (input: string | URL | Request) => {
			const target = String(input instanceof Request ? input.url : input);
			if (target === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_stubbed' });
			throw new Error(`${SENTINEL} getaddrinfo ENOTFOUND api.github.com`);
		}) as typeof fetch;
		const res = await app.request(url, init);
		assert.equal(res.status, 502);
		assert.match(await assertNoInternals(res), /Failed to reach GitHub\. Please try again\./);
	});

	test('a database error while storing the signing-in user is not echoed', async () => {
		const { url, init } = await oauthCallbackUrl();
		getDb().exec(`
			CREATE TEMP TRIGGER ss09_fail_user_insert BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END;
			CREATE TEMP TRIGGER ss09_fail_user_update BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, '${SENTINEL}'); END;
		`);
		globalThis.fetch = (async (input: string | URL | Request) => {
			const target = String(input instanceof Request ? input.url : input);
			if (target === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_stubbed' });
			if (target === 'https://api.github.com/user') return Response.json({ id: 990903, login: 'ss09-signin', name: null, avatar_url: null });
			throw new Error(`Unexpected fetch: ${target}`);
		}) as typeof fetch;
		const res = await app.request(url, init);
		assert.equal(res.status, 500);
		assert.match(await assertNoInternals(res), /Sign-in failed because of a server error/);
	});
});
