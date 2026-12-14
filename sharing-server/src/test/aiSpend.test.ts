/**
 * Tests for the repo AI-spend ingest the GitHub Action posts to
 * (POST/GET /api/repos/:owner/:repo/ai-spend — docs/specs/pr-ai-cost-action.md).
 *
 * Same fixture pattern as uploadSchema.test.ts: isolated temporary SQLite via LOCAL_DATA_DIR,
 * GitHub token validation stubbed through globalThis.fetch — never a live network call.
 */
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { validateAiSpendReport } from '../validation/aiSpendSchema.js';
import { closeDb, getDb, upsertUser } from '../db.js';
import { api } from '../routes/api.js';

const app = new Hono().route('/api', api);
const realFetch = globalThis.fetch;
const originalEnv = { LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR, ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS, ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG };
let dataDir: string;

before(() => {
	dataDir = mkdtempSync(join(process.cwd(), '.ai-spend-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ALLOWED_GITHUB_ORG;
});

beforeEach(() => {
	getDb().exec('DELETE FROM repo_ai_spend; DELETE FROM users;');
});

afterEach(() => { globalThis.fetch = realFetch; });

after(() => {
	closeDb();
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

/** Stub GitHub auth so the bearer token resolves to the given user. */
function stubAuth(userId: number, login: string) {
	upsertUser(userId, login, login, null);
	globalThis.fetch = async () => Response.json({ id: userId, login, name: login, avatar_url: 'https://example.test/a' });
}

const headersFor = (token: string) => ({ Authorization: `Bearer gho_fixture00000000000000000000000000000-${token}`, 'Content-Type': 'application/json' });

const validReport = {
	period: '2026-11',
	prNumber: 2805,
	windowDays: 30,
	sessions: 5,
	interactions: 42,
	tokens: 812_000,
	estimatedCostUsd: 2.5,
	copilotCredits: 2.5,
	corrections: 4,
	workItems: 1,
	cloudAgentCredits: 1.25,
	generatedAt: '2026-11-29T12:00:00.000Z',
	clientVersion: '0.8.1',
};

describe('validateAiSpendReport', () => {
	test('accepts a full report and a minimal repo-level one', () => {
		assert.equal(validateAiSpendReport(validReport), null);
		assert.equal(validateAiSpendReport({ period: '2026-11', windowDays: 30, sessions: 0, interactions: 0, tokens: 0 }), null);
	});

	test('rejects non-objects, unknown fields and bad values', () => {
		assert.match(validateAiSpendReport([])!, /must be a JSON object/);
		assert.match(validateAiSpendReport({ ...validReport, sessionTitles: ['leak'] })!, /"sessionTitles" is not an accepted field/);
		assert.match(validateAiSpendReport({ ...validReport, period: '2026-13' })!, /"period"/);
		assert.match(validateAiSpendReport({ ...validReport, period: '2026-11-01' })!, /"period"/);
		assert.match(validateAiSpendReport({ ...validReport, prNumber: 0 })!, /"prNumber"/);
		assert.match(validateAiSpendReport({ ...validReport, prNumber: 2.5 })!, /"prNumber"/);
		assert.match(validateAiSpendReport({ ...validReport, windowDays: 0 })!, /"windowDays"/);
		assert.match(validateAiSpendReport({ ...validReport, tokens: -1 })!, /"tokens"/);
		assert.match(validateAiSpendReport({ ...validReport, tokens: '812000' })!, /"tokens"/);
		assert.match(validateAiSpendReport({ ...validReport, estimatedCostUsd: Number.NaN })!, /"estimatedCostUsd"/);
		assert.match(validateAiSpendReport({ ...validReport, estimatedCostUsd: 1e9 })!, /"estimatedCostUsd"/);
		assert.match(validateAiSpendReport({ ...validReport, clientVersion: 42 })!, /"clientVersion"/);
		assert.match(validateAiSpendReport({ ...validReport, clientVersion: 'v'.repeat(65) })!, /"clientVersion"/);
	});
});

describe('POST /api/repos/:owner/:repo/ai-spend', () => {
	test('requires auth', async () => {
		const res = await app.request('/api/repos/acme/widget/ai-spend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(validReport) });
		assert.equal(res.status, 401);
	});

	test('stores a valid report, keyed by the authenticated user, and re-upload replaces it', async () => {
		stubAuth(990001, 'action-user');
		const headers = headersFor('token-a');
		const post = (body: unknown) => app.request('/api/repos/acme/widget/ai-spend', { method: 'POST', headers, body: JSON.stringify(body) });

		const first = await post(validReport);
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { ok: true });
		assert.equal(first.headers.get('cache-control'), 'private, no-store');

		let rows = getDb().prepare('SELECT * FROM repo_ai_spend').all() as unknown as Array<Record<string, unknown>>;
		assert.equal(rows.length, 1);
		assert.equal(rows[0].user_id, 1);
		assert.equal(rows[0].owner, 'acme');
		assert.equal(rows[0].repo, 'widget');
		assert.equal(rows[0].period, '2026-11');
		assert.equal(rows[0].pr_number, 2805);
		assert.equal(rows[0].tokens, 812_000);
		assert.equal(rows[0].estimated_cost_usd, 2.5);
		assert.equal(rows[0].client_version, '0.8.1');

		// Idempotent upsert: same key, new numbers — one row, updated values.
		const second = await post({ ...validReport, tokens: 900_000, sessions: 6 });
		assert.equal(second.status, 200);
		rows = getDb().prepare('SELECT * FROM repo_ai_spend').all() as unknown as Array<Record<string, unknown>>;
		assert.equal(rows.length, 1);
		assert.equal(rows[0].tokens, 900_000);

		// A repo-level row (no prNumber) is a separate key with pr_number = 0.
		const { prNumber: _omit, ...repoLevel } = validReport;
		assert.equal((await post(repoLevel)).status, 200);
		rows = getDb().prepare('SELECT * FROM repo_ai_spend ORDER BY pr_number').all() as unknown as Array<Record<string, unknown>>;
		assert.equal(rows.length, 2);
		assert.equal(rows[0].pr_number, 0);
		assert.equal(rows[1].pr_number, 2805);
	});

	test('rejects invalid slugs, bodies and fields with 400 and stores nothing', async () => {
		stubAuth(990002, 'validator');
		const headers = headersFor('token-b');
		const post = (path: string, body: unknown) => app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });

		assert.equal((await post('/api/repos/bad owner/widget/ai-spend', validReport)).status, 400);
		assert.equal((await post('/api/repos/acme/.hidden/ai-spend', validReport)).status, 400);
		assert.equal((await post('/api/repos/acme/widget/ai-spend', { ...validReport, prompt: 'secret' })).status, 400);
		assert.equal((await post('/api/repos/acme/widget/ai-spend', { ...validReport, period: 'November' })).status, 400);
		assert.equal((await post('/api/repos/acme/widget/ai-spend', 'not json')).status, 400);
		const rows = getDb().prepare('SELECT COUNT(*) AS n FROM repo_ai_spend').get() as unknown as { n: number };
		assert.equal(rows.n, 0);
	});
});

describe('GET /api/repos/:owner/:repo/ai-spend', () => {
	test('returns the identity-free team aggregate across uploaders, per period and per PR', async () => {
		stubAuth(990003, 'alice');
		globalThis.fetch = async () => Response.json({ id: 990003, login: 'alice', name: 'alice', avatar_url: 'https://example.test/a' });
		const postAs = async (token: string, githubId: number, body: unknown) => {
			globalThis.fetch = async () => Response.json({ id: githubId, login: `u${githubId}`, name: null, avatar_url: 'https://example.test/a' });
			return app.request('/api/repos/acme/widget/ai-spend', { method: 'POST', headers: headersFor(token), body: JSON.stringify(body) });
		};
		await postAs('t1', 990003, { ...validReport, tokens: 100, sessions: 1, estimatedCostUsd: 1 });
		// Second uploader, same repo+period+PR.
		upsertUser(990004, 'bob', 'bob', null);
		await postAs('t2', 990004, { ...validReport, tokens: 300, sessions: 2, estimatedCostUsd: 3, copilotCredits: 1 });
		// Same uploader, repo-level row and another period — must not leak into the aggregate.
		const { prNumber: _p, ...repoLevel } = validReport;
		await postAs('t1', 990003, { ...repoLevel, period: '2026-10', tokens: 9999 });

		globalThis.fetch = async () => Response.json({ id: 990003, login: 'alice', name: 'alice', avatar_url: 'https://example.test/a' });
		const res = await app.request('/api/repos/acme/widget/ai-spend?period=2026-11&pr=2805', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-t1' } });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const body = await res.json() as { owner: string; repo: string; period: string; prNumber: number; aggregate: Record<string, unknown> };
		assert.equal(body.owner, 'acme');
		assert.equal(body.prNumber, 2805);
		assert.deepEqual(body.aggregate, {
			sessions: 3, interactions: 84, tokens: 400, estimatedCostUsd: 4,
			copilotCredits: 3.5, corrections: 8, workItems: 2, cloudAgentCredits: 2.5, uploaders: 2,
		});
		// No per-user rows or logins in the payload.
		assert.ok(!JSON.stringify(body).includes('bob'));

		// Repo-level (no pr) aggregate for the same period is empty; the 2026-10 row lands under its own period.
		const repoRes = await app.request('/api/repos/acme/widget/ai-spend?period=2026-11', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-t1' } });
		const repoBody = await repoRes.json() as { aggregate: Record<string, unknown> };
		assert.equal(repoBody.aggregate.uploaders, 0);
		assert.equal(repoBody.aggregate.tokens, 0);
		assert.ok(!('prNumber' in repoBody));
		const octRes = await app.request('/api/repos/acme/widget/ai-spend?period=2026-10', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-t1' } });
		assert.equal((await octRes.json() as { aggregate: { tokens: number } }).aggregate.tokens, 9999);

		// Bad params.
		assert.equal((await app.request('/api/repos/acme/widget/ai-spend?period=2026-13', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-t1' } })).status, 400);
		assert.equal((await app.request('/api/repos/acme/widget/ai-spend?pr=abc', { headers: { Authorization: 'Bearer gho_fixture00000000000000000000000000000-t1' } })).status, 400);
		// Unauthenticated.
		assert.equal((await app.request('/api/repos/acme/widget/ai-spend?period=2026-11')).status, 401);
	});
});
