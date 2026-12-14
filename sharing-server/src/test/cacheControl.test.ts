/**
 * SS-08 (docs/SECURITY-TESTING.md): every personal, team and admin response — pages, JSON,
 * exports, and the redirects and errors those routes return — carries
 * `Cache-Control: private, no-store`, so no shared proxy or browser cache keeps a copy.
 *
 * Isolated temporary SQLite via LOCAL_DATA_DIR; GitHub token validation is stubbed through
 * globalThis.fetch, so no live network call is made.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, upsertUpload, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
import { MAX_FLUENCY_SCORE_BODY_BYTES, MAX_UPLOAD_BODY_BYTES } from '../config.js';

const PRIVATE = 'private, no-store';
const app = createApp();
const realFetch = globalThis.fetch;
const originalEnv = {
	LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
	ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS,
	ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG,
};
let dataDir: string;
let member: UserRow;
let admin: UserRow;

before(() => {
	dataDir = mkdtempSync(join(process.cwd(), '.cache-control-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ALLOWED_GITHUB_ORG;
	member = upsertUser(930001, 'cache-member', 'Cache Member', null);
	admin = upsertUser(930002, 'cache-admin', 'Cache Admin', null);
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
	const day = new Date().toISOString().slice(0, 10);
	for (const user of [member, admin]) {
		upsertUpload(user.id, { day, model: 'm', workspaceId: 'w', machineId: 'x', inputTokens: 10, outputTokens: 5, interactions: 1 });
	}
	// Bearer gho_fixture00000000000000000000000000000-tokens are "Bearer gho_fixture00000000000000000000000000000-cache-control-<githubId>"; the stub answers GitHub's /user for it.
	globalThis.fetch = async (_input, init) => {
		const auth = new Headers(init?.headers).get('Authorization') ?? '';
		const githubId = Number(auth.split('cache-control-')[1]);
		const user = [member, admin].find(u => u.github_id === githubId);
		if (!user) return new Response('{}', { status: 401 });
		return Response.json({ id: user.github_id, login: user.github_login, name: user.github_name, avatar_url: 'https://example.test/a' });
	};
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

function bearer(user: UserRow): Record<string, string> {
	return { Authorization: `Bearer gho_fixture00000000000000000000000000000-cache-control-${user.github_id}`, 'Content-Type': 'application/json' };
}

function cookie(user: UserRow): Record<string, string> {
	return { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}` };
}

async function expectPrivate(label: string, res: Response, status: number): Promise<void> {
	assert.equal(res.status, status, `${label}: status`);
	assert.equal(res.headers.get('cache-control'), PRIVATE, `${label}: Cache-Control`);
	await res.arrayBuffer();
}

const month = new Date().toISOString().slice(0, 7);

describe('SS-08: Cache-Control private, no-store on personalized responses', () => {
	test('bearer API: successful personal and team responses', async () => {
		const cases: Array<[string, string, Record<string, string>, string | undefined, number]> = [
			['GET', '/api/me', bearer(member), undefined, 200],
			['GET', '/api/data', bearer(member), undefined, 200],
			['GET', '/api/team-insights?days=7', bearer(member), undefined, 200],
			['GET', `/api/team/budget?monthKey=${month}`, bearer(member), undefined, 200],
			['GET', '/api/repos/acme/widget/ai-spend', bearer(member), undefined, 200],
			['POST', '/api/upload', bearer(member),
				JSON.stringify([{ day: '2026-03-01', model: 'm', workspaceId: 'w', machineId: 'x', inputTokens: 1, outputTokens: 1, interactions: 1 }]), 200],
			['POST', '/api/fluency-score', bearer(member), JSON.stringify({ overallStage: 2, categories: [] }), 200],
		];
		for (const [method, path, headers, body, status] of cases) {
			await expectPrivate(`${method} ${path}`, await app.request(path, { method, headers, body }), status);
		}
	});

	test('bearer API: auth rejections, admin denials, validation errors and oversized bodies', async () => {
		const noAuth = { 'Content-Type': 'application/json' };
		const cases: Array<[string, string, Record<string, string>, string | undefined, number]> = [
			['GET', '/api/me', noAuth, undefined, 401],
			['GET', '/api/team-insights', { Authorization: 'Bearer gho_fixture00000000000000000000000000000-cache-control-unknown' }, undefined, 401],
			['POST', '/api/upload', noAuth, '[]', 401],
			['POST', '/api/upload', bearer(member), '{not json', 400],
			['POST', '/api/fluency-score', bearer(member), JSON.stringify({ overallStage: 9 }), 400],
			['GET', '/api/repos/acme/widget/ai-spend?period=bad', bearer(member), undefined, 400],
			['GET', `/api/admin/budget/members?monthKey=${month}`, bearer(member), undefined, 403],
			// The former admin API refuses even an admin.
			['GET', `/api/admin/budget/members?monthKey=${month}`, bearer(admin), undefined, 403],
			['PUT', '/api/team/budget', bearer(admin), JSON.stringify({ kind: 'tokens', limit: 1 }), 403],
			['POST', '/api/upload', noAuth, `[${' '.repeat(MAX_UPLOAD_BODY_BYTES)}]`, 413],
			['POST', '/api/fluency-score', noAuth, `[${' '.repeat(MAX_FLUENCY_SCORE_BODY_BYTES)}]`, 413],
		];
		for (const [method, path, headers, body, status] of cases) {
			await expectPrivate(`${method} ${path} → ${status}`, await app.request(path, { method, headers, body }), status);
		}
	});

	test('cookie pages and exports, for members, admins and signed-out visitors', async () => {
		const cases: Array<[string, Record<string, string>, number]> = [
			['/dashboard', cookie(member), 200],
			['/team?days=7', cookie(member), 200],
			['/team/export?format=json', cookie(member), 200],
			['/team/export?format=csv', cookie(member), 200],
			['/ai-spend', cookie(member), 200],
			['/admin', cookie(admin), 200],
			['/team', cookie(admin), 200],
			// Denied or signed out: the redirect must not be cached either.
			['/admin', cookie(member), 302],
			['/team', {}, 302],
			['/team/export?format=csv', {}, 302],
			['/dashboard', {}, 200],
		];
		for (const [path, headers, status] of cases) {
			await expectPrivate(`GET ${path}`, await app.request(path, { headers }), status);
		}
	});

	test('admin forms: success, refusals and validation errors', async () => {
		const form = (user: UserRow | null, fields: Record<string, string>, csrf = true): RequestInit => {
			const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' };
			const body = new URLSearchParams(fields);
			if (user) {
				const session = encodeSession(makeClaims(user.id));
				headers.Cookie = `${COOKIE_NAME}=${session}`;
				if (csrf) body.set('csrf', csrfTokenForSession(session));
			}
			return { method: 'POST', headers, body: body.toString() };
		};
		const cases: Array<[string, RequestInit, number]> = [
			['/admin/team-budget', form(admin, { kind: 'tokens', limit: '1000', monthKey: month }), 200],
			['/admin/team-budget', form(admin, { kind: 'tokens', limit: 'x' }), 400],
			['/admin/team-budget/clear', form(admin, { kind: 'tokens', monthKey: month }), 200],
			['/admin/digest/send', form(admin, {}), 502],
			['/admin/team-budget', form(member, { kind: 'tokens', limit: '1' }), 403],
			['/admin/team-budget', form(admin, { kind: 'tokens', limit: '1' }, false), 403],
			['/admin/team-budget', form(null, { kind: 'tokens', limit: '1' }), 401],
		];
		for (const [path, init, status] of cases) {
			await expectPrivate(`POST ${path} → ${status}`, await app.request(path, init), status);
		}
	});
});
