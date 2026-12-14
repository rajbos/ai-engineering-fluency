/**
 * SS-11 (docs/SECURITY-TESTING.md): SQL injection and unsafe query construction.
 *
 *  1. Static guard: every `.prepare(...)` / `db.exec(...)` call in the server source passes
 *     a literal SQL string. Template interpolation is allowed only for the allowlisted
 *     names below (generated `?` placeholder lists and the constant migration columns);
 *     string concatenation and SQL held in a non-constant variable fail the test.
 *  2. Database fuzz: the string-taking db.ts functions receive injection payloads; they
 *     must be bound as data (stored or matched verbatim), never executed.
 *  3. HTTP fuzz: the query and path parameters the routes read receive the same payloads;
 *     no request may 500, change the schema or reach other users' rows.
 *
 * Isolated temporary SQLite via LOCAL_DATA_DIR, synthetic sentinels only, GitHub /user
 * stubbed through globalThis.fetch — no live network, no production data.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createApp } from '../app.js';
import {
	closeDb, getDb, upsertUser, upsertUpload, deleteUploadsForDays, logAudit, getRecentAuditLog,
	getTeamUsageDays, getTeamBreakdownRows, getTeamPracticeRows, getRepoAiSpendBreakdown,
	getRepoAiSpendForUser, getRepoAiSpendAggregate, getTeamBudgets, deleteTeamBudget,
	getTeamMonthSpend, getTeamMemberMonthSpend, getTeamDailyTotals, getUserByGithubId,
	type UserRow,
} from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';

// ── 1. static guard ──────────────────────────────────────────────────────────

/**
 * Template-literal interpolations allowed inside SQL. Each is safe by construction:
 *  - `placeholders`: `xs.map(() => '?').join(', ')` — only `?` markers, values are bound
 *    (the declaration shape is asserted below);
 *  - `column` / `type`: iterated from a constant `as const` tuple in the db.ts migration.
 * Adding a name here needs the same argument written next to it.
 */
const ALLOWED_INTERPOLATIONS = new Set(['placeholders', 'column', 'type']);

export interface SqlViolation { line: number; reason: string }

/** Index just past the string literal starting at `start` (a quote or backtick). */
function skipString(src: string, start: number): number {
	const quote = src[start];
	let i = start + 1;
	while (i < src.length) {
		const ch = src[i];
		if (ch === '\\') { i += 2; continue; }
		if (ch === quote) { return i + 1; }
		if (quote === '`' && ch === '$' && src[i + 1] === '{') {
			i = skipInterpolation(src, i + 2);
			continue;
		}
		i++;
	}
	return i;
}

/** Index just past the `}` that closes an interpolation whose body starts at `start`. */
function skipInterpolation(src: string, start: number): number {
	let depth = 1;
	let i = start;
	while (i < src.length && depth > 0) {
		const ch = src[i];
		if (ch === '\'' || ch === '"' || ch === '`') { i = skipString(src, i); continue; }
		if (ch === '{') depth++;
		else if (ch === '}') depth--;
		i++;
	}
	return i;
}

/** The `${...}` expressions of the template literal spanning [start, end). */
function interpolations(src: string, start: number, end: number): string[] {
	const out: string[] = [];
	let i = start + 1;
	while (i < end - 1) {
		if (src[i] === '\\') { i += 2; continue; }
		if (src[i] === '$' && src[i + 1] === '{') {
			const close = skipInterpolation(src, i + 2);
			out.push(src.slice(i + 2, close - 1).trim());
			i = close;
			continue;
		}
		i++;
	}
	return out;
}

/**
 * Finds SQL calls built from anything but literal SQL. A call is `<x>.prepare(` (only
 * node:sqlite has it here) or `.exec(` on `db` / `getDb()` (RegExp#exec is not SQL).
 */
export function findUnsafeSqlCalls(src: string): SqlViolation[] {
	const violations: SqlViolation[] = [];
	const callRe = /(\bdb|getDb\(\))?\s*\.\s*(prepare|exec)\s*\(/g;
	let m: RegExpExecArray | null;
	while ((m = callRe.exec(src)) !== null) {
		if (m[2] === 'exec' && !m[1]) continue;
		const line = src.slice(0, m.index).split('\n').length;
		let i = m.index + m[0].length;
		while (/\s/.test(src[i] ?? '')) i++;
		const ch = src[i];
		let end: number;
		if (ch === '\'' || ch === '"' || ch === '`') {
			end = skipString(src, i);
			if (ch === '`') {
				for (const expr of interpolations(src, i, end)) {
					if (!ALLOWED_INTERPOLATIONS.has(expr)) {
						violations.push({ line, reason: `interpolates \${${expr}} into SQL` });
					}
				}
			}
		} else {
			const ident = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))?.[0];
			if (!ident || !/^[A-Z][A-Z0-9_]*$/.test(ident)) {
				violations.push({ line, reason: `SQL argument is not a literal or UPPER_CASE constant (${src.slice(i, i + 30).split('\n')[0]})` });
				continue;
			}
			end = i + ident.length;
		}
		let j = end;
		while (/\s/.test(src[j] ?? '')) j++;
		if (src[j] !== ')' && src[j] !== ',') {
			violations.push({ line, reason: `SQL string is followed by '${src[j]}' (concatenation?)` });
		}
	}
	return violations;
}

/** Every `placeholders` declaration must only produce `?` markers. */
export function findUnsafePlaceholderDecls(src: string): SqlViolation[] {
	const violations: SqlViolation[] = [];
	const declRe = /\bplaceholders\s*=\s*([^;\n]+)/g;
	let m: RegExpExecArray | null;
	while ((m = declRe.exec(src)) !== null) {
		if (!/^\w+\.map\(\(\)\s*=>\s*'\?'\)\.join\(', '\)$/.test(m[1].trim())) {
			violations.push({ line: src.slice(0, m.index).split('\n').length, reason: `placeholders built as ${m[1].trim()}` });
		}
	}
	return violations;
}

function serverSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			if (name !== 'test') out.push(...serverSourceFiles(full));
		} else if (name.endsWith('.ts')) {
			out.push(full);
		}
	}
	return out;
}

describe('SS-11 static guard: SQL is never string-built', () => {
	const srcDir = join(process.cwd(), 'src');
	const files = serverSourceFiles(srcDir);

	test('scans the server source (db.ts and routes)', () => {
		const rel = files.map(f => relative(srcDir, f).replace(/\\/g, '/'));
		assert.ok(rel.includes('db.ts'), 'db.ts not scanned');
		assert.ok(rel.some(f => f.startsWith('routes/')), 'routes not scanned');
		const calls = files.reduce((n, f) => n + (readFileSync(f, 'utf8').match(/\.prepare\s*\(/g)?.length ?? 0), 0);
		assert.ok(calls >= 30, `expected at least 30 prepare() calls, found ${calls}: is the scanner looking at the right tree?`);
	});

	test('every prepare()/exec() call passes literal SQL with allowlisted interpolations only', () => {
		const problems: string[] = [];
		for (const file of files) {
			const src = readFileSync(file, 'utf8');
			for (const v of [...findUnsafeSqlCalls(src), ...findUnsafePlaceholderDecls(src)]) {
				problems.push(`${relative(srcDir, file)}:${v.line} ${v.reason}`);
			}
		}
		assert.deepEqual(problems, [], `String-built SQL found; bind values with ? instead:\n${problems.join('\n')}`);
	});

	test('the scanner flags the unsafe shapes it exists to catch', () => {
		const bad = [
			'db.prepare(`SELECT * FROM users WHERE login = \'${login}\'`).get();',
			'getDb().prepare("SELECT * FROM users WHERE id = " + id).get();',
			'getDb().prepare(\'SELECT * FROM t WHERE a = \' + a).get();',
			'const sql = `SELECT ${x}`; db.prepare(sql).all();',
			'getDb()\n\t.prepare(`DELETE FROM t WHERE day IN (${days.join(",")})`).run();',
			'db.exec(`DROP TABLE ${name}`);',
			'db.exec(sql);',
			'getDb().prepare(`SELECT * FROM t ORDER BY ${c.req.query("sort")}`).all();',
		];
		for (const snippet of bad) {
			assert.ok(findUnsafeSqlCalls(snippet).length > 0, `not flagged: ${snippet}`);
		}
		assert.equal(findUnsafePlaceholderDecls('const placeholders = days.join(", ");').length, 1);
		assert.equal(findUnsafePlaceholderDecls('const placeholders = days.map(d => `\'${d}\'`).join(\', \');').length, 1);
	});

	test('the scanner accepts the safe shapes the server uses', () => {
		const good = [
			'getDb().prepare(\'SELECT * FROM users WHERE id = ?\').get(id);',
			'db.prepare("PRAGMA table_info(users)").all();',
			'getDb().prepare(`\n  SELECT * FROM t WHERE a = ? AND b IN (${placeholders})\n`).all(a, ...bs);',
			'db.exec(UPLOADS_TABLE_DDL);',
			'getDb().exec(\'BEGIN\');',
			'while ((m = mdLink.exec(tip)) !== null) {}',
			'const re = /x/; re.exec(input);',
		];
		for (const snippet of good) {
			assert.deepEqual(findUnsafeSqlCalls(snippet), [], `false positive: ${snippet}`);
		}
		assert.deepEqual(findUnsafePlaceholderDecls('const placeholders = logins.map(() => \'?\').join(\', \');'), []);
	});
});

// ── shared fixture for the fuzz suites ─────────────────────────────────────────

/** Injection payloads: quote breakouts, stacked statements, UNION, comments, binding markers. */
const PAYLOADS = [
	`' OR '1'='1`,
	`' OR 1=1 --`,
	`" OR ""="`,
	`1; DROP TABLE users; --`,
	`'); DROP TABLE sqli_canary; --`,
	`2026-11' OR '1'='1`,
	`2026-11-01' UNION SELECT github_login, 1, 1, 1, 1 FROM users --`,
	`1 UNION SELECT github_login FROM users`,
	`x'||(SELECT github_login FROM users LIMIT 1)||'`,
	`30 days', '+100 years`,
	`%' --`,
	`*/ DROP TABLE users /*`,
	`?`, `?1`, `:id`, `@id`, `$id`,
	`\0`, `\\'`, `'`, `"`, `;`,
	`-1`, `0`, `9999999999999999999999`, `NaN`, `1e9`,
	`../../etc/passwd`,
];

const PEER_LOGIN = 'SQLI_PEER_LOGIN_SENTINEL';
const CANARY = 'SQLI_CANARY_SENTINEL';
const realFetch = globalThis.fetch;
const tokenUsers = new Map<string, { id: number; login: string }>();
let tokenSeq = 0;
let dataDir: string;
let viewer: UserRow;
let admin: UserRow;
let peer: UserRow;
let baselineTables: string[];
let baselineUsers: number;

function tableNames(): string[] {
	return (getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
}

/** Schema, the canary row, the user count and every user's admin flag are untouched. */
function assertDatabaseIntact(context: string): void {
	assert.deepEqual(tableNames(), baselineTables, `${context}: schema changed`);
	const canary = getDb().prepare('SELECT value FROM sqli_canary').all() as Array<{ value: string }>;
	assert.deepEqual(canary.map(r => r.value), [CANARY], `${context}: canary row changed`);
	const users = (getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
	assert.equal(users, baselineUsers, `${context}: user count changed`);
	assert.equal(getUserByGithubId(peer.github_id)?.is_admin, 0, `${context}: peer became admin`);
	assert.equal(getUserByGithubId(viewer.github_id)?.is_admin, 0, `${context}: viewer became admin`);
}

before(() => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-sqli-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.ADMIN_GITHUB_LOGINS;
	globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
		if (String(input) === 'https://api.github.com/user') {
			const u = tokenUsers.get((init?.headers?.['Authorization'] ?? '').replace(/^Bearer /, ''));
			if (!u) return { ok: false, status: 401, json: async () => ({ message: 'Bad credentials' }) } as unknown as Response;
			return { ok: true, status: 200, json: async () => ({ id: u.id, login: u.login, name: u.login, avatar_url: 'https://example.test/a.png' }) } as unknown as Response;
		}
		throw new Error(`Unexpected network call: ${String(input)}`);
	}) as typeof fetch;

	viewer = upsertUser(930001, 'sqli-viewer', 'Viewer', null);
	admin = upsertUser(930002, 'sqli-admin', 'Admin', null);
	peer = upsertUser(930003, PEER_LOGIN, 'SQLI_PEER_NAME_SENTINEL', null);
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
	const today = new Date().toISOString().slice(0, 10);
	upsertUpload(peer.id, {
		day: today, model: 'peer-model', workspaceId: 'SQLI_PEER_WORKSPACE_SENTINEL', machineId: 'SQLI_PEER_MACHINE_SENTINEL',
		inputTokens: 100, outputTokens: 50, interactions: 2,
	});
	getDb().exec('CREATE TABLE sqli_canary (value TEXT NOT NULL)');
	getDb().prepare('INSERT INTO sqli_canary (value) VALUES (?)').run(CANARY);
	baselineTables = tableNames();
	baselineUsers = (getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
});

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

// ── 2. database fuzz ─────────────────────────────────────────────────────────

describe('SS-11 database fuzz: payloads are bound as data', () => {
	test('read functions treat payloads as values and never throw or match extra rows', () => {
		for (const p of PAYLOADS) {
			assert.deepEqual(getTeamUsageDays(p, p), [], `getTeamUsageDays(${p})`);
			assert.deepEqual(getTeamBreakdownRows(p, p), [], `getTeamBreakdownRows(${p})`);
			assert.deepEqual(getTeamPracticeRows(p, p), [], `getTeamPracticeRows(${p})`);
			assert.deepEqual(getTeamDailyTotals(p, p), [], `getTeamDailyTotals(${p})`);
			assert.deepEqual(getRepoAiSpendBreakdown(p), [], `getRepoAiSpendBreakdown(${p})`);
			assert.deepEqual(getRepoAiSpendForUser(viewer.id, p), [], `getRepoAiSpendForUser(${p})`);
			assert.equal(getRepoAiSpendAggregate(p, p, p).sessions, 0, `getRepoAiSpendAggregate(${p})`);
			assert.deepEqual(getTeamBudgets(p), [], `getTeamBudgets(${p})`);
			assert.equal(deleteTeamBudget(p, 'tokens'), false, `deleteTeamBudget(${p})`);
			deleteUploadsForDays(peer.id, p, [p, p]);
			if (/^\d{4}-\d{2}$/.test(p)) {
				assert.equal(getTeamMonthSpend(p).tokens, 0);
				assert.deepEqual(getTeamMemberMonthSpend(p), []);
			}
		}
		assertDatabaseIntact('db read fuzz');
		const peerRows = getDb().prepare('SELECT COUNT(*) AS n FROM usage_uploads WHERE user_id = ?').get(peer.id) as { n: number };
		assert.equal(peerRows.n, 1, 'deleteUploadsForDays matched rows through a payload');
	});

	test('write functions store payloads verbatim', () => {
		for (const p of PAYLOADS) {
			logAudit(p, p, { note: p });
			const [entry] = getRecentAuditLog(1);
			assert.equal(entry.actor, p);
			assert.equal(entry.action, p);
			assert.deepEqual(JSON.parse(entry.detail_json ?? 'null'), { note: p });
		}
		assertDatabaseIntact('db write fuzz');
	});
});

// ── 3. HTTP fuzz ───────────────────────────────────────────────────────────────

describe('SS-11 HTTP fuzz: query and path parameters', () => {
	const app = createApp();

	function bearer(user: UserRow): Record<string, string> {
		const token = `gho_fixture00000000000000000000000000000-tok-sqli-${tokenSeq++}`;
		tokenUsers.set(token, { id: user.github_id, login: user.github_login });
		return { Authorization: `Bearer ${token}` };
	}

	function cookie(user: UserRow): Record<string, string> {
		return { Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}` };
	}

	const q = (p: string) => encodeURIComponent(p);
	/** An /admin form post: the admin's session, same-origin, its CSRF token and the fuzzed fields. */
	function adminForm(fields: Record<string, string>): RequestInit {
		const session = encodeSession(makeClaims(admin.id));
		return {
			method: 'POST',
			headers: { Cookie: `${COOKIE_NAME}=${session}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ ...fields, csrf: csrfTokenForSession(session) }).toString(),
		};
	}

	const routes: Array<{ method: string; path: (p: string) => string; as: 'viewer' | 'admin'; auth: 'bearer' | 'cookie' | 'form'; form?: (p: string) => Record<string, string> }> = [
		{ method: 'GET', path: p => `/api/data?days=${q(p)}`, as: 'viewer', auth: 'bearer' },
		{ method: 'GET', path: p => `/api/team-insights?days=${q(p)}`, as: 'viewer', auth: 'bearer' },
		{ method: 'GET', path: p => `/api/repos/${q(p)}/${q(p)}/ai-spend`, as: 'viewer', auth: 'bearer' },
		{ method: 'GET', path: p => `/api/repos/octo/repo/ai-spend?period=${q(p)}`, as: 'viewer', auth: 'bearer' },
		{ method: 'GET', path: p => `/api/repos/octo/repo/ai-spend?pr=${q(p)}`, as: 'viewer', auth: 'bearer' },
		{ method: 'GET', path: p => `/api/team/budget?monthKey=${q(p)}`, as: 'viewer', auth: 'bearer' },
		{ method: 'POST', path: () => '/admin/team-budget/clear', as: 'admin', auth: 'form', form: p => ({ kind: p, monthKey: '2026-03' }) },
		{ method: 'POST', path: () => '/admin/team-budget/clear', as: 'admin', auth: 'form', form: p => ({ kind: 'tokens', monthKey: p }) },
		{ method: 'POST', path: () => '/admin/team-budget', as: 'admin', auth: 'form', form: p => ({ kind: p, limit: p, monthKey: p, warningPct: p, exceededPct: p }) },
		{ method: 'GET', path: p => `/team?days=${q(p)}`, as: 'viewer', auth: 'cookie' },
		{ method: 'GET', path: p => `/team/export?days=${q(p)}&format=${q(p)}`, as: 'viewer', auth: 'cookie' },
		{ method: 'GET', path: p => `/ai-spend?period=${q(p)}`, as: 'viewer', auth: 'cookie' },
	];

	for (const route of routes) {
		const label = route.form ? `${route.method} ${route.path('')} ${JSON.stringify(route.form('<payload>'))}` : `${route.method} ${route.path('<payload>')}`;
		test(`${label} never errors or leaks`, async () => {
			const user = route.as === 'admin' ? admin : viewer;
			for (const p of PAYLOADS) {
				const res = route.form
					? await app.request(route.path(p), adminForm(route.form(p)))
					: await app.request(route.path(p), { method: route.method, headers: route.auth === 'bearer' ? bearer(user) : cookie(user) });
				const body = await res.text();
				assert.ok(res.status < 500, `${route.method} ${route.path(p)} returned ${res.status}: ${body.slice(0, 200)}`);
				assert.ok(![401, 403].includes(res.status) && !res.headers.get('location'),
					`${route.path(p)} stopped at auth (${res.status}), so the payload never reached the query`);
				if (route.as === 'viewer') {
					assert.ok(!body.includes(PEER_LOGIN), `${route.path(p)} leaked the peer login`);
					assert.ok(!body.includes('SQLI_PEER_WORKSPACE_SENTINEL'), `${route.path(p)} leaked a peer workspace id`);
				}
			}
			assertDatabaseIntact(label);
		});
	}
});
