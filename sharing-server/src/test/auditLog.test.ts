/**
 * Tests for the admin audit trail (SS-05, docs/SECURITY-TESTING.md):
 *  - admin-role changes driven by ADMIN_GITHUB_LOGINS are audited, both at startup sync
 *    (grant + revoke, only on an actual change) and on a configured admin's first login
 *    (which also binds the login to the GitHub ID; see adminBindings.test.ts)
 *  - POST /admin/digest/send (the /admin form) writes an audit entry for every admin attempt (success
 *    and failure), with the acting login and no webhook URL; denied requests write none
 *
 * Uses a real node:sqlite database in a temp directory, a mocked GitHub /user endpoint
 * for bearer auth and a loopback HTTP server as the webhook fixture — no live GitHub,
 * no production data, no external network.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.js';
import {
	ADMIN_ENV_ACTOR, closeDb, getDb, getRecentAuditLog, syncAdminLogins, upsertUser,
	type UserRow,
} from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';

const realFetch = globalThis.fetch;
const tokenUsers = new Map<string, { id: number; login: string }>();
let tokenSeq = 0;

function tokenFor(user: UserRow): string {
	const token = `gho_fixture00000000000000000000000000000-tok-audit-${user.github_login}-${tokenSeq++}`;
	tokenUsers.set(token, { id: user.github_id, login: user.github_login });
	return token;
}

function installFetchMock(): void {
	globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
		const url = String(input);
		if (url === 'https://api.github.com/user') {
			const auth = init?.headers?.['Authorization'] ?? '';
			const u = tokenUsers.get(auth.replace(/^Bearer /, ''));
			if (!u) {
				return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) } as unknown as Response;
			}
			return {
				ok: true, status: 200,
				json: async () => ({ id: u.id, login: u.login, name: `${u.login} name`, avatar_url: 'https://example.com/a.png' }),
			} as unknown as Response;
		}
		return realFetch(input as string, init as RequestInit);
	}) as typeof fetch;
}

// A secret-looking path segment: it must never be copied into an audit row.
const WEBHOOK_SECRET_SENTINEL = 'WEBHOOK_SECRET_SENTINEL';
let fixtureServer: Server;
let fixtureUrl: string;
let fixtureStatus = 200;

const app = createApp();
let dataDir: string;

function clearAudit(): void {
	getDb().prepare('DELETE FROM audit_log').run();
}

function auditActions(): Array<{ actor: string; action: string; detail: Record<string, unknown> | null }> {
	return getRecentAuditLog(100).reverse().map(r => ({
		actor: r.actor,
		action: r.action,
		detail: r.detail_json ? JSON.parse(r.detail_json) as Record<string, unknown> : null,
	}));
}

before(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-audit-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.DIGEST_WEBHOOK_URL;
	installFetchMock();
	fixtureServer = createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(fixtureStatus, { 'Content-Type': 'application/json' });
			res.end('{}');
		});
	});
	await new Promise<void>(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
	fixtureUrl = `http://127.0.0.1:${(fixtureServer.address() as AddressInfo).port}/hooks/${WEBHOOK_SECRET_SENTINEL}`;
});

after(async () => {
	globalThis.fetch = realFetch;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.DIGEST_WEBHOOK_URL;
	await new Promise<void>(resolve => fixtureServer.close(() => resolve()));
	closeDb();
	rmSync(dataDir, { recursive: true, force: true });
});

describe('admin-role audit (ADMIN_GITHUB_LOGINS)', () => {
	beforeEach(() => { delete process.env.ADMIN_GITHUB_LOGINS; });
	after(() => { delete process.env.ADMIN_GITHUB_LOGINS; });

	test('startup sync audits grants and revocations, and only actual changes', () => {
		const alice = upsertUser(940001, 'Audit-Alice', null, null);
		const bob = upsertUser(940002, 'audit-bob', null, null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(bob.id);
		clearAudit();

		// Alice is listed but has no binding yet, so the startup sync does not grant her by
		// login (she claims the login on her next sign-in); Bob is no longer listed.
		process.env.ADMIN_GITHUB_LOGINS = 'audit-alice';
		syncAdminLogins();
		assert.deepEqual(auditActions(), [
			{ actor: ADMIN_ENV_ACTOR, action: 'admin-role.revoke', detail: { login: 'audit-bob' } },
		]);
		clearAudit();
		upsertUser(940001, 'Audit-Alice', null, null);
		clearAudit();
		getDb().prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(alice.id);
		syncAdminLogins();
		assert.deepEqual(auditActions(), [
			{ actor: ADMIN_ENV_ACTOR, action: 'admin-role.grant', detail: { login: alice.github_login } },
		]);

		// A restart with the same configuration changes nothing and audits nothing.
		clearAudit();
		syncAdminLogins();
		assert.deepEqual(auditActions(), []);

		// No ADMIN_GITHUB_LOGINS: the sync is a no-op and audits nothing.
		delete process.env.ADMIN_GITHUB_LOGINS;
		syncAdminLogins();
		assert.deepEqual(auditActions(), []);
	});

	test('a configured admin is audited once on first login, not on every login', () => {
		process.env.ADMIN_GITHUB_LOGINS = 'audit-carol';
		clearAudit();
		upsertUser(940003, 'Audit-Carol', null, null);
		assert.deepEqual(auditActions(), [
			{ actor: ADMIN_ENV_ACTOR, action: 'admin-binding.bind', detail: { login: 'audit-carol', github_id: 940003, source: 'first-sign-in' } },
			{ actor: ADMIN_ENV_ACTOR, action: 'admin-role.grant', detail: { login: 'Audit-Carol' } },
		]);
		clearAudit();
		upsertUser(940003, 'Audit-Carol', null, null);
		assert.deepEqual(auditActions(), []);

		// A login outside the list is never audited.
		upsertUser(940004, 'audit-dave', null, null);
		assert.deepEqual(auditActions(), []);
	});
});

describe('POST /admin/digest/send audit', () => {
	let admin: UserRow;
	let member: UserRow;

	before(() => {
		admin = upsertUser(940010, 'audit-digest-admin', null, null);
		member = upsertUser(940011, 'audit-digest-member', null, null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
	});

	function send(user: UserRow | null): Promise<Response> {
		const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' };
		const form = new URLSearchParams();
		if (user) {
			const session = encodeSession(makeClaims(user.id));
			headers.Cookie = `${COOKIE_NAME}=${session}`;
			form.set('csrf', csrfTokenForSession(session));
		}
		return Promise.resolve(app.request('/admin/digest/send', { method: 'POST', headers, body: form.toString() }));
	}

	test('denied requests write no audit entry', async () => {
		process.env.DIGEST_WEBHOOK_URL = fixtureUrl;
		clearAudit();
		try {
			assert.equal((await send(null)).status, 401);
			assert.equal((await send(member)).status, 403);
			// The former bearer route refuses even an admin, before anything is audited.
			assert.equal((await app.request('/api/admin/digest/send', { method: 'POST', headers: { Authorization: `Bearer ${tokenFor(admin)}` } })).status, 403);
			assert.deepEqual(auditActions(), []);
		} finally {
			delete process.env.DIGEST_WEBHOOK_URL;
		}
	});

	test('a successful send is audited with the actor and no webhook URL', async () => {
		process.env.DIGEST_WEBHOOK_URL = fixtureUrl;
		fixtureStatus = 200;
		clearAudit();
		try {
			const res = await send(admin);
			assert.equal(res.status, 200);
			const entries = auditActions();
			assert.equal(entries.length, 1);
			assert.equal(entries[0].actor, 'audit-digest-admin');
			assert.equal(entries[0].action, 'digest.manual-send');
			assert.deepEqual(Object.keys(entries[0].detail!).sort(), ['attempts', 'ok', 'period', 'status']);
			assert.equal(entries[0].detail!.ok, true);
			assert.equal(entries[0].detail!.status, 200);
			assert.match(String(entries[0].detail!.period), /^\d{4}-\d{2}-\d{2}$/);
			const raw = JSON.stringify(getRecentAuditLog(100));
			assert.ok(!raw.includes(WEBHOOK_SECRET_SENTINEL), 'webhook URL must not reach the audit log');
		} finally {
			delete process.env.DIGEST_WEBHOOK_URL;
		}
	});

	test('failed attempts are audited too', async () => {
		// Webhook rejects with 4xx (not retried).
		process.env.DIGEST_WEBHOOK_URL = fixtureUrl;
		fixtureStatus = 400;
		clearAudit();
		try {
			const failed = await send(admin);
			assert.equal(failed.status, 502);
			assert.ok(!(await failed.text()).includes(WEBHOOK_SECRET_SENTINEL), 'the page never shows the webhook URL');
		} finally {
			delete process.env.DIGEST_WEBHOOK_URL;
			fixtureStatus = 200;
		}
		// No webhook configured at all.
		assert.equal((await send(admin)).status, 502);

		const entries = auditActions();
		assert.deepEqual(entries.map(e => [e.actor, e.action, e.detail!.ok, e.detail!.status]), [
			['audit-digest-admin', 'digest.manual-send', false, 400],
			['audit-digest-admin', 'digest.manual-send', false, null],
		]);
		assert.equal(entries[1].detail!.period, null);
		assert.ok(!JSON.stringify(getRecentAuditLog(100)).includes(WEBHOOK_SECRET_SENTINEL));
	});
});
