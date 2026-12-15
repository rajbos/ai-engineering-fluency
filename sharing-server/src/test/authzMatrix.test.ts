/**
 * SS-06 authorization matrix (docs/SECURITY-TESTING.md): every registered route is exercised as
 * anonymous, user A, user B and admin, and every member route is probed for IDOR — user A adding
 * user B's id or login as a query parameter, header or body field must not change what A gets or
 * touch B's rows.
 *
 * The route inventory below is checked against the app's own route table, so a new route fails
 * this suite until it is classified here (and so covered by the matrix).
 *
 * Isolated temp SQLite and a mocked GitHub /user endpoint only: no live GitHub, no production data.
 */
import { after, before, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { createUploadToken } from '../uploadTokens.js';
import {
	closeDb, getDb, getRepoAiSpendForUser, getUploadsForUser, getUserFluencyScore,
	upsertRepoAiSpend, upsertUpload, upsertUser, upsertUserFluencyScore, type UserRow,
} from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
import { currentUtcPeriod } from '../validation/aiSpendSchema.js';

type Access = 'public' | 'auth-flow' | 'member' | 'member-write' | 'member-form' | 'admin' | 'admin-form' | 'removed';
type Surface = 'api' | 'html';

interface RouteSpec {
	access: Access;
	surface: Surface;
	/** Concrete path to request (path parameters filled in). */
	path: string;
}

/**
 * Every route the app registers, keyed `METHOD /pattern`. `member` routes may return only the
 * caller's own data plus the identity-free team projection; `member-form` routes are the
 * cookie-authenticated, CSRF-protected dashboard forms that act only on the caller's own rows
 * (covered in depth by uploadTokens.test.ts); `admin` routes are server-side gated;
 * `admin-form` routes are the /admin action forms (session + CSRF + admin role, covered in
 * depth by adminAuthz.test.ts); `removed` routes are the former bearer admin API, which
 * refuses every caller with 403.
 * The authentication flow itself (OAuth state, callback, logout) is SS-01's scope.
 */
const ROUTES: Record<string, RouteSpec> = {
	'GET /icon.png':                             { access: 'public', surface: 'html', path: '/icon.png' },
	'GET /health':                               { access: 'public', surface: 'api', path: '/health' },
	'GET /':                                     { access: 'public', surface: 'html', path: '/' },
	'GET /auth/github':                          { access: 'auth-flow', surface: 'html', path: '/auth/github' },
	'GET /auth/github/callback':                 { access: 'auth-flow', surface: 'html', path: '/auth/github/callback' },
	'GET /auth/logout':                          { access: 'auth-flow', surface: 'html', path: '/auth/logout' },
	'GET /dashboard':                            { access: 'member', surface: 'html', path: '/dashboard' },
	'GET /team':                                 { access: 'member', surface: 'html', path: '/team' },
	'GET /team/export':                          { access: 'member', surface: 'html', path: '/team/export?format=json' },
	'GET /ai-spend':                             { access: 'member', surface: 'html', path: '/ai-spend' },
	'GET /admin':                                { access: 'admin', surface: 'html', path: '/admin' },
	'GET /api/me':                               { access: 'member', surface: 'api', path: '/api/me' },
	'GET /api/data':                             { access: 'member', surface: 'api', path: '/api/data' },
	'GET /api/team-insights':                    { access: 'member', surface: 'api', path: '/api/team-insights' },
	'GET /api/repos/:owner/:repo/ai-spend':      { access: 'member', surface: 'api', path: '/api/repos/acme/widget/ai-spend' },
	'GET /api/team/budget':                      { access: 'member', surface: 'api', path: '/api/team/budget' },
	'POST /api/upload':                          { access: 'member-write', surface: 'api', path: '/api/upload' },
	'POST /api/fluency-score':                   { access: 'member-write', surface: 'api', path: '/api/fluency-score' },
	'POST /api/repos/:owner/:repo/ai-spend':     { access: 'member-write', surface: 'api', path: '/api/repos/acme/widget/ai-spend' },
	'POST /dashboard/upload-tokens':             { access: 'member-form', surface: 'html', path: '/dashboard/upload-tokens' },
	'POST /dashboard/upload-tokens/:id/revoke':  { access: 'member-form', surface: 'html', path: '/dashboard/upload-tokens/1/revoke' },
	'POST /admin/team-budget':                   { access: 'admin-form', surface: 'html', path: '/admin/team-budget' },
	'POST /admin/team-budget/clear':             { access: 'admin-form', surface: 'html', path: '/admin/team-budget/clear' },
	'POST /admin/digest/send':                   { access: 'admin-form', surface: 'html', path: '/admin/digest/send' },
	'PUT /api/team/budget':                      { access: 'removed', surface: 'api', path: '/api/team/budget' },
	'DELETE /api/team/budget':                   { access: 'removed', surface: 'api', path: '/api/team/budget?kind=tokens' },
	'GET /api/admin/*':                          { access: 'removed', surface: 'api', path: '/api/admin/budget/members' },
	'POST /api/admin/*':                         { access: 'removed', surface: 'api', path: '/api/admin/digest/send' },
	'PUT /api/admin/*':                          { access: 'removed', surface: 'api', path: '/api/admin/budget' },
	'PATCH /api/admin/*':                        { access: 'removed', surface: 'api', path: '/api/admin/budget' },
	'DELETE /api/admin/*':                       { access: 'removed', surface: 'api', path: '/api/admin/budget' },
};

const routesWith = (...access: Access[]) =>
	Object.entries(ROUTES).filter(([, spec]) => access.includes(spec.access));

/** User B's owner-only detail: must never reach user A, anonymous callers or a member surface. */
const B_PRIVATE = {
	workspaceId: 'B_PRIVATE_WORKSPACE_ID',
	machineId: 'B_PRIVATE_MACHINE_ID',
	machineName: 'B_PRIVATE_MACHINE_NAME',
	datasetId: 'B_PRIVATE_DATASET',
	clientVersion: 'B_PRIVATE_CLIENT',
	fluency: 'B_PRIVATE_FLUENCY',
	aiSpendClient: 'B_PRIVATE_AI_SPEND_CLIENT',
};
/** B's identity: admin detail only. */
const B_IDENTITY = { login: 'b_login_sentinel', name: 'B_NAME_SENTINEL', avatar: 'https://example.invalid/B_AVATAR_SENTINEL' };
const B_SENTINELS = [...Object.values(B_PRIVATE), ...Object.values(B_IDENTITY)];

const app = createApp();
const realFetch = globalThis.fetch;
/** One server-issued upload token per user, created on first use: the default bearer credential. */
const uploadTokens = new Map<number, string>();
const originalEnv = {
	LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
	ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS,
	ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG,
	DIGEST_WEBHOOK_URL: process.env.DIGEST_WEBHOOK_URL,
	ALLOW_GITHUB_TOKEN_UPLOADS: process.env.ALLOW_GITHUB_TOKEN_UPLOADS,
};
let dataDir: string;
let userA: UserRow;
let userB: UserRow;
let admin: UserRow;
let today: string;
let requestSeq = 0;

function bearerFor(user: UserRow): string {
	let token = uploadTokens.get(user.id);
	if (!token) {
		const created = createUploadToken(user.id, 'authz matrix', null);
		if ('error' in created) throw new Error(created.error);
		token = created.token;
		uploadTokens.set(user.id, token);
	}
	return token;
}

type Caller = 'anonymous' | 'A' | 'B' | 'admin';

/** Credentials matching the route's surface: a bearer token for /api, a session cookie for HTML. */
function authHeaders(caller: Caller, surface: Surface): Record<string, string> {
	// A distinct client IP per request keeps the per-IP rate limiter out of the matrix.
	const headers: Record<string, string> = { 'x-forwarded-for': `authz-${requestSeq++}` };
	if (caller === 'anonymous') return headers;
	const user = caller === 'A' ? userA : caller === 'B' ? userB : admin;
	if (surface === 'api') headers.Authorization = `Bearer ${bearerFor(user)}`;
	else headers.Cookie = `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}`;
	return headers;
}

function method(key: string): string {
	return key.split(' ')[0];
}

async function call(key: string, caller: Caller, init: { path?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
	const spec = ROUTES[key];
	const headers = { ...authHeaders(caller, spec.surface), ...init.headers };
	let body: string | undefined;
	if (init.body !== undefined) {
		headers['Content-Type'] = 'application/json';
		body = JSON.stringify(init.body);
	}
	return app.request(init.path ?? spec.path, { method: method(key), headers, body });
}

/** Strips per-request noise (CSP nonces) so two renders of the same data compare equal. */
function normalize(text: string): string {
	return text.replace(/nonce="[^"]*"/g, 'nonce=""');
}

function assertNoBData(text: string, context: string): void {
	for (const sentinel of B_SENTINELS) {
		assert.ok(!text.includes(sentinel), `${context} leaked ${sentinel}`);
	}
}

/** Query parameters an attacker would try to point a route at another user. */
function idorQuery(target: UserRow): string {
	const id = String(target.id);
	const ghId = String(target.github_id);
	return new URLSearchParams({
		userId: id, user_id: id, user: target.github_login, uid: id, id, viewerId: id, viewer: id,
		githubId: ghId, github_id: ghId, login: target.github_login, owner: target.github_login, sub: id,
	}).toString();
}

/** Headers a misconfigured proxy-auth setup might trust. */
function idorHeaders(target: UserRow): Record<string, string> {
	return {
		'X-User-Id': String(target.id),
		'X-Forwarded-User': target.github_login,
		'X-GitHub-Login': target.github_login,
	};
}

/** Body fields an attacker would add to point a write at another user. */
function idorBodyFields(target: UserRow): Record<string, unknown> {
	return { userId: target.id, user_id: target.id, githubId: target.github_id, login: target.github_login };
}

function withQuery(path: string, query: string): string {
	return `${path}${path.includes('?') ? '&' : '?'}${query}`;
}

function bSnapshot() {
	return JSON.stringify({
		uploads: getUploadsForUser(userB.id, 90),
		fluency: getUserFluencyScore(userB.id),
		aiSpend: getRepoAiSpendForUser(userB.id, currentUtcPeriod()),
	});
}

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-authz-matrix-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.DIGEST_WEBHOOK_URL;
	// Production default: bearer auth accepts only server-issued upload tokens.
	delete process.env.ALLOW_GITHUB_TOKEN_UPLOADS;
	// Freeze JS time at the real "now" so SQLite's date('now') and the app agree on today.
	mock.timers.enable({ apis: ['Date'], now: Date.now() });
	today = new Date().toISOString().slice(0, 10);

	// Upload tokens resolve locally; any network request is a bug.
	globalThis.fetch = (async (input: unknown) => {
		throw new Error(`Unexpected network request: ${String(input)}`);
	}) as typeof fetch;

	userA = upsertUser(920001, 'user_a', 'User A', 'https://example.invalid/a.png');
	userB = upsertUser(920002, B_IDENTITY.login, B_IDENTITY.name, B_IDENTITY.avatar);
	admin = upsertUser(920003, 'authz_admin', 'Admin', 'https://example.invalid/admin.png');
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
	admin = { ...admin, is_admin: 1 };

	upsertUpload(userA.id, {
		day: today, model: 'a-model', workspaceId: 'a-workspace', machineId: 'a-machine',
		inputTokens: 1000, outputTokens: 500, interactions: 3,
	});
	upsertUpload(userB.id, {
		day: today, model: 'b-model', workspaceId: B_PRIVATE.workspaceId, machineId: B_PRIVATE.machineId,
		machineName: B_PRIVATE.machineName, datasetId: B_PRIVATE.datasetId, clientVersion: B_PRIVATE.clientVersion,
		fluencyMetrics: { sentinel: B_PRIVATE.fluency },
		inputTokens: 4000, outputTokens: 2000, interactions: 9,
	});
	upsertUserFluencyScore(userB.id, JSON.stringify({ overallStage: 4, overallLabel: B_PRIVATE.fluency, categories: [] }));
	upsertRepoAiSpend(userB.id, 'acme', 'widget', {
		period: currentUtcPeriod(), windowDays: 30, sessions: 2, interactions: 7, tokens: 9000,
		clientVersion: B_PRIVATE.aiSpendClient,
	});
});

after(() => {
	mock.timers.reset();
	globalThis.fetch = realFetch;
	closeDb();
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

describe('route inventory', () => {
	test('every registered route is classified in the authorization matrix, and vice versa', () => {
		const registered = new Set(
			app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`),
		);
		const unclassified = [...registered].filter((key) => !(key in ROUTES));
		const stale = Object.keys(ROUTES).filter((key) => !registered.has(key));
		assert.deepEqual(unclassified, [], 'new routes must be added to ROUTES so the matrix covers them');
		assert.deepEqual(stale, [], 'ROUTES lists routes the app no longer registers');
	});
});

describe('anonymous caller', () => {
	for (const [key] of routesWith('member-form', 'admin-form')) {
		test(`${key} is rejected without a session`, async () => {
			const res = await call(key, 'anonymous', { body: {} });
			assert.equal(res.status, 401);
			assertNoBData(await res.text(), `anonymous ${key}`);
		});
	}

	for (const [key, spec] of routesWith('member', 'member-write', 'admin')) {
		test(`${key} is rejected without credentials`, async () => {
			const res = await call(key, 'anonymous', { body: method(key) === 'GET' ? undefined : {} });
			const text = await res.text();
			if (spec.surface === 'api') {
				assert.equal(res.status, 401);
			} else if (key === 'GET /dashboard') {
				// The dashboard renders the sign-in page in place of data.
				assert.equal(res.status, 200);
				assert.ok(text.includes('Sign in to view your usage dashboard'), 'expected the sign-in page');
				assert.ok(!text.includes('a-workspace'), 'sign-in page must carry no user data');
			} else {
				assert.equal(res.status, 302);
				assert.equal(res.headers.get('Location'), '/dashboard');
			}
			assertNoBData(text, `anonymous ${key}`);
		});
	}

	test('an invalid bearer token is rejected on every API route', async () => {
		for (const [key, spec] of routesWith('member', 'member-write', 'admin')) {
			if (spec.surface !== 'api') continue;
			const res = await call(key, 'anonymous', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-not-a-real-token' } });
			assert.equal(res.status, 401, key);
		}
	});

	test('a session cookie does not authenticate bearer-only API routes', async () => {
		for (const [key, spec] of routesWith('member', 'member-write', 'admin')) {
			if (spec.surface !== 'api') continue;
			const res = await call(key, 'anonymous', {
				headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(userA.id))}` },
			});
			assert.equal(res.status, 401, key);
		}
	});

	test('anonymous IDOR probes against member routes still get no data', async () => {
		for (const [key, spec] of routesWith('member')) {
			const res = await call(key, 'anonymous', { path: withQuery(spec.path, idorQuery(userB)), headers: idorHeaders(userB) });
			if (spec.surface === 'api') assert.equal(res.status, 401, key);
			assertNoBData(await res.text(), `anonymous probe ${key}`);
		}
	});
});

describe('user A against user B (read IDOR)', () => {
	for (const [key, spec] of routesWith('member')) {
		test(`${key}: B's id or login in query or headers does not change A's response`, async () => {
			const plain = await call(key, 'A');
			assert.equal(plain.status, 200, `${key} should serve user A`);
			const plainText = normalize(await plain.text());

			const probed = await call(key, 'A', { path: withQuery(spec.path, idorQuery(userB)), headers: idorHeaders(userB) });
			assert.equal(probed.status, 200);
			const probedText = normalize(await probed.text());

			assertNoBData(plainText, `A ${key}`);
			assertNoBData(probedText, `A probe ${key}`);
			assert.equal(probedText, plainText, `${key} must ignore caller-supplied identity`);
		});
	}

	test('positive control: B can read the owner-only sentinels A was denied', async () => {
		const data = await (await call('GET /api/data', 'B')).text();
		assert.ok(data.includes(B_PRIVATE.machineName), 'B must see own machine name');
		const dashboard = await (await call('GET /dashboard', 'B')).text();
		assert.ok(dashboard.includes(B_IDENTITY.name), 'B must see own name on own dashboard');
	});

	test('GET /api/data and /api/me always describe the authenticated caller', async () => {
		const data = await (await call('GET /api/data', 'A', { path: withQuery('/api/data', idorQuery(userB)) })).json() as Array<{ user_id: number }>;
		assert.ok(data.length > 0);
		assert.ok(data.every((row) => row.user_id === userA.id), 'every row belongs to A');
		const me = await (await call('GET /api/me', 'A', { path: withQuery('/api/me', idorQuery(userB)) })).json() as { login: string };
		assert.equal(me.login, userA.github_login);
	});
});

describe('user A against user B (write IDOR)', () => {
	test('POST /api/upload with B\'s identity and dataset in the body writes only A\'s rows', async () => {
		const before = bSnapshot();
		const res = await call('POST /api/upload', 'A', {
			path: withQuery('/api/upload', idorQuery(userB)),
			headers: idorHeaders(userB),
			body: [{
				...idorBodyFields(userB),
				day: today, model: 'b-model', workspaceId: B_PRIVATE.workspaceId, machineId: B_PRIVATE.machineId,
				datasetId: B_PRIVATE.datasetId, inputTokens: 1, outputTokens: 1, interactions: 1,
			}],
		});
		assert.equal(res.status, 200);
		assert.equal(bSnapshot(), before, 'B\'s data must be unchanged');
		const aRows = getUploadsForUser(userA.id, 90);
		assert.ok(aRows.some((row) => row.dataset_id === B_PRIVATE.datasetId), 'the upload lands under A');
	});

	test('POST /api/fluency-score with B\'s identity in the body updates only A', async () => {
		const before = bSnapshot();
		const res = await call('POST /api/fluency-score', 'A', {
			path: withQuery('/api/fluency-score', idorQuery(userB)),
			headers: idorHeaders(userB),
			body: { ...idorBodyFields(userB), overallStage: 1, overallLabel: 'from-a', categories: [] },
		});
		assert.equal(res.status, 200);
		assert.equal(bSnapshot(), before);
		assert.ok(getUserFluencyScore(userA.id)?.includes('from-a'));
	});

	test('POST /api/repos/:owner/:repo/ai-spend cannot be attributed to B', async () => {
		const before = bSnapshot();
		const report = { period: currentUtcPeriod(), windowDays: 30, sessions: 1, interactions: 1, tokens: 1 };
		const withIdentity = await call('POST /api/repos/:owner/:repo/ai-spend', 'A', {
			path: withQuery(ROUTES['POST /api/repos/:owner/:repo/ai-spend'].path, idorQuery(userB)),
			headers: idorHeaders(userB),
			body: { ...report, ...idorBodyFields(userB) },
		});
		// Unknown body fields are either rejected or ignored; neither may reach B.
		assert.ok([200, 400].includes(withIdentity.status), `unexpected ${withIdentity.status}`);
		const plain = await call('POST /api/repos/:owner/:repo/ai-spend', 'A', {
			path: withQuery(ROUTES['POST /api/repos/:owner/:repo/ai-spend'].path, idorQuery(userB)),
			headers: idorHeaders(userB),
			body: report,
		});
		assert.equal(plain.status, 200);
		assert.equal(bSnapshot(), before);
		assert.equal(getRepoAiSpendForUser(userA.id, currentUtcPeriod()).length, 1, 'the report lands under A');
	});
});

describe('former admin API', () => {
	for (const [key] of routesWith('removed')) {
		test(`${key} refuses every caller, an admin's upload token and session included`, async () => {
			for (const caller of <Caller[]>['anonymous', 'A', 'admin']) {
				const res = await call(key, caller, { body: method(key) === 'GET' || method(key) === 'DELETE' ? undefined : { kind: 'tokens', limit: 1 } });
				assert.equal(res.status, 403, `${key} as ${caller}`);
				assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
				const text = await res.text();
				assert.equal((JSON.parse(text) as { code: string }).code, 'admin_dashboard_only');
				assertNoBData(text, `${caller} ${key}`);
			}
			const cookie = await call(key, 'anonymous', { headers: { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(admin.id))}` } });
			assert.equal(cookie.status, 403, `${key} with an admin session cookie`);
		});
	}
});

describe('admin forms', () => {
	for (const [key, spec] of routesWith('admin-form')) {
		test(`${key} is denied to a member with a valid session and CSRF token`, async () => {
			const session = encodeSession(makeClaims(userA.id));
			const res = await app.request(spec.path, {
				method: 'POST',
				headers: {
					Cookie: `${COOKIE_NAME}=${session}`, 'Sec-Fetch-Site': 'same-origin',
					'Content-Type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `authz-${requestSeq++}`,
				},
				body: new URLSearchParams({ csrf: csrfTokenForSession(session), kind: 'tokens', limit: '1' }).toString(),
			});
			assert.equal(res.status, 403);
			assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
			assertNoBData(await res.text(), `member ${key}`);
		});
	}
});

describe('admin-only routes', () => {
	for (const [key, spec] of routesWith('admin')) {
		test(`${key} is denied to a member, with B's id in the request or not`, async () => {
			for (const path of [spec.path, withQuery(spec.path, idorQuery(userB))]) {
				const res = await call(key, 'A', { path, body: method(key) === 'PUT' ? { kind: 'tokens', limit: 1 } : undefined });
				if (spec.surface === 'api') assert.equal(res.status, 403, `${key} ${path}`);
				else {
					assert.equal(res.status, 302);
					assert.equal(res.headers.get('Location'), '/dashboard');
				}
				assertNoBData(await res.text(), `member ${key}`);
			}
		});
	}

	test('positive control: the admin page names B to an admin', async () => {
		const res = await call('GET /admin', 'admin');
		assert.equal(res.status, 200);
		assert.ok((await res.text()).includes(B_IDENTITY.login));
	});
});

describe('admin on member surfaces', () => {
	for (const [key, spec] of routesWith('member')) {
		if (key === 'GET /dashboard') continue; // The admin's own dashboard; covered by the A/B rows above.
		test(`${key} gives an admin no peer identity, with or without B's id in the request`, async () => {
			const res = await call(key, 'admin', { path: withQuery(spec.path, idorQuery(userB)), headers: idorHeaders(userB) });
			assert.equal(res.status, 200);
			assertNoBData(await res.text(), `admin ${key}`);
		});
	}

	test('GET /api/data returns only the admin\'s own rows even when B is named', async () => {
		const rows = await (await call('GET /api/data', 'admin', { path: withQuery('/api/data', idorQuery(userB)) })).json() as unknown[];
		assert.deepEqual(rows, []);
	});
});
