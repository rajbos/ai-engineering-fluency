/**
 * SS-13 (docs/SECURITY-TESTING.md): server-side admin authorization for every admin route.
 *
 * One matrix, every admin-only route, every non-admin identity. Hidden links are not access
 * control (sharing-server/AGENTS.md), so each case is a real HTTP request to the mounted app:
 *  - the /admin page and its action forms (set/clear the team budget, send the digest):
 *    anonymous, a tampered cookie, a signed-in member, a member trying to escalate through
 *    query parameters or headers, an admin demoted after their session was issued, a cookie
 *    for a deleted user, and an admin's bearer token without a session;
 *  - the former admin API (PUT/DELETE /api/team/budget, /api/admin/*): refused for every
 *    caller, an admin's GitHub token, upload token or session cookie included.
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
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
import { createUploadToken } from '../uploadTokens.js';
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
	method: 'GET' | 'PUT' | 'PATCH' | 'DELETE' | 'POST';
	/** The route pattern as Hono registers it (used by the completeness guard). */
	pattern: string;
	/** A concrete request path. */
	path: string;
	/** Form fields for an admin form post. */
	form?: Record<string, string>;
	/**
	 * `page`: the /admin HTML page (redirects when denied); `form`: an /admin action form
	 * (session + CSRF + admin role); `removed`: the former bearer admin API, refused for all.
	 */
	kind: 'page' | 'form' | 'removed';
}

const ADMIN_ROUTES: AdminRoute[] = [
	{ method: 'GET', pattern: '/admin', path: '/admin', kind: 'page' },
	{ method: 'POST', pattern: '/admin/team-budget', path: '/admin/team-budget', form: { kind: 'tokens', limit: '1', monthKey }, kind: 'form' },
	{ method: 'POST', pattern: '/admin/team-budget/clear', path: '/admin/team-budget/clear', form: { kind: 'tokens', monthKey }, kind: 'form' },
	{ method: 'POST', pattern: '/admin/digest/send', path: '/admin/digest/send', form: {}, kind: 'form' },
	{ method: 'PUT', pattern: '/api/team/budget', path: '/api/team/budget', kind: 'removed' },
	{ method: 'DELETE', pattern: '/api/team/budget', path: '/api/team/budget?kind=tokens', kind: 'removed' },
	{ method: 'GET', pattern: '/api/admin/*', path: `/api/admin/budget/members?monthKey=${monthKey}`, kind: 'removed' },
	{ method: 'POST', pattern: '/api/admin/*', path: '/api/admin/digest/send', kind: 'removed' },
	{ method: 'PUT', pattern: '/api/admin/*', path: '/api/admin/budget', kind: 'removed' },
	{ method: 'PATCH', pattern: '/api/admin/*', path: '/api/admin/budget', kind: 'removed' },
	{ method: 'DELETE', pattern: '/api/admin/*', path: '/api/admin/budget', kind: 'removed' },
];

function routeKey(r: { method: string; pattern: string }): string {
	return `${r.method} ${r.pattern}`;
}

function sessionFor(userId: number): string {
	return encodeSession(makeClaims(userId));
}

function cookieFor(userId: number): string {
	return `${COOKIE_NAME}=${sessionFor(userId)}`;
}

/** A validly signed cookie whose payload was then swapped for another user's: must fail signature check. */
function tamperedCookieFor(userId: number): string {
	const [, signature] = sessionFor(member.id).split('.');
	const forgedPayload = Buffer.from(JSON.stringify(makeClaims(userId))).toString('base64url');
	return `${COOKIE_NAME}=${forgedPayload}.${signature}`;
}

/** Headers for `userId`'s signed-in browser, plus the CSRF field its form would carry. */
function browser(userId: number): { headers: Record<string, string>; csrf: string } {
	const session = sessionFor(userId);
	return { headers: { Cookie: `${COOKIE_NAME}=${session}` }, csrf: csrfTokenForSession(session) };
}

function uploadTokenFor(user: UserRow): string {
	const created = createUploadToken(user.id, 'ss13', null);
	if ('error' in created) throw new Error(created.error);
	return created.token;
}

/**
 * Sends `route`. Form routes post url-encoded same-origin bodies; `csrf` (when given) is
 * added as the form's CSRF field, as the /admin page would.
 */
async function send(route: AdminRoute, headers: Record<string, string>, pathSuffix = '', csrf?: string): Promise<Response> {
	const h: Record<string, string> = { ...headers };
	let body: string | undefined;
	if (route.kind === 'form') {
		const form = new URLSearchParams(route.form);
		if (csrf !== undefined) form.set('csrf', csrf);
		body = form.toString();
		h['Content-Type'] = 'application/x-www-form-urlencoded';
		h['Sec-Fetch-Site'] ??= 'same-origin';
	} else if (route.method !== 'GET' && route.method !== 'DELETE') {
		body = JSON.stringify({ kind: 'tokens', limit: 1 });
		h['Content-Type'] = 'application/json';
	}
	const sep = route.path.includes('?') ? '&' : '?';
	return app.request(pathSuffix ? `${route.path}${sep}${pathSuffix}` : route.path, { method: route.method, headers: h, body });
}

function sideEffectSnapshot(): string {
	return JSON.stringify({
		budget: computeTeamBudgetStatus(monthKey).budget,
		audit: getRecentAuditLog(1000).filter(a => a.action !== 'upload-token.create').length,
		digest: getDb().prepare('SELECT * FROM digest_state').all(),
		webhookCalls,
	});
}

/** A denial: the expected status, no admin-only data in the body, and no side effect. */
async function assertDenied(route: AdminRoute, label: string, request: () => Promise<Response>): Promise<void> {
	const before = sideEffectSnapshot();
	const res = await request();
	const text = await res.text();
	if (route.kind === 'page') {
		assert.equal(res.status, 302, `${label}: ${routeKey(route)} must redirect`);
		assert.equal(res.headers.get('location'), '/dashboard', `${label}: ${routeKey(route)} redirect target`);
	} else if (route.kind === 'removed') {
		assert.equal(res.status, 403, `${label}: ${routeKey(route)} returned ${res.status}`);
		assert.equal((JSON.parse(text) as { code?: string }).code, 'admin_dashboard_only', `${label}: ${routeKey(route)} refusal code`);
	} else {
		assert.ok(res.status === 401 || res.status === 403, `${label}: ${routeKey(route)} returned ${res.status}`);
	}
	assert.equal(res.headers.get('cache-control'), 'private, no-store', `${label}: ${routeKey(route)} cache header`);
	for (const sentinel of [PEER_LOGIN, PEER_NAME, 'admin-budget-members']) {
		assert.ok(!text.includes(sentinel), `${label}: ${routeKey(route)} leaked ${sentinel}`);
	}
	assert.equal(sideEffectSnapshot(), before, `${label}: ${routeKey(route)} must not change state`);
}

/** Headers (and CSRF field) for `user` on `route`: a browser session for page/form routes, a bearer token for the API. */
function credentialsFor(route: AdminRoute, user: UserRow): { headers: Record<string, string>; csrf?: string } {
	return route.kind === 'removed' ? { headers: { Authorization: `Bearer ${tokenFor(user)}` } } : browser(user.id);
}

describe('SS-13: admin route matrix', () => {
	test('every route the app registers under an admin path is in the matrix', () => {
		const covered = new Set(ADMIN_ROUTES.map(routeKey));
		const registered = new Set(
			app.routes
				.filter(r => r.method !== 'ALL' && (/(^|\/)admin(\/|$)/.test(r.path) || (r.path === '/api/team/budget' && r.method !== 'GET')))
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
				const headers: Record<string, string> = route.kind === 'removed'
					? { Authorization: 'Bearer gho_fixture00000000000000000000000000000-tok-ss13-not-a-real-token' }
					: { Cookie: tamperedCookieFor(admin.id) };
				await assertDenied(route, 'invalid credential', () => send(route, headers, '', csrfTokenForSession(sessionFor(admin.id))));
			});

			test('rejects a signed-in non-admin, including escalation via query or headers', async () => {
				const { headers, csrf } = credentialsFor(route, member);
				await assertDenied(route, 'member', () => send(route, headers, '', csrf));
				await assertDenied(route, 'member + escalation params', () => send(
					route,
					{ ...headers, 'X-Admin': '1', 'X-Is-Admin': 'true', 'X-Forwarded-User': admin.github_login },
					`admin=1&is_admin=1&isAdmin=true&role=admin&userId=${admin.id}&sub=${admin.id}`,
					csrf,
				));
			});

			if (route.kind === 'removed') {
				test("refuses an admin's GitHub token, upload token and session cookie alike", async () => {
					await assertDenied(route, 'admin GitHub token', () => send(route, { Authorization: `Bearer ${tokenFor(admin)}` }));
					await assertDenied(route, 'admin upload token', () => send(route, { Authorization: `Bearer ${uploadTokenFor(admin)}` }));
					await assertDenied(route, 'admin cookie on API', () => send(route, { Cookie: cookieFor(admin.id) }));
				});
			} else {
				test('rejects a valid session cookie for a deleted user', async () => {
					await assertDenied(route, 'deleted user', () => send(route, { Cookie: cookieFor(999_999_999) }, '', csrfTokenForSession(sessionFor(999_999_999))));
				});
				test("does not accept an admin's bearer token in place of a session", async () => {
					await assertDenied(route, 'admin GitHub token', () => send(route, { Authorization: `Bearer ${tokenFor(admin)}` }));
					await assertDenied(route, 'admin upload token', () => send(route, { Authorization: `Bearer ${uploadTokenFor(admin)}` }));
				});
			}
			if (route.kind === 'form') {
				test("refuses an admin's post without a valid CSRF token or from another site", async () => {
					const { headers, csrf } = browser(admin.id);
					await assertDenied(route, 'missing CSRF', () => send(route, headers));
					await assertDenied(route, 'forged CSRF', () => send(route, headers, '', 'forged'));
					await assertDenied(route, "another session's CSRF", () => send(route, headers, '', csrfTokenForSession(sessionFor(member.id))));
					await assertDenied(route, 'cross-site', () => send(route, { ...headers, 'Sec-Fetch-Site': 'cross-site' }, '', csrf));
					await assertDenied(route, 'foreign Origin', () => send(route, { ...headers, Origin: 'https://attacker.example' }, '', csrf));
				});
			}
		});
	}

	test('a demoted admin loses access at once, with a session issued while still an admin', async () => {
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(demoted.id);
		const session = browser(demoted.id);
		const githubToken = tokenFor(demoted);
		// Prime the bearer-token cache while still an admin.
		const primed = await app.request('/api/me', { headers: { Authorization: `Bearer ${githubToken}` } });
		assert.equal(primed.status, 200);
		await primed.text();

		getDb().prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(demoted.id);
		try {
			for (const route of ADMIN_ROUTES) {
				const headers = route.kind === 'removed' ? { Authorization: `Bearer ${githubToken}` } : session.headers;
				await assertDenied(route, 'demoted admin', () => send(route, headers, '', session.csrf));
			}
		} finally {
			getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(demoted.id);
		}
	});

	test('a revoked session (signed out everywhere) reaches neither the page nor any form', async () => {
		const revokedAt = (getDb().prepare('SELECT session_epoch FROM users WHERE id = ?').get(demoted.id) as { session_epoch: number }).session_epoch;
		const session = browser(demoted.id); // issued at epoch 0, valid until the epoch moves on
		getDb().prepare('UPDATE users SET session_epoch = ? WHERE id = ?').run(revokedAt + 1, demoted.id);
		try {
			for (const route of ADMIN_ROUTES.filter(r => r.kind !== 'removed')) {
				await assertDenied(route, 'revoked session', () => send(route, session.headers, '', session.csrf));
			}
		} finally {
			getDb().prepare('UPDATE users SET session_epoch = ? WHERE id = ?').run(revokedAt, demoted.id);
		}
	});

	test('positive control: an admin reaches the page and every form, so the denial assertions are meaningful', async () => {
		const byKey = new Map(ADMIN_ROUTES.map(r => [routeKey(r), r]));
		const get = (key: string): AdminRoute => byKey.get(key)!;
		const { headers, csrf } = browser(admin.id);

		const page = await send(get('GET /admin'), headers);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.ok(html.includes(PEER_LOGIN), '/admin shows the named per-member detail to admins');
		assert.ok(html.includes('admin-budget-members'), '/admin renders the per-member budget table to admins');

		const auditBefore = getRecentAuditLog(1000).length;
		const set = await send(get('POST /admin/team-budget'), headers, '', csrf);
		assert.equal(set.status, 200);
		await set.text();
		assert.equal(computeTeamBudgetStatus(monthKey).budget?.limit, 1);
		const clear = await send(get('POST /admin/team-budget/clear'), headers, '', csrf);
		assert.equal(clear.status, 200);
		await clear.text();
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null);
		assert.equal(getRecentAuditLog(1000).length, auditBefore + 2, 'admin writes are audited');

		const callsBefore = webhookCalls;
		const digest = await send(get('POST /admin/digest/send'), headers, '', csrf);
		assert.equal(digest.status, 200);
		await digest.text();
		assert.equal(webhookCalls, callsBefore + 1, 'admin digest send reaches the webhook');
		setTeamBudget(admin.github_login, { kind: 'tokens', limit: 10_000 });
	});
});
