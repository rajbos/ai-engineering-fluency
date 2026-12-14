/**
 * Tests for the team budget on the sharing server (issue #2804, team side —
 * docs/specs/budgets-alerts.md §3):
 *  - the additive migration creates team_budgets / audit_log / digest_state
 *  - PUT /api/team/budget: payload validation, admin-only (403 non-admin, 401 unauth),
 *    upsert + audit-log entry, state semantics (defaults 80/100, custom thresholds,
 *    both-kinds highest-pct-wins with cost winning ties)
 *  - DELETE /api/team/budget: admin-only clear + audit
 *  - GET /api/team/budget: any member reads the team aggregate; null when unset
 *  - GET /api/admin/budget/members: admin-only per-member proximity, sorted by pct desc;
 *    never present in the member team projection or the /team HTML
 *  - /team renders the "Team budget" card (team aggregate only) when set, nothing when
 *    unset; /admin renders the named proximity table to admins only
 *
 * Uses a real node:sqlite database in a temp directory via LOCAL_DATA_DIR and a mocked
 * GitHub /user endpoint for bearer auth — no live GitHub, no production data.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import {
	closeDb, getDb, upsertUpload, upsertUser,
	getRecentAuditLog,
	type UserRow,
} from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { currentUtcPeriod } from '../validation/aiSpendSchema.js';
import {
	computeTeamBudgetStatus,
	setTeamBudget,
	clearTeamBudget,
	validateTeamBudgetPayload,
	budgetStateForPct,
} from '../teamBudget.js';

// ── fetch mock (GitHub /user for bearer auth; everything else passes through) ────

const realFetch = globalThis.fetch;
const tokenUsers = new Map<string, { id: number; login: string }>();
let tokenSeq = 0;

function tokenFor(user: UserRow): string {
	const token = `gho_fixture00000000000000000000000000000-tok-budget-${user.github_login}-${tokenSeq++}`;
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

// ── suite setup ────────────────────────────────────────────────────────────────

const app = createApp();
let dataDir: string;
let admin: UserRow;
let member: UserRow;
let peer: UserRow;
const PEER_LOGIN = 'PEER_LOGIN_SENTINEL';
const PEER_NAME = 'PEER_NAME_SENTINEL';
const monthKey = currentUtcPeriod();
const monthDay = `${monthKey}-15`;

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-team-budget-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	installFetchMock();

	admin = upsertUser(920001, 'budget-admin', 'Admin Name', null);
	member = upsertUser(920002, 'budget-member', 'Member Name', null);
	peer = upsertUser(920003, PEER_LOGIN, PEER_NAME, null);
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);

	// Current-month uploads: member 1500 tokens ($1.50), peer 3000 tokens ($2.50).
	upsertUpload(member.id, {
		day: monthDay, model: 'member-model', workspaceId: 'member-ws', machineId: 'member-machine',
		inputTokens: 1000, outputTokens: 500, interactions: 3, estimatedCostUsd: 1.5,
	});
	upsertUpload(peer.id, {
		day: monthDay, model: 'peer-model', workspaceId: 'PEER_WORKSPACE_SENTINEL', machineId: 'PEER_MACHINE_SENTINEL',
		workspaceName: 'PEER_WORKSPACE_NAME_SENTINEL', machineName: 'PEER_MACHINE_NAME_SENTINEL',
		inputTokens: 3000, outputTokens: 0, interactions: 5, estimatedCostUsd: 2.5,
	});
	// A last-month upload must not count toward the current month's spend.
	upsertUpload(member.id, {
		day: '2000-01-15', model: 'old-model', workspaceId: 'old-ws', machineId: 'old-machine',
		inputTokens: 999_999, outputTokens: 0, interactions: 1,
	});
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

async function apiRequest(method: string, path: string, user?: UserRow, body?: unknown): Promise<Response> {
	const headers: Record<string, string> = {};
	if (user) { headers['Authorization'] = `Bearer ${tokenFor(user)}`; }
	if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
	return app.request(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

function cookie(user: UserRow): string {
	return `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}`;
}

// ── migration ──────────────────────────────────────────────────────────────────

describe('team budget migration', () => {
	test('creates team_budgets, audit_log and digest_state tables', () => {
		const tables = (getDb()
			.prepare("SELECT name FROM sqlite_master WHERE type='table'")
			.all() as Array<{ name: string }>).map(r => r.name);
		for (const table of ['team_budgets', 'audit_log', 'digest_state']) {
			assert.ok(tables.includes(table), `missing table ${table}`);
		}
		// The budget table enforces the kind allowlist and one row per (month, kind).
		assert.throws(() => getDb().prepare(
			"INSERT INTO team_budgets (month_key, limit_kind, limit_value, created_by) VALUES ('2026-11', 'bogus', 10, 'x')",
		).run(), /CHECK/i);
	});
});

// ── validation & state semantics (pure, no HTTP) ──────────────────────────────

describe('validateTeamBudgetPayload / budgetStateForPct', () => {
	test('rejects non-objects, unknown fields, bad kinds, bad limits and bad months', () => {
		assert.equal(validateTeamBudgetPayload(null).ok, false);
		assert.equal(validateTeamBudgetPayload([]).ok, false);
		assert.equal(validateTeamBudgetPayload({}).ok, false, 'kind and limit are required');
		assert.equal(validateTeamBudgetPayload({ kind: 'bogus', limit: 10 }).ok, false);
		assert.equal(validateTeamBudgetPayload({ kind: 'tokens', limit: -1 }).ok, false);
		assert.equal(validateTeamBudgetPayload({ kind: 'tokens', limit: 0 }).ok, false);
		assert.equal(validateTeamBudgetPayload({ kind: 'tokens', limit: 10, extra: 1 }).ok, false, 'closed allowlist');
		assert.equal(validateTeamBudgetPayload({ kind: 'tokens', limit: 10, monthKey: '2026-13' }).ok, false);
		assert.equal(validateTeamBudgetPayload({ kind: 'cost_usd', limit: 10, warningPct: 0 }).ok, false);
		assert.equal(validateTeamBudgetPayload({ kind: 'cost_usd', limit: 10, exceededPct: 101 }).ok, false);
		const ok = validateTeamBudgetPayload({ kind: 'tokens', limit: 1000, monthKey: '2026-11', warningPct: 70, exceededPct: 90 });
		assert.ok(ok.ok);
		if (ok.ok) {
			assert.deepEqual(ok.value, { kind: 'tokens', limit: 1000, monthKey: '2026-11', warningPct: 70, exceededPct: 90 });
		}
	});

	test('state mapping follows the shared budgetStateForPct semantics (defaults 80/100)', () => {
		assert.equal(budgetStateForPct(79.9, 80, 100), 'ok');
		assert.equal(budgetStateForPct(80, 80, 100), 'warning');
		assert.equal(budgetStateForPct(99.9, 80, 100), 'warning');
		assert.equal(budgetStateForPct(100, 80, 100), 'exceeded');
		assert.equal(budgetStateForPct(150, 80, 100), 'exceeded');
	});

	test('computeTeamBudgetStatus reports spent vs limit for the current month and picks the higher pct (cost wins ties)', () => {
		// Seeded spend this month: 4500 tokens, $4.00.
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		clearTeamBudget('budget-admin', monthKey, 'cost_usd');
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null, 'unset renders as null');

		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });
		let status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.kind, 'tokens');
		assert.equal(status.limit, 10_000);
		assert.equal(status.spent, 4_500, 'last month\'s upload must not count');
		assert.equal(status.pct, 45);
		assert.equal(status.state, 'ok');
		assert.equal(status.monthKey, monthKey);
		assert.equal(status.period, 'month');

		// Cost at 80% beats tokens at 45% → cost becomes the active budget, in warning at the default 80.
		setTeamBudget('budget-admin', { kind: 'cost_usd', limit: 5 });
		status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.kind, 'cost');
		assert.equal(status.unit, 'USD');
		assert.equal(status.spent, 4);
		assert.equal(status.pct, 80);
		assert.equal(status.state, 'warning');

		// Custom thresholds: 90% with warning at 95 stays ok.
		setTeamBudget('budget-admin', { kind: 'cost_usd', limit: 4.4444, warningPct: 95, exceededPct: 100 });
		status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.pct, 90);
		assert.equal(status.state, 'ok');
		assert.equal(status.warningThresholdPct, 95);

		// Over the exceeded threshold → exceeded.
		setTeamBudget('budget-admin', { kind: 'cost_usd', limit: 4 });
		status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.pct, 100);
		assert.equal(status.state, 'exceeded');

		// Tie on pct → cost wins.
		setTeamBudget('budget-admin', { kind: 'tokens', limit: 4_500 }); // 100%
		setTeamBudget('budget-admin', { kind: 'cost_usd', limit: 4 });      // 100%
		status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.kind, 'cost', 'cost wins a pct tie');

		clearTeamBudget('budget-admin', monthKey, 'tokens');
		clearTeamBudget('budget-admin', monthKey, 'cost_usd');
	});
});

// ── HTTP routes ────────────────────────────────────────────────────────────────

describe('team budget API routes', () => {
	test('PUT /api/team/budget rejects unauthenticated (401) and non-admin (403)', async () => {
		const noAuth = await apiRequest('PUT', '/api/team/budget', undefined, { kind: 'tokens', limit: 1000 });
		assert.equal(noAuth.status, 401);
		const nonAdmin = await apiRequest('PUT', '/api/team/budget', member, { kind: 'tokens', limit: 1000 });
		assert.equal(nonAdmin.status, 403);
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null, 'no budget was written');
	});

	test('PUT validates the body and rejects bad payloads with 400', async () => {
		for (const body of [
			{},
			{ kind: 'bogus', limit: 10 },
			{ kind: 'tokens', limit: -1 },
			{ kind: 'tokens', limit: 10, extra: true },
			{ kind: 'tokens', limit: 10, monthKey: 'not-a-month' },
		]) {
			const res = await apiRequest('PUT', '/api/team/budget', admin, body);
			assert.equal(res.status, 400, JSON.stringify(body));
		}
	});

	test('admin PUT upserts, returns the team status and writes an audit entry', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const res = await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const body = await res.json() as { monthKey: string; budget: { kind: string; spent: number; pct: number; state: string } };
		assert.equal(body.monthKey, monthKey);
		assert.equal(body.budget.kind, 'tokens');
		assert.equal(body.budget.spent, 4_500);
		assert.equal(body.budget.pct, 45);
		assert.equal(body.budget.state, 'ok');

		const audit = getRecentAuditLog(5);
		const entry = audit.find(a => a.action === 'team-budget.upsert');
		assert.ok(entry, 'audit entry written');
		assert.equal(entry.actor, 'budget-admin');
		const detail = JSON.parse(entry.detail_json!);
		assert.equal(detail.kind, 'tokens');
		assert.equal(detail.limit, 10_000);
		assert.equal(detail.monthKey, monthKey);

		// Upserting the same (month, kind) replaces the row instead of duplicating it.
		const again = await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 20_000 });
		assert.equal(again.status, 200);
		const rows = getDb().prepare('SELECT COUNT(*) AS n FROM team_budgets WHERE month_key = ?').get(monthKey) as { n: number };
		assert.equal(rows.n, 1);
		const body2 = await again.json() as { budget: { limit: number; pct: number } };
		assert.equal(body2.budget.limit, 20_000);
		assert.equal(body2.budget.pct, 22.5);
	});

	test('GET /api/team/budget is readable by any member and null when unset', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const unset = await apiRequest('GET', '/api/team/budget', member);
		assert.equal(unset.status, 200);
		assert.equal(unset.headers.get('cache-control'), 'private, no-store');
		const unsetBody = await unset.json() as { budget: unknown };
		assert.equal(unsetBody.budget, null);

		await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });
		const res = await apiRequest('GET', '/api/team/budget', member);
		assert.equal(res.status, 200);
		const body = await res.json() as { monthKey: string; budget: { kind: string; spent: number; pct: number } };
		assert.equal(body.monthKey, monthKey);
		assert.equal(body.budget.kind, 'tokens');
		assert.equal(body.budget.spent, 4_500);
		// Team aggregate only: no per-member data in the member-readable response.
		assert.ok(!JSON.stringify(body).includes(PEER_LOGIN));

		const badMonth = await apiRequest('GET', '/api/team/budget?monthKey=2026-13', member);
		assert.equal(badMonth.status, 400);
	});

	test('DELETE /api/team/budget clears a kind, audits, and is admin-only', async () => {
		await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });
		const nonAdmin = await apiRequest('DELETE', '/api/team/budget?kind=tokens', member);
		assert.equal(nonAdmin.status, 403);
		assert.ok(computeTeamBudgetStatus(monthKey).budget, 'non-admin delete must not clear');

		const badKind = await apiRequest('DELETE', '/api/team/budget?kind=bogus', admin);
		assert.equal(badKind.status, 400);

		const res = await apiRequest('DELETE', '/api/team/budget?kind=tokens', admin);
		assert.equal(res.status, 200);
		const body = await res.json() as { budget: unknown };
		assert.equal(body.budget, null);
		const audit = getRecentAuditLog(5);
		assert.ok(audit.some(a => a.action === 'team-budget.delete' && a.actor === 'budget-admin'));
	});

	test('GET /api/admin/budget/members is admin-only, sorted by pct desc, with named rows', async () => {
		await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });

		const unauth = await apiRequest('GET', '/api/admin/budget/members');
		assert.equal(unauth.status, 401);
		const nonAdmin = await apiRequest('GET', '/api/admin/budget/members', member);
		assert.equal(nonAdmin.status, 403);

		const res = await apiRequest('GET', '/api/admin/budget/members', admin);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const body = await res.json() as {
			monthKey: string;
			budget: { kind: string; pct: number };
			members: Array<{ userId: number; login: string; spent: number; pct: number }>;
		};
		assert.equal(body.monthKey, monthKey);
		assert.equal(body.budget.kind, 'tokens');
		assert.deepEqual(
			body.members.map(m => [m.login, m.spent, m.pct]),
			[[PEER_LOGIN, 3000, 30], ['budget-member', 1500, 15]],
			'per-member proximity, highest pct first',
		);
		assert.equal(body.members[0].userId, peer.id);

		// The member team projection stays unchanged: no budget, no per-member rows.
		const insights = await apiRequest('GET', '/api/team-insights?days=30', member);
		const insightsText = JSON.stringify(await insights.json());
		assert.ok(!insightsText.includes(PEER_LOGIN), 'team projection must not carry peer logins');
		assert.ok(!insightsText.includes('"budget"'), 'team projection must not carry budget state');
	});
});

// ── HTML surfaces ──────────────────────────────────────────────────────────────

describe('team budget dashboard surfaces', () => {
	test('/team renders the budget card with team aggregates only, and nothing when unset', async () => {
		await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });
		const res = await app.request('/team', { headers: { Cookie: cookie(member) } });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const html = await res.text();
		assert.ok(html.includes('id="team-budget-card"'), 'card rendered when a budget is set');
		assert.ok(html.includes('Team budget'));
		assert.ok(html.includes('4.5K / 10.0K'), 'spent / limit rendered');
		assert.ok(html.includes('45.0%'));
		assert.ok(html.includes('budget-state-ok'));
		for (const sentinel of [PEER_LOGIN, PEER_NAME, 'PEER_WORKSPACE_SENTINEL', 'PEER_MACHINE_SENTINEL', 'PEER_WORKSPACE_NAME_SENTINEL']) {
			assert.ok(!html.includes(sentinel), `member page leaked ${sentinel}`);
		}
		assert.ok(!html.includes('admin-budget-members'), 'proximity table is admin-only');

		// Export keeps the allowlisted projection: no budget card data in the JSON either.
		const exportRes = await app.request('/team/export?format=json', { headers: { Cookie: cookie(member) } });
		const exportJson = await exportRes.json() as Record<string, unknown>;
		assert.ok(!('budget' in exportJson), 'team export projection unchanged');

		await apiRequest('DELETE', '/api/team/budget?kind=tokens', admin);
		const unsetRes = await app.request('/team', { headers: { Cookie: cookie(member) } });
		const unsetHtml = await unsetRes.text();
		assert.ok(!unsetHtml.includes('id="team-budget-card"'), 'renders nothing when no budget is set');
	});

	test('/admin shows the named per-member proximity table to admins only', async () => {
		await apiRequest('PUT', '/api/team/budget', admin, { kind: 'tokens', limit: 10_000 });

		const memberRes = await app.request('/admin', { headers: { Cookie: cookie(member) } });
		assert.equal(memberRes.status, 302, 'non-admin is redirected away from /admin');
		assert.ok(!((await memberRes.text()).includes('admin-budget-members')));

		const res = await app.request('/admin', { headers: { Cookie: cookie(admin) } });
		assert.equal(res.status, 200);
		const html = await res.text();
		assert.ok(html.includes('id="admin-budget-card"'));
		const table = html.split('id="admin-budget-members"')[1]?.split('</table>')[0] ?? '';
		assert.ok(table.includes(PEER_LOGIN), 'admin proximity table carries named rows');
		assert.ok(table.includes('30.0%'));
		assert.ok(table.includes('15.0%'));

		await apiRequest('DELETE', '/api/team/budget?kind=tokens', admin);
		const unsetRes = await app.request('/admin', { headers: { Cookie: cookie(admin) } });
		const unsetHtml = await unsetRes.text();
		assert.ok(unsetHtml.includes('id="admin-budget-card"'), 'card shell still renders');
		assert.ok(!unsetHtml.includes('id="admin-budget-members"'), 'no proximity table without a budget');
		assert.ok(unsetHtml.includes('No team budget set'));
	});
});
