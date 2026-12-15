/**
 * Tests for the team budget on the sharing server (issue #2804, team side —
 * docs/specs/budgets-alerts.md §3):
 *  - the additive migration creates team_budgets / audit_log / digest_state
 *  - POST /admin/team-budget (cookie form): payload validation, admin-only (403 non-admin,
 *    401 unauth), upsert + audit-log entry, state semantics (defaults 80/100, custom
 *    thresholds, both-kinds highest-pct-wins with cost winning ties)
 *  - POST /admin/team-budget/clear: admin-only clear + audit
 *  - the former admin API (PUT/DELETE /api/team/budget, GET /api/admin/budget/members)
 *    refuses every bearer token, an admin's included
 *  - GET /api/team/budget: any member reads the team aggregate; null when unset
 *  - per-member proximity: admin-only on /admin, sorted by pct desc; never present in the
 *    member team projection or the /team HTML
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
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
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
const monthDay = new Date().toISOString().slice(0, 10);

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

/** Posts an /admin form as `user`'s signed-in browser would: same-origin, with the session's CSRF token. */
async function adminForm(path: string, user: UserRow | undefined, fields: Record<string, string>): Promise<Response> {
	const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' };
	const form = new URLSearchParams(fields);
	if (user) {
		const session = encodeSession(makeClaims(user.id));
		headers.Cookie = `${COOKIE_NAME}=${session}`;
		form.set('csrf', csrfTokenForSession(session));
	}
	return app.request(path, { method: 'POST', headers, body: form.toString() });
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

describe('team budget admin forms', () => {
	test('POST /admin/team-budget rejects unauthenticated (401) and non-admin (403)', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const noAuth = await adminForm('/admin/team-budget', undefined, { kind: 'tokens', limit: '1000' });
		assert.equal(noAuth.status, 401);
		const nonAdmin = await adminForm('/admin/team-budget', member, { kind: 'tokens', limit: '1000' });
		assert.equal(nonAdmin.status, 403);
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null, 'no budget was written');
	});

	test('POST /admin/team-budget validates the form and rejects bad values with 400', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		for (const fields of <Array<Record<string, string>>>[
			{},
			{ kind: 'bogus', limit: '10' },
			{ kind: 'tokens', limit: '-1' },
			{ kind: 'tokens', limit: 'ten' },
			{ kind: 'tokens', limit: '10', monthKey: 'not-a-month' },
			{ kind: 'tokens', limit: '10', warningPct: '150' },
		]) {
			const res = await adminForm('/admin/team-budget', admin, fields);
			assert.equal(res.status, 400, JSON.stringify(fields));
		}
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null, 'no budget was written');
	});

	test('an admin sets the budget through the form: upsert, audit entry, page shows it', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const res = await adminForm('/admin/team-budget', admin, { kind: 'tokens', limit: '10000', monthKey, warningPct: '', exceededPct: '' });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const html = await res.text();
		assert.match(html, /Team budget for \d{4}-\d{2} saved\./);
		assert.ok(html.includes('id="admin-actions-card"'));
		const status = computeTeamBudgetStatus(monthKey).budget;
		assert.ok(status);
		assert.equal(status.kind, 'tokens');
		assert.equal(status.spent, 4_500);
		assert.equal(status.pct, 45);
		assert.equal(status.state, 'ok');
		assert.equal(status.warningThresholdPct, 80, 'empty threshold fields use the defaults');

		const entry = getRecentAuditLog(5).find(a => a.action === 'team-budget.upsert');
		assert.ok(entry, 'audit entry written');
		assert.equal(entry.actor, 'budget-admin');
		const detail = JSON.parse(entry.detail_json!);
		assert.equal(detail.kind, 'tokens');
		assert.equal(detail.limit, 10_000);
		assert.equal(detail.monthKey, monthKey);

		// Upserting the same (month, kind) replaces the row instead of duplicating it.
		const again = await adminForm('/admin/team-budget', admin, { kind: 'tokens', limit: '20000', warningPct: '50', exceededPct: '90' });
		assert.equal(again.status, 200);
		const rows = getDb().prepare('SELECT COUNT(*) AS n FROM team_budgets WHERE month_key = ?').get(monthKey) as { n: number };
		assert.equal(rows.n, 1);
		const updated = computeTeamBudgetStatus(monthKey).budget!;
		assert.equal(updated.limit, 20_000);
		assert.equal(updated.pct, 22.5);
		assert.equal(updated.warningThresholdPct, 50);
		assert.equal(updated.exceededThresholdPct, 90);
	});

	test('GET /api/team/budget is readable by any member and null when unset', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const unset = await apiRequest('GET', '/api/team/budget', member);
		assert.equal(unset.status, 200);
		assert.equal(unset.headers.get('cache-control'), 'private, no-store');
		const unsetBody = await unset.json() as { budget: unknown };
		assert.equal(unsetBody.budget, null);

		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });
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

	test('POST /admin/team-budget/clear clears a kind, audits, and is admin-only', async () => {
		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });
		const nonAdmin = await adminForm('/admin/team-budget/clear', member, { kind: 'tokens', monthKey });
		assert.equal(nonAdmin.status, 403);
		assert.ok(computeTeamBudgetStatus(monthKey).budget, 'non-admin clear must not clear');

		const badKind = await adminForm('/admin/team-budget/clear', admin, { kind: 'bogus', monthKey });
		assert.equal(badKind.status, 400);
		const badMonth = await adminForm('/admin/team-budget/clear', admin, { kind: 'tokens', monthKey: '2026-13' });
		assert.equal(badMonth.status, 400);

		const res = await adminForm('/admin/team-budget/clear', admin, { kind: 'tokens', monthKey });
		assert.equal(res.status, 200);
		assert.match(await res.text(), /cleared\./);
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null);
		assert.ok(getRecentAuditLog(5).some(a => a.action === 'team-budget.delete' && a.actor === 'budget-admin'));
	});

	test('the admin forms refuse a missing, forged or other-session CSRF token and cross-site posts', async () => {
		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const session = encodeSession(makeClaims(admin.id));
		const other = encodeSession(makeClaims(member.id));
		const post = (csrf: string | undefined, extra: Record<string, string> = {}) => {
			const form = new URLSearchParams({ kind: 'tokens', limit: '1234' });
			if (csrf !== undefined) form.set('csrf', csrf);
			return app.request('/admin/team-budget', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `${COOKIE_NAME}=${session}`, 'Sec-Fetch-Site': 'same-origin', ...extra },
				body: form.toString(),
			});
		};
		assert.equal((await post(undefined)).status, 403, 'missing token');
		assert.equal((await post('forged')).status, 403, 'forged token');
		assert.equal((await post(csrfTokenForSession(other))).status, 403, "another session's token");
		assert.equal((await post(csrfTokenForSession(session), { 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'cross-site');
		assert.equal((await post(csrfTokenForSession(session), { 'Sec-Fetch-Site': 'same-site' })).status, 403, 'same-site');
		assert.equal((await post(csrfTokenForSession(session), { Origin: 'https://attacker.example' })).status, 403, 'foreign Origin');
		assert.equal(computeTeamBudgetStatus(monthKey).budget, null, 'nothing was written');
		assert.ok(!getRecentAuditLog(20).some(a => a.action === 'team-budget.upsert' && JSON.parse(a.detail_json ?? '{}').limit === 1234), 'refusals are not audited as changes');
	});

	test('the former admin API refuses every bearer token, an admin\'s included, and changes nothing', async () => {
		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });
		const calls: Array<[string, string, unknown?]> = [
			['PUT', '/api/team/budget', { kind: 'tokens', limit: 1 }],
			['DELETE', '/api/team/budget?kind=tokens'],
			['GET', '/api/admin/budget/members'],
			['POST', '/api/admin/digest/send', {}],
		];
		for (const [method, path, body] of calls) {
			for (const who of [admin, member, undefined]) {
				const res = await apiRequest(method, path, who, body);
				assert.equal(res.status, 403, `${method} ${path} as ${who?.github_login ?? 'anonymous'}`);
				assert.equal(res.headers.get('cache-control'), 'private, no-store');
				const json = await res.json() as { code?: string };
				assert.equal(json.code, 'admin_dashboard_only');
				assert.ok(!JSON.stringify(json).includes(PEER_LOGIN));
			}
		}
		assert.equal(computeTeamBudgetStatus(monthKey).budget?.limit, 10_000, 'the budget was neither changed nor cleared');
	});
});

// ── HTML surfaces ──────────────────────────────────────────────────────────────

describe('team budget dashboard surfaces', () => {
	test('/team renders the budget card with team aggregates only, and nothing when unset', async () => {
		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });
		const res = await app.request('/team', { headers: { Cookie: cookie(member) } });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		const html = await res.text();
		assert.ok(html.includes('id="team-budget-card"'), 'card rendered when a budget is set');
		assert.ok(html.includes('Team budget'));
		assert.ok(html.includes('4.5K / 10.0K'), 'spent / limit rendered');
		assert.ok(html.includes('45.0%'));
		assert.ok(html.includes('budget-state-ok'));
		for (const sentinel of [PEER_LOGIN, PEER_NAME, 'PEER_WORKSPACE_SENTINEL', 'PEER_MACHINE_SENTINEL', 'PEER_MACHINE_NAME_SENTINEL']) {
			assert.ok(!html.includes(sentinel), `member page leaked ${sentinel}`);
		}
		const workspaceLabel = 'PEER_WORKSPACE_NAME_SENTINEL';
		const repositoryTable = html.split('id="team-repository-table"')[1]?.split('</table>')[0];
		assert.ok(repositoryTable?.includes(workspaceLabel), 'workspace name appears in team aggregates');
		for (const [id, end] of [['team-member-table', '</table>'], ['team-daily-numbers', '</details>'], ['team-budget-card', '</section>']]) {
			const section = html.split(`id="${id}"`)[1]?.split(end)[0];
			assert.ok(section, `${id} is rendered`);
			assert.ok(!section.includes(workspaceLabel), `${id} exposes a peer workspace label`);
		}
		assert.ok(!html.includes('admin-budget-members'), 'proximity table is admin-only');

		// Export keeps the allowlisted projection: no budget card data in the JSON either.
		const exportRes = await app.request('/team/export?format=json', { headers: { Cookie: cookie(member) } });
		const exportJson = await exportRes.json() as Record<string, unknown>;
		assert.ok(!('budget' in exportJson), 'team export projection unchanged');
		const csv = await (await app.request('/team/export?format=csv', { headers: { Cookie: cookie(member) } })).text();
		assert.ok(!csv.includes(workspaceLabel), 'CSV contains no workspace labels');

		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const unsetRes = await app.request('/team', { headers: { Cookie: cookie(member) } });
		const unsetHtml = await unsetRes.text();
		assert.ok(!unsetHtml.includes('id="team-budget-card"'), 'renders nothing when no budget is set');
	});

	test('/admin shows the named per-member proximity table to admins only', async () => {
		setTeamBudget('budget-admin', { kind: 'tokens', limit: 10_000 });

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
		assert.ok(table.indexOf(PEER_LOGIN) < table.indexOf('budget-member'), 'sorted by pct, highest first');
		assert.ok(html.includes('action="/admin/team-budget"'), 'admin actions are forms on /admin');
		assert.match(html, /name="csrf" value="[^"]+"/);

		clearTeamBudget('budget-admin', monthKey, 'tokens');
		const unsetRes = await app.request('/admin', { headers: { Cookie: cookie(admin) } });
		const unsetHtml = await unsetRes.text();
		assert.ok(unsetHtml.includes('id="admin-budget-card"'), 'card shell still renders');
		assert.ok(!unsetHtml.includes('id="admin-budget-members"'), 'no proximity table without a budget');
		assert.ok(unsetHtml.includes('No team budget set'));
	});
});
