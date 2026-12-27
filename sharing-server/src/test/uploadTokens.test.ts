/**
 * Server-issued upload tokens (bearer auth for /api) and the dashboard forms that manage them.
 *
 * Covers: create/list/revoke through the real routes, show-once and hash-at-rest (the raw token
 * is absent from every database file), revoked/expired/unknown tokens rejected, cross-user
 * revoke impossible, CSRF and cross-site checks on the cookie-authenticated forms, upload tokens
 * refused on admin routes (an admin's included), the GitHub-token path off by default and on
 * with ALLOW_GITHUB_TOKEN_UPLOADS, org membership re-checked on use (with and without
 * GITHUB_ORG_CHECK_TOKEN), the per-user upload rate limit, cache headers and audit rows.
 *
 * Isolated temporary SQLite database, synthetic users, GitHub stubbed: no live network.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, getRecentAuditLog, getUploadsForUser, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
import { createUploadToken, hashUploadToken, isUploadTokenFormat, listUploadTokens, markOrgVerified } from '../uploadTokens.js';
import { IP_GITHUB_CHECK_RATE_MAX, MAX_UPLOAD_TOKENS_PER_USER, UPLOAD_RATE_MAX } from '../config.js';
import { classifyBearerToken } from '../tokenFormat.js';

const ENV_KEYS = [
	'LOCAL_DATA_DIR', 'ADMIN_GITHUB_LOGINS', 'ALLOWED_GITHUB_ORG', 'GITHUB_ORG_CHECK_TOKEN', 'ALLOW_GITHUB_TOKEN_UPLOADS',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const app = createApp();
let dataDir: string;
let ipSeq = 0;

/** Network stub: records every URL; GitHub answers come from these maps. */
let fetchCalls: string[] = [];
const githubUsers = new Map<string, { id: number; login: string; name: string | null; avatar_url: string }>();
const orgMembers = new Set<string>();
/** When set, GitHub's answers wait for it, so requests can pile up behind a running check. */
let githubGate: Promise<void> | undefined;

let alice: UserRow;
let bob: UserRow;
let admin: UserRow;

function ip(): Record<string, string> {
	return { 'x-real-ip': `198.51.100.${++ipSeq % 250}-${ipSeq}` };
}

/** Whether a stubbed request went to exactly this GitHub API path (parsed, not a substring match). */
function calledGitHub(pathname: string): boolean {
	return fetchCalls.some((u) => {
		const url = new URL(u);
		return url.protocol === 'https:' && url.host === 'api.github.com' && url.pathname === pathname;
	});
}

function cookieFor(user: UserRow): string {
	return encodeSession(makeClaims(user.id));
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}`, ...ip() };
}

/** A same-origin dashboard form post, as the browser sends it from the dashboard page. */
async function postForm(
	path: string, cookie: string, fields: Record<string, string>, headers: Record<string, string> = {},
): Promise<Response> {
	return app.request(path, {
		method: 'POST',
		headers: {
			Cookie: `${COOKIE_NAME}=${cookie}`,
			'Content-Type': 'application/x-www-form-urlencoded',
			Origin: 'http://localhost',
			'Sec-Fetch-Site': 'same-origin',
			...ip(),
			...headers,
		},
		body: new URLSearchParams(fields).toString(),
	});
}

/** Creates a token through the real dashboard route and returns it from the rendered page. */
async function createViaDashboard(user: UserRow, label: string, expires = '90'): Promise<{ token: string; html: string; res: Response }> {
	const cookie = cookieFor(user);
	const res = await postForm('/dashboard/upload-tokens', cookie, { csrf: csrfTokenForSession(cookie), label, expires });
	const html = await res.text();
	const match = html.match(/aef_[A-Za-z0-9_-]{43}/);
	return { token: match?.[0] ?? '', html, res };
}

async function apiMe(token: string): Promise<Response> {
	return app.request('/api/me', { headers: bearer(token) });
}

function allDbBytes(): Buffer {
	getDb().exec('PRAGMA wal_checkpoint(FULL)');
	return Buffer.concat(readdirSync(dataDir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => readFileSync(join(e.parentPath, e.name))));
}

before(() => {
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-upload-tokens-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.ADMIN_GITHUB_LOGINS = 'ut_admin';
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.ALLOW_GITHUB_TOKEN_UPLOADS;

	globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
		const url = String(input);
		fetchCalls.push(url);
		await githubGate;
		if (url === 'https://api.github.com/user') {
			const user = githubUsers.get((init?.headers?.Authorization ?? '').replace(/^Bearer /, ''));
			return user
				? { ok: true, status: 200, json: async () => user } as unknown as Response
				: { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) } as unknown as Response;
		}
		const org = url.match(/^https:\/\/api\.github\.com\/orgs\/[^/]+\/members\/([^/]+)$/);
		if (org) return { ok: orgMembers.has(org[1]), status: orgMembers.has(org[1]) ? 204 : 404 } as unknown as Response;
		throw new Error(`Unexpected network request: ${url}`);
	}) as typeof fetch;

	alice = upsertUser(940001, 'ut_alice', 'Alice', 'https://example.invalid/alice.png');
	bob = upsertUser(940002, 'ut_bob', 'Bob', 'https://example.invalid/bob.png');
	admin = upsertUser(940003, 'ut_admin', 'Admin', 'https://example.invalid/admin.png');
	assert.equal(admin.is_admin, 1);
});

beforeEach(() => {
	fetchCalls = [];
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.ALLOW_GITHUB_TOKEN_UPLOADS;
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	rmSync(dataDir, { recursive: true, force: true });
});

describe('creating and listing tokens on the dashboard', () => {
	test('a member creates a token, sees it once, and it authenticates as them', async () => {
		const { token, html, res } = await createViaDashboard(alice, 'alice laptop');
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
		assert.ok(isUploadTokenFormat(token), 'page shows the new token');
		assert.match(html, /shown only once/);

		const me = await apiMe(token);
		assert.equal(me.status, 200);
		assert.equal(me.headers.get('Cache-Control'), 'private, no-store');
		assert.equal(((await me.json()) as { login: string }).login, alice.github_login);
		assert.deepEqual(fetchCalls, [], 'upload tokens resolve without calling GitHub');

		// The dashboard afterwards lists the token by name and short hint, never in full.
		const page = await (await app.request('/dashboard', { headers: { Cookie: `${COOKIE_NAME}=${cookieFor(alice)}` } })).text();
		assert.ok(page.includes('alice laptop'));
		assert.ok(page.includes(token.slice(0, 8)), 'hint shown');
		assert.ok(!page.includes(token), 'full token never shown again');
	});

	test('only the SHA-256 is stored: the raw token is absent from every database file', async () => {
		const { token } = await createViaDashboard(alice, 'hash at rest');
		const bytes = allDbBytes();
		assert.ok(!bytes.includes(Buffer.from(token)), 'raw token must not be in the database');
		assert.ok(!bytes.includes(Buffer.from(token.slice(4))), 'nor its random part');
		assert.ok(bytes.includes(Buffer.from(hashUploadToken(token))), 'the hash is what is stored');
	});

	test('token create and revoke are audited without the token or its hash', async () => {
		const { token } = await createViaDashboard(bob, 'audited');
		const id = listUploadTokens(bob.id).find((t) => t.label === 'audited')!.id;
		const cookie = cookieFor(bob);
		const res = await postForm(`/dashboard/upload-tokens/${id}/revoke`, cookie, { csrf: csrfTokenForSession(cookie) });
		assert.equal(res.status, 200);
		const rows = getRecentAuditLog(20).filter((r) => r.actor === bob.github_login);
		assert.ok(rows.some((r) => r.action === 'upload-token.create'));
		assert.ok(rows.some((r) => r.action === 'upload-token.revoke'));
		const text = JSON.stringify(getRecentAuditLog(200));
		assert.ok(!text.includes(token) && !text.includes(hashUploadToken(token)), 'audit log holds no secret');
	});

	test('invalid labels and expiries are refused, and the per-user cap applies', async () => {
		for (const [label, expires] of [['', '90'], ['x'.repeat(65), '90'], ['ok', '7'], ['bad\u0007label', '30']]) {
			const { res, token } = await createViaDashboard(bob, label, expires);
			assert.equal(res.status, 400, `${JSON.stringify(label)} / ${expires}`);
			assert.equal(token, '');
		}
		const user = upsertUser(940010, 'ut_capped', null, 'https://example.invalid/c.png');
		for (let i = 0; i < MAX_UPLOAD_TOKENS_PER_USER; i++) createUploadToken(user.id, `t${i}`, null);
		const { res, token } = await createViaDashboard(user, 'one too many');
		assert.equal(res.status, 400);
		assert.equal(token, '');
	});
});

describe('revoked, expired and unknown tokens', () => {
	test('a revoked token stops working at once', async () => {
		const { token } = await createViaDashboard(alice, 'to revoke');
		assert.equal((await apiMe(token)).status, 200);
		const id = listUploadTokens(alice.id).find((t) => t.label === 'to revoke')!.id;
		const cookie = cookieFor(alice);
		await postForm(`/dashboard/upload-tokens/${id}/revoke`, cookie, { csrf: csrfTokenForSession(cookie) });
		assert.equal((await apiMe(token)).status, 401);
		assert.ok(!listUploadTokens(alice.id).some((t) => t.id === id), 'revoked tokens leave the list');
	});

	test('an expired token is rejected', async () => {
		const created = createUploadToken(alice.id, 'expiring', 30);
		assert.ok(!('error' in created));
		assert.equal((await apiMe(created.token)).status, 200);
		getDb().prepare("UPDATE upload_tokens SET expires_at = datetime('now', '-1 minute') WHERE id = ?").run(created.id);
		assert.equal((await apiMe(created.token)).status, 401);
	});

	test('unknown and malformed aef_ tokens are rejected without a network call', async () => {
		for (const token of ['aef_', 'aef_short', `aef_${'A'.repeat(43)}`, `aef_${'A'.repeat(44)}`]) {
			assert.equal((await apiMe(token)).status, 401, token);
		}
		assert.deepEqual(fetchCalls, []);
	});
});

describe('cross-user isolation', () => {
	test('a member cannot revoke another member\'s token', async () => {
		const { token } = await createViaDashboard(alice, 'alice keeps this');
		const id = listUploadTokens(alice.id).find((t) => t.label === 'alice keeps this')!.id;
		const bobCookie = cookieFor(bob);
		const res = await postForm(`/dashboard/upload-tokens/${id}/revoke`, bobCookie, { csrf: csrfTokenForSession(bobCookie) });
		assert.equal(res.status, 404);
		assert.ok(!(await res.text()).includes('alice keeps this'), 'no oracle for other users\' labels');
		assert.equal((await apiMe(token)).status, 200, 'alice\'s token still works');
	});

	test('a token uploads only as its owner, whatever the body claims', async () => {
		const { token } = await createViaDashboard(bob, 'bob uploads');
		const day = new Date().toISOString().slice(0, 10);
		const res = await app.request('/api/upload?userId=' + alice.id, {
			method: 'POST',
			headers: { ...bearer(token), 'Content-Type': 'application/json', 'X-User-Id': String(alice.id) },
			body: JSON.stringify([{ userId: alice.id, day, model: 'm', workspaceId: 'w', machineId: 'mc', inputTokens: 1, outputTokens: 1, interactions: 1 }]),
		});
		assert.equal(res.status, 200);
		assert.ok(getUploadsForUser(bob.id, 2).some((r) => r.model === 'm'));
		assert.ok(!getUploadsForUser(alice.id, 2).some((r) => r.model === 'm'));
	});
});

describe('CSRF and cross-site protection of the dashboard forms', () => {
	const tokenCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM upload_tokens').get() as { n: number }).n;

	test('no session: 401', async () => {
		const res = await app.request('/dashboard/upload-tokens', {
			method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...ip() }, body: 'label=x',
		});
		assert.equal(res.status, 401);
	});

	test('a revoked session (signed out everywhere) is 401 even with its own CSRF token', async () => {
		const before = tokenCount();
		const cookie = cookieFor(alice);
		const epoch = (getDb().prepare('SELECT session_epoch FROM users WHERE id = ?').get(alice.id) as { session_epoch: number }).session_epoch;
		getDb().prepare('UPDATE users SET session_epoch = ? WHERE id = ?').run(epoch + 1, alice.id);
		try {
			const res = await postForm('/dashboard/upload-tokens', cookie, { label: 'after sign-out', expires: '30', csrf: csrfTokenForSession(cookie) });
			assert.equal(res.status, 401);
			assert.equal(tokenCount(), before);
		} finally {
			getDb().prepare('UPDATE users SET session_epoch = ? WHERE id = ?').run(epoch, alice.id);
		}
	});

	test('a same-origin post without, or with someone else\'s, CSRF token is refused', async () => {
		const before = tokenCount();
		const cookie = cookieFor(alice);
		const bobCookie = cookieFor(bob);
		for (const csrf of [undefined, '', 'forged', csrfTokenForSession(bobCookie)]) {
			const fields: Record<string, string> = { label: 'csrf probe', expires: '30' };
			if (csrf !== undefined) fields.csrf = csrf;
			const res = await postForm('/dashboard/upload-tokens', cookie, fields);
			assert.equal(res.status, 403, `csrf=${String(csrf)}`);
		}
		assert.equal(tokenCount(), before);
	});

	test('a cross-site post is refused even with a valid CSRF token', async () => {
		const before = tokenCount();
		const cookie = cookieFor(alice);
		const fields = { csrf: csrfTokenForSession(cookie), label: 'cross-site', expires: '30' };
		for (const headers of <Array<Record<string, string>>>[
			{ 'Sec-Fetch-Site': 'cross-site' },
			{ 'Sec-Fetch-Site': 'same-site' },
			{ Origin: 'https://attacker.example' },
			{ Origin: 'null' },
		]) {
			const res = await postForm('/dashboard/upload-tokens', cookie, fields, headers);
			assert.equal(res.status, 403, JSON.stringify(headers));
		}
		assert.equal(tokenCount(), before);
	});

	test('the dashboard renders the session\'s CSRF token into its forms', async () => {
		const cookie = cookieFor(alice);
		const page = await (await app.request('/dashboard', { headers: { Cookie: `${COOKIE_NAME}=${cookie}` } })).text();
		assert.ok(page.includes(`name="csrf" value="${csrfTokenForSession(cookie)}"`));
	});
});

describe('admin routes', () => {
	test('an admin\'s upload token is refused on every admin API route', async () => {
		const created = createUploadToken(admin.id, 'admin laptop', null);
		assert.ok(!('error' in created));
		assert.equal((await apiMe(created.token)).status, 200, 'the token itself is valid');
		for (const [method, path, body] of [
			['PUT', '/api/team/budget', JSON.stringify({ kind: 'tokens', limit: 1 })],
			['DELETE', '/api/team/budget?kind=tokens', undefined],
			['GET', '/api/admin/budget/members', undefined],
			['POST', '/api/admin/digest/send', '{}'],
		] as const) {
			const res = await app.request(path, {
				method, headers: { ...bearer(created.token), 'Content-Type': 'application/json' }, body,
			});
			assert.equal(res.status, 403, `${method} ${path}`);
			assert.equal(((await res.json()) as { code: string }).code, 'admin_dashboard_only');
		}
	});

	test("an admin's GitHub token is refused too, even with ALLOW_GITHUB_TOKEN_UPLOADS on, and GitHub is not called", async () => {
		process.env.ALLOW_GITHUB_TOKEN_UPLOADS = 'true';
		const token = `gho_admin_github_${'0'.repeat(30)}`;
		githubUsers.set(token, { id: admin.github_id, login: admin.github_login, name: 'Admin', avatar_url: 'https://example.invalid/admin.png' });
		assert.equal((await apiMe(token)).status, 200, 'the token itself is accepted for uploads');
		fetchCalls.length = 0;
		const res = await app.request('/api/admin/budget/members', { headers: bearer(token) });
		assert.equal(res.status, 403);
		assert.deepEqual(fetchCalls, [], 'refused before any GitHub identity check');
	});
});

describe('bearer token shape check', () => {
	test('routes upload tokens locally, GitHub-shaped tokens to GitHub, and refuses the rest', () => {
		const created = createUploadToken(alice.id, 'shape', null);
		if ('error' in created) throw new Error(created.error);
		assert.equal(classifyBearerToken(created.token), 'upload');
		assert.equal(classifyBearerToken(`gho_${'a'.repeat(36)}`), 'github');
		for (const bad of ['aef_short', `aef_${'a'.repeat(44)}`, `aef_${'!'.repeat(43)}`, 'not-a-token']) {
			assert.equal(classifyBearerToken(bad), 'invalid', bad);
		}
	});

	test('a malformed token gets a plain 401 without calling GitHub, whatever the flag says', async () => {
		process.env.ALLOW_GITHUB_TOKEN_UPLOADS = 'true';
		const res = await apiMe('aef_short');
		assert.equal(res.status, 401);
		assert.equal(((await res.json()) as { code?: string }).code, undefined);
		assert.deepEqual(fetchCalls, []);
	});
});

describe('GitHub-token bearer auth (legacy)', () => {
	test('is off by default: a GitHub token gets 401 with a hint, and GitHub is never called', async () => {
		githubUsers.set('gho_legacy_alice_000000000000000000000000000000', { id: alice.github_id, login: alice.github_login, name: 'Alice', avatar_url: 'https://example.invalid/a.png' });
		const res = await apiMe('gho_legacy_alice_000000000000000000000000000000');
		assert.equal(res.status, 401);
		assert.equal(((await res.json()) as { code: string }).code, 'upload_token_required');
		assert.deepEqual(fetchCalls, []);
	});

	test('is accepted with ALLOW_GITHUB_TOKEN_UPLOADS=true', async () => {
		process.env.ALLOW_GITHUB_TOKEN_UPLOADS = 'true';
		githubUsers.set('gho_legacy_bob_000000000000000000000000000000', { id: bob.github_id, login: bob.github_login, name: 'Bob', avatar_url: 'https://example.invalid/b.png' });
		const res = await apiMe('gho_legacy_bob_000000000000000000000000000000');
		assert.equal(res.status, 200);
		assert.deepEqual(fetchCalls, ['https://api.github.com/user']);
		assert.equal((await apiMe('gho_unknown_000000000000000000000000000000')).status, 401);
	});
});

describe('org membership applies to upload tokens', () => {
	test('with GITHUB_ORG_CHECK_TOKEN: members pass, a removed member is refused', async () => {
		process.env.ALLOWED_GITHUB_ORG = 'ut-org';
		process.env.GITHUB_ORG_CHECK_TOKEN = 'server-pat';
		const member = upsertUser(940020, 'ut_member', null, 'https://example.invalid/m.png');
		const removed = upsertUser(940021, 'ut_removed', null, 'https://example.invalid/r.png');
		orgMembers.add(member.github_login);
		const memberToken = createUploadToken(member.id, 'm', null);
		const removedToken = createUploadToken(removed.id, 'r', null);
		assert.ok(!('error' in memberToken) && !('error' in removedToken));
		// Even a fresh sign-in record does not outrank GitHub's answer when the server can ask.
		markOrgVerified(removed.id);

		assert.equal((await apiMe(memberToken.token)).status, 200);
		assert.equal((await apiMe(removedToken.token)).status, 401);
		assert.ok(calledGitHub('/orgs/ut-org/members/ut_member'));
		assert.ok(calledGitHub('/orgs/ut-org/members/ut_removed'));
		// A successful check is cached; the token keeps working without another call.
		fetchCalls = [];
		assert.equal((await apiMe(memberToken.token)).status, 200);
		assert.deepEqual(fetchCalls, []);
	});

	test('concurrent requests from one user share one membership check, whether it passes or not', async (t) => {
		t.after(() => { githubGate = undefined; });
		process.env.ALLOWED_GITHUB_ORG = 'ut-org';
		process.env.GITHUB_ORG_CHECK_TOKEN = 'server-pat';
		const member = upsertUser(940022, 'ut_concurrent', null, 'https://example.invalid/c.png');
		const removed = upsertUser(940023, 'ut_concurrent_removed', null, 'https://example.invalid/d.png');
		orgMembers.add(member.github_login);
		for (const [user, expected] of [[member, 200], [removed, 401]] as const) {
			const created = createUploadToken(user.id, 'c', null);
			assert.ok(!('error' in created));
			fetchCalls = [];
			let release!: () => void;
			githubGate = new Promise((resolve) => { release = resolve; });
			// One address and more requests than its share of checks: only the shared check is charged.
			const headers = { Authorization: `Bearer ${created.token}`, 'x-forwarded-for': `203.0.113.${user.id}` };
			const pending = Array.from({ length: IP_GITHUB_CHECK_RATE_MAX + 5 }, () => app.request('/api/me', { headers }));
			await new Promise((resolve) => setImmediate(resolve));
			release();
			assert.deepEqual([...new Set((await Promise.all(pending)).map((r) => r.status))], [expected]);
			assert.deepEqual(fetchCalls, [`https://api.github.com/orgs/ut-org/members/${user.github_login}`]);
		}
	});

	test('without GITHUB_ORG_CHECK_TOKEN: only a recent confirmed sign-in counts', async () => {
		process.env.ALLOWED_GITHUB_ORG = 'ut-org';
		const user = upsertUser(940030, 'ut_noreck', null, 'https://example.invalid/n.png');
		const created = createUploadToken(user.id, 'n', null);
		assert.ok(!('error' in created));
		assert.equal((await apiMe(created.token)).status, 401, 'never confirmed');
		markOrgVerified(user.id);
		assert.equal((await apiMe(created.token)).status, 200, 'confirmed just now');
		getDb().prepare("UPDATE users SET org_verified_at = datetime('now', '-31 days') WHERE id = ?").run(user.id);
		assert.equal((await apiMe(created.token)).status, 401, 'confirmation too old');
		assert.deepEqual(fetchCalls, [], 'no GitHub call without a server token');

		const page = await (await app.request('/dashboard', { headers: { Cookie: `${COOKIE_NAME}=${cookieFor(user)}` } })).text();
		assert.match(page, /sign in again/, 'the dashboard tells the user what to do');
	});
});

describe('rate limiting', () => {
	test('the per-user upload limit applies to upload tokens', async () => {
		const user = upsertUser(940040, 'ut_ratelimited', null, 'https://example.invalid/rl.png');
		const created = createUploadToken(user.id, 'rl', null);
		assert.ok(!('error' in created));
		const upload = () => app.request('/api/upload', {
			method: 'POST', headers: { ...bearer(created.token), 'Content-Type': 'application/json' }, body: '[]',
		});
		for (let i = 0; i < UPLOAD_RATE_MAX; i++) assert.equal((await upload()).status, 200);
		assert.equal((await upload()).status, 429);
	});
});
