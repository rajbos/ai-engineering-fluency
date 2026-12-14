/**
 * SS-03 (docs/SECURITY-TESTING.md): state-changing routes must not accept cross-site requests.
 *
 * The server's CSRF defence:
 *  - every `/api` non-GET route authenticates with an `Authorization: Bearer` header, which a
 *    browser never attaches on its own to a cross-site form post, image or fetch (401);
 *  - the dashboard session cookie authenticates GET pages, which are read-only, and the
 *    upload-token forms (`/dashboard/upload-tokens…`), which refuse a cross-site request
 *    (Sec-Fetch-Site / Origin) and any post without the per-session CSRF token (403);
 *  - no CORS headers are sent, so a cross-site page cannot read a response or pre-flight a
 *    credentialed request.
 *
 * These tests pin all of that. Routes are enumerated from the real app, so a route added later
 * is covered automatically: a cookie-authenticated POST that accepts a forged request, or a GET
 * page that writes to the database, fails here.
 *
 * Isolated temporary SQLite database, synthetic users, network stubbed to fail (no GitHub).
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { closeDb, getDb, upsertTeamBudget, upsertUpload, upsertUser } from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';

const KEYS = ['LOCAL_DATA_DIR', 'ADMIN_GITHUB_LOGINS', 'ALLOWED_GITHUB_ORG', 'GITHUB_CLIENT_ID', 'DIGEST_WEBHOOK_URL'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const ATTACKER_ORIGIN = 'https://attacker.example';
const ADMIN_LOGIN = 'csrf-admin';
let dataDir: string;
let app: Hono;
let adminCookie: string;
let fetchCalls: string[] = [];
let requestCounter = 0;

/** Every row of every table, so any write (insert, update or delete) shows as a difference. */
function snapshotDb(): Record<string, unknown[]> {
	const db = getDb();
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
		.all() as unknown as Array<{ name: string }>;
	return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

/** Distinct concrete routes for the given methods, with path params and wildcards filled in. */
function routesFor(predicate: (method: string) => boolean): Array<{ method: string; path: string }> {
	const seen = new Map<string, { method: string; path: string }>();
	for (const r of app.routes) {
		if (!predicate(r.method)) continue;
		const path = r.path.replace(/:[A-Za-z_]+/g, 'csrf-param').replace(/\*/g, 'csrf-wild');
		seen.set(`${r.method} ${path}`, { method: r.method, path });
	}
	return [...seen.values()];
}

/**
 * Headers a browser sends when an attacker's page submits to this server: the victim's session
 * cookie (SameSite=Lax would drop it on a cross-site POST, but assume a browser or proxy that
 * leaks it), a foreign Origin/Referer, and a fetch-metadata cross-site marker. No Authorization
 * header: a cross-site page cannot make the browser add one. A fresh client IP per request keeps
 * the IP rate limit out of the result.
 */
function crossSiteHeaders(contentType?: string): Record<string, string> {
	return {
		Cookie: `${COOKIE_NAME}=${adminCookie}`,
		Origin: ATTACKER_ORIGIN,
		Referer: `${ATTACKER_ORIGIN}/csrf.html`,
		'Sec-Fetch-Site': 'cross-site',
		'X-Forwarded-For': `203.0.113.${++requestCounter % 250}`,
		...(contentType ? { 'Content-Type': contentType } : {}),
	};
}

/** Simple-request bodies (no CORS pre-flight) an HTML form or `fetch(…, {mode:'no-cors'})` can send. */
const FORGED_BODIES: Array<{ label: string; contentType: string; body: string }> = [
	{ label: 'form-urlencoded', contentType: 'application/x-www-form-urlencoded', body: 'kind=tokens&limit=1&monthKey=2026-03' },
	{ label: 'text/plain JSON', contentType: 'text/plain', body: JSON.stringify({ kind: 'tokens', limit: 1, monthKey: '2026-03', days: [] }) },
];

function assertNoCors(res: Response, label: string): void {
	for (const [name] of res.headers) {
		assert.ok(!name.toLowerCase().startsWith('access-control-'), `${label}: unexpected CORS header ${name}`);
	}
}

before(async () => {
	for (const k of KEYS) saved[k] = process.env[k];
	dataDir = mkdtempSync(join(process.cwd(), '.csrf-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.ADMIN_GITHUB_LOGINS = ADMIN_LOGIN;
	// A configured webhook would make an accepted digest send call fetch, which is recorded below.
	process.env.DIGEST_WEBHOOK_URL = 'https://hooks.example.test/csrf';
	delete process.env.ALLOWED_GITHUB_ORG;
	// Read when the dashboard module loads: lets /auth/github answer with its redirect, not 503.
	process.env.GITHUB_CLIENT_ID = 'csrf-test-client-id';
	globalThis.fetch = (async (input: string | URL | Request) => {
		fetchCalls.push(String(input instanceof Request ? input.url : input));
		throw new Error('Unexpected network request');
	}) as typeof fetch;

	const { createApp } = await import('../app.js');
	app = createApp();

	// Seed state each forged route could change: an admin (the most valuable victim), a member,
	// uploads, and a budget that the /admin clear form would remove.
	const admin = upsertUser(931001, ADMIN_LOGIN, 'CSRF Admin', null);
	const member = upsertUser(931002, 'csrf-member', 'CSRF Member', null);
	assert.equal(admin.is_admin, 1, 'fixture admin must be an admin');
	for (const user of [admin, member]) {
		upsertUpload(user.id, {
			day: '2026-03-01', model: 'csrf-model', workspaceId: 'ws', machineId: 'm',
			editor: 'vscode', datasetId: 'ds', inputTokens: 10, outputTokens: 5, interactions: 1,
		});
	}
	upsertTeamBudget('2026-03', 'tokens', 1000, 80, 100, ADMIN_LOGIN);
	adminCookie = encodeSession(makeClaims(admin.id));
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

describe('SS-03: cross-site requests cannot change server state', () => {
	test('control: the forged requests carry a valid admin session cookie', async () => {
		// Without this, every rejection below could just mean "bad cookie".
		const res = await app.request('/admin', { headers: crossSiteHeaders() });
		assert.equal(res.status, 200);
		assert.match(await res.text(), new RegExp(ADMIN_LOGIN));
	});

	test('route enumeration finds the known state-changing routes', () => {
		const found = routesFor(m => m !== 'GET' && m !== 'ALL').map(r => `${r.method} ${r.path}`);
		for (const expected of [
			'POST /api/upload',
			'POST /api/fluency-score',
			'POST /api/repos/csrf-param/csrf-param/ai-spend',
			'PUT /api/team/budget',
			'DELETE /api/team/budget',
			'POST /api/admin/csrf-wild',
			'POST /admin/team-budget',
			'POST /admin/team-budget/clear',
			'POST /admin/digest/send',
			'POST /dashboard/upload-tokens',
			'POST /dashboard/upload-tokens/csrf-param/revoke',
		]) {
			assert.ok(found.includes(expected), `expected ${expected} in ${JSON.stringify(found)}`);
		}
	});

	test('every non-GET route rejects a cookie-authenticated cross-site request without side effects', async () => {
		const routes = routesFor(m => m !== 'GET' && m !== 'ALL');
		assert.ok(routes.length > 0);
		for (const { method, path } of routes) {
			for (const { label, contentType, body } of FORGED_BODIES) {
				const name = `${method} ${path} (${label})`;
				const before = snapshotDb();
				fetchCalls = [];
				// Query params too, for routes that read them instead of a body.
				const res = await app.request(`${path}?kind=tokens&monthKey=2026-03`, {
					method,
					headers: crossSiteHeaders(contentType),
					body: method === 'DELETE' ? undefined : body,
				});
				// /api routes have no bearer token (401), and the former admin API refuses everyone
				// (403); the cookie-authenticated dashboard and /admin forms refuse the cross-site
				// request before reading the body (403).
				const removedAdminApi = path === '/api/team/budget' || path.startsWith('/api/admin/');
				const expected = path.startsWith('/dashboard/') || path.startsWith('/admin/') || removedAdminApi ? 403 : 401;
				assert.equal(res.status, expected, `${name}: expected ${expected}, got ${res.status}`);
				assert.deepEqual(res.headers.getSetCookie(), [], `${name}: must not set cookies`);
				assertNoCors(res, name);
				assert.deepEqual(fetchCalls, [], `${name}: must not reach the network`);
				assert.deepEqual(snapshotDb(), before, `${name}: database changed`);
			}
		}
	});

	test('a cross-site CORS pre-flight to a state-changing route is not granted', async () => {
		for (const { method, path } of routesFor(m => m !== 'GET' && m !== 'ALL')) {
			const res = await app.request(path, {
				method: 'OPTIONS',
				headers: {
					Origin: ATTACKER_ORIGIN,
					'Access-Control-Request-Method': method,
					'Access-Control-Request-Headers': 'authorization, content-type',
				},
			});
			assertNoCors(res, `OPTIONS ${path}`);
		}
	});

	test('cookie-authenticated GET routes are read-only, even for an admin with hostile query params', async () => {
		const gets = routesFor(m => m === 'GET');
		assert.ok(gets.some(r => r.path === '/admin'), 'enumeration must include the admin page');
		for (const { path } of gets) {
			const before = snapshotDb();
			fetchCalls = [];
			const hostileQuery = '?days=90&kind=tokens&monthKey=2026-03&limit=1&delete=1&action=send&code=x&state=x';
			const res = await app.request(`${path}${hostileQuery}`, { headers: crossSiteHeaders() });
			assert.ok(res.status < 500, `GET ${path}: unexpected ${res.status}`);
			assertNoCors(res, `GET ${path}`);
			assert.deepEqual(fetchCalls, [], `GET ${path}: must not reach the network`);
			assert.deepEqual(snapshotDb(), before, `GET ${path}: database changed`);
		}
	});

	test('cross-site logout only clears the browser cookie, never server state', async () => {
		// Logout is a GET, and SameSite=Lax sends the cookie on a top-level cross-site navigation,
		// so a foreign page can sign a user out. Server-side revocation (SS-01) runs only for a
		// same-origin or user-typed navigation, so here the only effect is that one browser's
		// cookie is cleared. Accepted (nuisance, no data change).
		const before = snapshotDb();
		const res = await app.request('/auth/logout', { headers: crossSiteHeaders() });
		assert.equal(res.status, 302);
		const cleared = res.headers.getSetCookie().find(h => h.startsWith(`${COOKIE_NAME}=`));
		assert.ok(cleared && /Max-Age=0/i.test(cleared), 'logout clears the session cookie');
		assert.deepEqual(snapshotDb(), before, 'logout must not change the database');
	});
});
