/**
 * SS-13 (docs/SECURITY-TESTING.md): server-side admin authorization for every admin route.
 *
 * One matrix, every admin-only route, every non-admin identity. Hidden links are not access
 * control (sharing-server/AGENTS.md), so each case is a real HTTP request to the mounted app:
 *  - anonymous, an invalid bearer token / tampered cookie, a signed-in member, a member
 *    trying to escalate through query parameters or headers, an admin who was demoted
 *    after their credential was issued (and cached), and a cookie for a deleted user;
 *  - an admin's session cookie on the bearer-only admin API (no cookie auth there).
 * Every denial must carry no admin-only data (seeded sentinels) and cause no side effect
 * (team budget, audit log, digest webhook and digest state all unchanged). An admin
 * positive control proves the sentinels and side effects are reachable, so the denial
 * assertions are meaningful. A completeness guard fails when an `admin` route is added to
 * the app without being added to this matrix.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, getRecentAuditLog, upsertUpload, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { currentUtcPeriod } from '../validation/aiSpendSchema.js';
import { computeTeamBudgetStatus, setTeamBudget } from '../teamBudget.js';

const PEER_LOGIN = 'SS13_ADMIN_ONLY_PEER_LOGIN';
const PEER_NAME = 'SS13_ADMIN_ONLY_PEER_NAME';
const WEBHOOK_URL = 'https://hooks.example.test/ss13-admin-authz-webhook';

// ── fetch mock: GitHub /user resolves test tokens; the digest webhook is recorded ─────

const realFetch = globalThis.fetch;
const tokenUsers = new Map<string, { id: number; login: string }>();
let tokenSeq = 0;
let webhookCalls = 0;

function tokenFor(user: UserRow): string {
	const token = `gho_fixture00000000000000000000000000000-tok-ss13-${user.github_login}-${tokenSeq++}`;
	tokenUsers.set(token, { id: user.github_id, login: user.github_login });
	return token;
}

function installFetchMock(): void {
	globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
		const url = String(input);
		if (url === 'https://api.github.com/user') {
			const u = tokenUsers.get((init?.headers?.['Authorization'] ?? '').replace(/^Bearer /, ''));
			if (!u) {
				return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) } as unknown as Response;
			}
			return {
				ok: true, status: 200,
				json: async () => ({ id: u.id, login: u.login, name: `${u.login} name`, avatar_url: 'https://example.test/a.png' }),
			} as unknown as Response;
		}
		if (url === WEBHOOK_URL) {
			webhookCalls++;
			return new Response('ok', { status: 200 });
		}
		throw new Error(`Unexpected network request: ${url}`);
	}) as typeof fetch;
}

// ── suite setup ────────────────────────────────────────────────────────────────

const app = createApp();
const monthKey = currentUtcPeriod();
let dataDir: string;
let admin: UserRow;
let member: UserRow;
let demoted: UserRow;
const originalWebhook = process.env.DIGEST_WEBHOOK_URL;

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-admin-authz-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.DIGEST_WEBHOOK_URL = WEBHOOK_URL;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.ADMIN_GITHUB_LOGINS;
	installFetchMock();

	admin = upsertUser(950001, 'ss13-admin', 'Admin Name', null);
	member = upsertUser(950002, 'ss13-member', 'Member Name', null);
	demoted = upsertUser(950003, 'ss13-demoted', 'Demoted Name', null);
	const peer = upsertUser(950004, PEER_LOGIN, PEER_NAME, null);
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id IN (?, ?)').run(admin.id, demoted.id);

	// Today's upload: inside /admin's 30-day window and the current budget month, so the peer
	// login shows up in the admin tables, breakdown and per-member budget proximity.
	upsertUpload(peer.id, {
		day: new Date().toISOString().slice(0, 10), model: 'ss13-model', workspaceId: 'ss13-ws', machineId: 'ss13-machine',
		inputTokens: 4000, outputTokens: 1000, interactions: 7, estimatedCostUsd: 2,
	});
	setTeamBudget(admin.github_login, { kind: 'tokens', limit: 10_000 });
});

after(() => {
	globalThis.fetch = realFetch;
	if (originalWebhook === undefined) delete process.env.DIGEST_WEBHOOK_URL;
	else process.env.DIGEST_WEBHOOK_URL = originalWebhook;
	closeDb();
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

// ── the admin route matrix ─────────────────────────────────────────────────────

interface AdminRoute {
	method: 'GET' | 'PUT' | 'DELETE' | 'POST';
	/** The route pattern as Hono registers it (used by the completeness guard). */
	pattern: string;
	/** A concrete request path. */
	path: string;
	body?: unknown;
	/** `cookie`: the /admin HTML page; `bearer`: the admin API. */
	auth: 'cookie' | 'bearer';
}

const ADMIN_ROUTES: AdminRoute[] = [
	{ method: 'GET', pattern: '/admin', path: '/admin', auth: 'cookie' },
	{ method: 'GET', pattern: '/api/admin/budget/members', path: `/api/admin/budget/members?monthKey=${monthKey}`, auth: 'bearer' },
	{ method: 'POST', pattern: '/api/admin/digest/send', path: '/api/admin/digest/send', auth: 'bearer' },
	{ method: 'PUT', pattern: '/api/team/budget', path: '/api/team/budget', body: { kind: 'tokens', limit: 1 }, auth: 'bearer' },
	{ method: 'DELETE', pattern: '/api/team/budget', path: '/api/team/budget?kind=tokens', auth: 'bearer' },
];

function routeKey(r: { method: string; pattern: string }): string {
	return `${r.method} ${r.pattern}`;
}

function cookieFor(userId: number): string {
	return `${COOKIE_NAME}=${encodeSession(makeClaims(userId))}`;
}

/** A validly signed cookie whose payload was then swapped for another user's: must fail signature check. */
function tamperedCookieFor(userId: number): string {
	const [, signature] = encodeSession(makeClaims(member.id)).split('.');
	const forgedPayload = Buffer.from(JSON.stringify(makeClaims(userId))).toString('base64url');
	return `${COOKIE_NAME}=${forgedPayload}.${signature}`;
}

async function send(route: AdminRoute, headers: Record<string, string>, pathSuffix = ''): Promise<Response> {
	const h = { ...headers };
	if (route.body !== undefined) h['Content-Type'] = 'application/json';
	const sep = route.path.includes('?') ? '&' : '?';
	return app.request(pathSuffix ? `${route.path}${sep}${pathSuffix}` : route.path, {
		method: route.method,
		headers: h,
		body: route.body !== undefined ? JSON.stringify(route.body) : undefined,
	});
}

function sideEffectSnapshot(): string {
	return JSON.stringify({
		budget: computeTeamBudgetStatus(monthKey).budget,
		audit: getRecentAuditLog(1000).length,
		digest: getDb().prepare('SELECT * FROM digest_state').all(),
		webhookCalls,
	});
}

/** A denial: the expected status, no admin-only data in the body, and no side effect. */
async function assertDenied(route: AdminRoute, label: string, request: () => Promise<Response>): Promise<void> {
	const before = sideEffectSnapshot();
	const res = await request();
	const text = await res.text();
	if (route.auth === 'cookie') {
		assert.equal(res.status, 302, `${label}: ${routeKey(route)} must redirect`);
		assert.equal(res.headers.get('location'), '/dashboard', `${label}: ${routeKey(route)} redirect target`);
	} else {
		assert.ok(res.status === 401 || res.status === 403, `${label}: ${routeKey(route)} returned ${res.status}`);
	}
	for (const sentinel of [PEER_LOGIN, PEER_NAME, 'admin-budget-members']) {
		assert.ok(!text.includes(sentinel), `${label}: ${routeKey(route)} leaked ${sentinel}`);
	}
	assert.equal(sideEffectSnapshot(), before, `${label}: ${routeKey(route)} must not change state`);
}

describe('SS-13: admin route matrix', () => {
	test('every route the app registers under an admin path is in the matrix', () => {
		const covered = new Set(ADMIN_ROUTES.map(routeKey));
		const registered = new Set(
			app.routes
				.filter(r => r.method !== 'ALL' && /(^|\/)admin(\/|$)/.test(r.path))
				.map(r => routeKey({ method: r.method, pattern: r.path })),
		);
		assert.ok(registered.size >= 3, 'expected the built-in admin routes to be registered');
		for (const key of registered) {
			assert.ok(covered.has(key), `${key} is an admin route missing from the SS-13 matrix`);
		}
		for (const r of ADMIN_ROUTES) {
			assert.ok(app.routes.some(a => a.method === r.method && a.path === r.pattern), `${routeKey(r)} is not registered`);
		}
	});

	for (const route of ADMIN_ROUTES) {
		describe(routeKey(route), () => {
			test('rejects anonymous requests', async () => {
				await assertDenied(route, 'anonymous', () => send(route, {}));
			});

			test('rejects an invalid credential', async () => {
				const headers: Record<string, string> = route.auth === 'cookie'
					? { Cookie: tamperedCookieFor(admin.id) }
					: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-tok-ss13-not-a-real-token' };
				await assertDenied(route, 'invalid credential', () => send(route, headers));
			});

			test('rejects a signed-in non-admin, including escalation via query or headers', async () => {
				const headers: Record<string, string> = route.auth === 'cookie'
					? { Cookie: cookieFor(member.id) }
					: { Authorization: `Bearer ${tokenFor(member)}` };
				await assertDenied(route, 'member', () => send(route, headers));
				await assertDenied(route, 'member + escalation params', () => send(
					route,
					{ ...headers, 'X-Admin': '1', 'X-Is-Admin': 'true', 'X-Forwarded-User': admin.github_login },
					`admin=1&is_admin=1&isAdmin=true&role=admin&userId=${admin.id}&sub=${admin.id}`,
				));
			});

			if (route.auth === 'cookie') {
				test('rejects a valid session cookie for a deleted user', async () => {
					await assertDenied(route, 'deleted user', () => send(route, { Cookie: cookieFor(999_999_999) }));
				});
			} else {
				test('does not accept an admin session cookie in place of a bearer token', async () => {
					await assertDenied(route, 'admin cookie on API', () => send(route, { Cookie: cookieFor(admin.id) }));
				});
			}
		});
	}

	test('a demoted admin loses access at once, even with a cached bearer token', async () => {
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(demoted.id);
		const token = tokenFor(demoted);
		// Prime the bearer-token cache while still an admin.
		const primed = await app.request(`/api/admin/budget/members?monthKey=${monthKey}`, { headers: { Authorization: `Bearer ${token}` } });
		assert.equal(primed.status, 200);
		await primed.text();

		getDb().prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(demoted.id);
		try {
			for (const route of ADMIN_ROUTES) {
				const headers: Record<string, string> = route.auth === 'cookie'
					? { Cookie: cookieFor(demoted.id) }
					: { Authorization: `Bearer ${token}` };
				await assertDenied(route, 'demoted admin', () => send(route, headers));
			}
		} finally {
			getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(demoted.id);
		}
	});

	test('positive control: an admin reaches every route, so the denial assertions are meaningful', async () => {
		const adminHeaders = (route: AdminRoute): Record<string, string> => route.auth === 'cookie'
			? { Cookie: cookieFor(admin.id) }
			: { Authorization: `Bearer ${tokenFor(admin)}` };
		const byKey = new Map(ADMIN_ROUTES.map(r => [routeKey(r), r]));
		const get = (key: string): AdminRoute => byKey.get(key)!;

		const page = await send(get('GET /admin'), adminHeaders(get('GET /admin')));
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.ok(html.includes(PEER_LOGIN), '/admin shows the named per-member detail to admins');
		assert.ok(html.includes('admin-budget-members'), '/admin renders the per-member budget table to admins');

		const members = await send(get('GET /api/admin/budget/members'), adminHeaders(get('GET /api/admin/budget/members')));
		assert.equal(members.status, 200);
		assert.ok((await members.text()).includes(PEER_LOGIN));

		const auditBefore = getRecentAuditLog(1000).length;
		const put = await send(get('PUT /api/team/budget'), adminHeaders(get('PUT /api/team/budget')));
		assert.equal(put.status, 200);
		await put.text();
		assert.equal(computeTeamBudgetStatus(monthKey).budget?.limit, 1);
		const del = await send(get('DELETE /api/team/budget'), adminHeaders(get('DELETE /api/team/budget')));
		assert.equal(del.status, 200);
		await del.text();
		assert.equal(getRecentAuditLog(1000).length, auditBefore + 2, 'admin writes are audited');

		const callsBefore = webhookCalls;
		const digest = await send(get('POST /api/admin/digest/send'), adminHeaders(get('POST /api/admin/digest/send')));
		assert.equal(digest.status, 200);
		await digest.text();
		assert.equal(webhookCalls, callsBefore + 1, 'admin digest send reaches the webhook');
	});
});
