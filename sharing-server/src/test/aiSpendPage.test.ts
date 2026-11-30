/**
 * Tests for the dashboard "AI spend" panel (GET /ai-spend) — the page that renders the
 * repo_ai_spend aggregates reported through POST /api/repos/:owner/:repo/ai-spend.
 *
 * Same fixture pattern as teamDashboard.test.ts: isolated temporary SQLite via LOCAL_DATA_DIR,
 * cookie sessions via encodeSession — no network, no production database. The privacy
 * assertions mirror sharing-server/AGENTS.md: repository labels appear only as team
 * aggregates with an uploader count plus the viewer's own share; no peer identity sentinels.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, upsertRepoAiSpend, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { buildAiSpendPageData, renderAiSpendPage } from '../routes/aiSpendPage.js';
import { getRepoAiSpendBreakdown, getRepoAiSpendForUser } from '../db.js';

const app = createApp();

// Peer identity must never appear on this page, in any form.
const SENTINELS = ['PEER_LOGIN_SENTINEL', 'PEER_NAME_SENTINEL', 'PEER_AVATAR_SENTINEL', 'PEER_USER_ID_SENTINEL'];

let dataDir: string;
let viewer: UserRow;
let peer: UserRow;
const previousDataDir = process.env.LOCAL_DATA_DIR;
const previousAdmins = process.env.ADMIN_GITHUB_LOGINS;

function cookie(user: UserRow): string {
	return `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}`;
}

async function request(path: string, user: UserRow = viewer): Promise<Response> {
	return app.request(path, { headers: { Cookie: cookie(user) } });
}

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'ai-spend-page-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ADMIN_GITHUB_LOGINS;
	viewer = upsertUser(991001, 'viewer', 'Viewer', null);
	peer = upsertUser(991002, 'PEER_LOGIN_SENTINEL', 'PEER_NAME_SENTINEL', 'https://example.test/PEER_AVATAR_SENTINEL');
});

beforeEach(() => {
	getDb().exec('DELETE FROM repo_ai_spend; DELETE FROM usage_uploads;');
	getDb().exec('DELETE FROM users WHERE github_id NOT IN (991001, 991002);');
});

after(() => {
	closeDb();
	if (previousDataDir === undefined) delete process.env.LOCAL_DATA_DIR;
	else process.env.LOCAL_DATA_DIR = previousDataDir;
	if (previousAdmins === undefined) delete process.env.ADMIN_GITHUB_LOGINS;
	else process.env.ADMIN_GITHUB_LOGINS = previousAdmins;
	rmSync(dataDir, { recursive: true, force: true });
});

function seedReports(): void {
	upsertRepoAiSpend(viewer.id, 'acme', 'widget', {
		period: '2026-11', windowDays: 30, sessions: 2, interactions: 10, tokens: 100_000,
		estimatedCostUsd: 1, copilotCredits: 1, corrections: 1, workItems: 1, clientVersion: '0.8.1',
	});
	upsertRepoAiSpend(peer.id, 'acme', 'widget', {
		period: '2026-11', windowDays: 30, sessions: 3, interactions: 32, tokens: 300_000,
		estimatedCostUsd: 3, copilotCredits: 2, corrections: 3, workItems: 2, clientVersion: '0.8.1',
	});
	// A PR-keyed row and another period must not leak into the repo-level panel.
	upsertRepoAiSpend(peer.id, 'acme', 'widget', {
		period: '2026-11', prNumber: 2805, windowDays: 30, sessions: 9, interactions: 9, tokens: 999_999,
		estimatedCostUsd: 9, copilotCredits: 9, corrections: 9, workItems: 9,
	});
	upsertRepoAiSpend(peer.id, 'acme', 'other', {
		period: '2026-10', windowDays: 30, sessions: 5, interactions: 5, tokens: 500_000,
		estimatedCostUsd: 5, copilotCredits: 5, corrections: 5, workItems: 5,
	});
}

describe('GET /ai-spend (dashboard panel)', () => {
	test('redirects to /dashboard when unauthenticated', async () => {
		const res = await app.request('/ai-spend');
		assert.equal(res.status, 302);
		assert.equal(res.headers.get('location'), '/dashboard');
	});

	test('rejects a malformed period', async () => {
		const res = await request('/ai-spend?period=November');
		assert.equal(res.status, 400);
	});

	test('renders team aggregates per repo with uploader count and the viewer share, no peer identity', async () => {
		seedReports();
		const res = await request('/ai-spend?period=2026-11');
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const html = await res.text();

		// Repo label as a team aggregate, with the link, and the merged numbers.
		assert.ok(html.includes('acme/widget'), 'repo label present');
		// Assert on the attribute form (href="...") rather than a bare full URL, so the
		// check cannot be read as an incomplete-URL-substring sanitization pattern.
		assert.ok(html.includes('href="https://github.com/acme/widget"'), 'repo links to GitHub');
		assert.ok(html.includes('id="ai-spend-table"'), 'table rendered');
		// Team: sessions 2+3=5, tokens 400,000, cost $4.00, credits 3, corrections 4, work items 3, uploaders 2.
		assert.ok(html.includes('<td>5</td>'), 'team sessions summed');
		assert.ok(html.includes('400,000'), 'team tokens summed');
		assert.ok(html.includes('$4.00'), 'team cost summed');
		assert.ok(html.includes('<td>2</td>'), 'distinct uploader count');
		// The viewer's own share of the repo cost: 1 / 4 = 25.0%.
		assert.ok(html.includes('25.0%'), 'viewer share shown');
		// PR-keyed rows and other periods stay out of the repo-level panel.
		assert.ok(!html.includes('999,999'), 'PR-keyed row excluded');
		assert.ok(!html.includes('acme/other'), 'other-period repo excluded');
		// Privacy: no peer identity in any form.
		for (const sentinel of SENTINELS) {
			assert.ok(!html.includes(sentinel), `leaked ${sentinel}`);
		}
		// Header navigation links to the page.
		const dash = await request('/dashboard');
		assert.ok((await dash.text()).includes('href="/ai-spend"'), 'dashboard nav links to the panel');
	});

	test('empty period renders the empty state', async () => {
		const res = await request('/ai-spend?period=2026-01');
		assert.equal(res.status, 200);
		const html = await res.text();
		assert.ok(html.includes('No AI-spend reports for 2026-01 yet'));
		assert.ok(!html.includes('id="ai-spend-table"'));
	});
});

describe('buildAiSpendPageData / renderAiSpendPage (pure)', () => {
	test('merges own rows into shares and shifts periods; escapes repo labels', () => {
		const breakdown = getRepoAiSpendBreakdown('2026-11');
		seedReports();
		const rows = getRepoAiSpendBreakdown('2026-11');
		const own = getRepoAiSpendForUser(viewer.id, '2026-11');
		const data = buildAiSpendPageData(rows, own, '2026-11');
		assert.equal(data.prevPeriod, '2026-10');
		assert.equal(data.nextPeriod, '2026-12');
		assert.equal(data.rows.length, 1);
		assert.equal(data.rows[0].ownCostUsd, 1);
		assert.equal(data.rows[0].ownSharePercent, 25);
		assert.equal(data.totals.estimatedCostUsd, 4);
		assert.equal(data.totals.tokens, 400_000);
		assert.equal(breakdown.length, 0, 'before seeding: empty (cleaned in beforeEach)');

		const html = renderAiSpendPage(data, 'nonce123');
		assert.ok(html.includes('nonce="nonce123"'));
		assert.ok(!html.includes('{{'));

		// A hostile owner/repo slug is rendered as text, never linked.
		const hostile = buildAiSpendPageData([{
			owner: 'a"><script>', repo: 'x', uploaders: 1, sessions: 1, interactions: 1, tokens: 1,
			estimatedCostUsd: 1, copilotCredits: 0, corrections: 0, workItems: 0, cloudAgentCredits: 0,
		}], [], '2026-11');
		const hostileHtml = renderAiSpendPage(hostile, 'n');
		assert.ok(!hostileHtml.includes('<script>'), 'repo label escaped');
		assert.ok(!hostileHtml.includes('href="https://github.com/a"'), 'no link for invalid slug');
	});
});
