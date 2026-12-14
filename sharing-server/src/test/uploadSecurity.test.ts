/**
 * SS-04 (docs/SECURITY-TESTING.md): upload tampering and stored XSS.
 *
 * - Boundary values: every bounded field is accepted at its limit and refused one past it.
 * - Malformed bodies and entries are refused without touching the database.
 * - An upload can only ever write the authenticated uploader's rows: identity fields smuggled
 *   into the payload are ignored and another user's rows for the same day/dataset survive.
 * - Stored XSS: an HTML/script-breaking sentinel goes into every uploaded string (and every
 *   free-form map key) through the real HTTP route, then every page that renders upload data
 *   is fetched and its full HTML, embedded scripts included, must carry it only escaped.
 *
 * Isolated temporary SQLite fixture; GitHub is stubbed; no network.
 */
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../app.js';
import { closeDb, getDb, getUploadsForUser, upsertUpload, upsertUser, type UserRow } from '../db.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { MAX_ENTRIES_PER_UPLOAD, MAX_STRING_LENGTHS, MAX_TOKEN_VALUE, MAX_ESTIMATED_COST_USD } from '../config.js';
import { MAX_INTERACTIONS, validateEntry } from '../validation/uploadSchema.js';

const app = createApp();
const realFetch = globalThis.fetch;
const originalEnv = {
	LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
	ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS,
	ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG,
};
let dataDir: string;
let tokenCounter = 0;

const base = {
	day: '2026-03-01', model: 'model-a', workspaceId: 'ws', machineId: 'm',
	inputTokens: 10, outputTokens: 5, interactions: 1,
};

/** Stub GitHub so a fresh bearer token resolves to `user`, and return upload headers. */
function bearerFor(user: UserRow): Record<string, string> {
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith('https://api.github.com/user')) {
			return Response.json({ id: user.github_id, login: user.github_login, name: user.github_name, avatar_url: 'https://example.test/avatar' });
		}
		throw new Error(`Unexpected network request: ${url}`);
	}) as typeof fetch;
	return { Authorization: `Bearer gho_fixture00000000000000000000000000000-ss04-token-${++tokenCounter}`, 'Content-Type': 'application/json' };
}

function upload(user: UserRow, body: string): Promise<Response> {
	return Promise.resolve(app.request('/api/upload', { method: 'POST', headers: bearerFor(user), body }));
}

function cookie(user: UserRow): string {
	return `${COOKIE_NAME}=${encodeSession(makeClaims(user.id))}`;
}

function today(): string {
	return (getDb().prepare("SELECT date('now') AS day").get() as { day: string }).day;
}

before(() => {
	dataDir = mkdtempSync(join(process.cwd(), '.upload-security-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ALLOWED_GITHUB_ORG;
});

beforeEach(() => {
	getDb().exec('DELETE FROM usage_uploads; DELETE FROM users;');
});

afterEach(() => { globalThis.fetch = realFetch; });

after(() => {
	globalThis.fetch = realFetch;
	closeDb();
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

describe('upload boundary values', () => {
	const stringFields = Object.keys(MAX_STRING_LENGTHS).filter((key) => key !== 'activityKey') as Array<Exclude<keyof typeof MAX_STRING_LENGTHS, 'activityKey'>>;

	for (const field of stringFields) {
		test(`"${field}" is accepted at ${MAX_STRING_LENGTHS[field]} characters and refused at one more`, () => {
			const max = MAX_STRING_LENGTHS[field];
			assert.equal(validateEntry({ ...base, [field]: 'x'.repeat(max) }), null);
			assert.match(validateEntry({ ...base, [field]: 'x'.repeat(max + 1) })!, new RegExp(`"${field}" too long`));
			assert.match(validateEntry({ ...base, [field]: 42 })!, new RegExp(`"${field}"`));
			assert.match(validateEntry({ ...base, [field]: { toString: 'x' } })!, new RegExp(`"${field}"`));
		});
	}

	test('required strings refuse empty and missing values', () => {
		for (const field of ['model', 'workspaceId', 'machineId'] as const) {
			assert.match(validateEntry({ ...base, [field]: '' })!, new RegExp(`"${field}"`));
			const { [field]: _omitted, ...rest } = base;
			assert.match(validateEntry(rest)!, new RegExp(`"${field}"`));
		}
	});

	test('counters are accepted at their cap and refused past it, negative, fractional or non-numeric', () => {
		const caps = { inputTokens: MAX_TOKEN_VALUE, outputTokens: MAX_TOKEN_VALUE, interactions: MAX_INTERACTIONS } as const;
		for (const [field, cap] of Object.entries(caps)) {
			assert.equal(validateEntry({ ...base, [field]: cap }), null, `${field} at cap`);
			assert.equal(validateEntry({ ...base, [field]: 0 }), null, `${field} at zero`);
			for (const bad of [cap + 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', null, true, [1], { n: 1 }]) {
				assert.match(validateEntry({ ...base, [field]: bad })!, new RegExp(`"${field}"`), `${field}=${String(bad)}`);
			}
		}
	});

	test('estimatedCostUsd is accepted at 0 and its cap and refused outside them', () => {
		assert.equal(validateEntry({ ...base, estimatedCostUsd: 0 }), null);
		assert.equal(validateEntry({ ...base, estimatedCostUsd: MAX_ESTIMATED_COST_USD }), null);
		for (const bad of [MAX_ESTIMATED_COST_USD + 0.01, -0.01, Number.NaN, Number.NEGATIVE_INFINITY, '0']) {
			assert.match(validateEntry({ ...base, estimatedCostUsd: bad })!, /estimatedCostUsd/);
		}
	});

	test('"day" must be a plain YYYY-MM-DD string', () => {
		for (const bad of ['2026-3-1', '20260301', '2026-03-01T00:00:00Z', '2026-03-01 ', ' 2026-03-01',
			"2026-03-01' OR '1'='1", '<script>', '', 20260301, null]) {
			assert.match(validateEntry({ ...base, day: bad })!, /"day"/, `day=${JSON.stringify(bad)}`);
		}
	});

	test('non-object entries and wrong-shaped optional objects are refused', () => {
		for (const bad of [null, 'entry', 42, true]) {
			assert.equal(validateEntry(bad), 'must be an object');
		}
		assert.match(validateEntry({ ...base, fluencyMetrics: [] })!, /fluencyMetrics/);
		assert.match(validateEntry({ ...base, fluencyMetrics: 'x' })!, /fluencyMetrics/);
	});
});

describe('POST /api/upload malformed bodies', () => {
	test('refuses non-JSON, non-array and oversized batches with 400 and writes nothing', async () => {
		const owner = upsertUser(882001, 'boundary-owner', null, null);
		for (const [body, pattern] of [
			['{not json', /Invalid JSON/],
			['', /Invalid JSON/],
			['{"day":"2026-03-01"}', /JSON array/],
			['null', /JSON array/],
			['"entries"', /JSON array/],
			['42', /JSON array/],
			[JSON.stringify(Array.from({ length: MAX_ENTRIES_PER_UPLOAD + 1 }, () => ({ ...base, day: today() }))), /Too many entries/],
		] as const) {
			const res = await upload(owner, body);
			assert.equal(res.status, 400, `body ${body.slice(0, 40)}`);
			assert.match((await res.json() as { error: string }).error, pattern);
		}
		assert.equal(getUploadsForUser(owner.id, 365).length, 0);
	});

	test('accepts exactly MAX_ENTRIES_PER_UPLOAD entries', async () => {
		const owner = upsertUser(882002, 'boundary-max', null, null);
		const day = today();
		const body = JSON.stringify(Array.from({ length: MAX_ENTRIES_PER_UPLOAD }, (_, i) => ({ ...base, day, model: `model-${i}` })));
		const res = await upload(owner, body);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { uploaded: MAX_ENTRIES_PER_UPLOAD });
	});

	test('reports malformed entries by index and still stores the valid ones', async () => {
		const owner = upsertUser(882003, 'boundary-mixed', null, null);
		const day = today();
		const res = await upload(owner, JSON.stringify([null, 'x', { ...base, day }, { ...base, day, inputTokens: -1 }, []]));
		assert.equal(res.status, 200);
		const body = await res.json() as { uploaded: number; errors: string[] };
		assert.equal(body.uploaded, 1);
		assert.deepEqual(body.errors.map((e) => e.split(':')[0]), ['Entry 0', 'Entry 1', 'Entry 3', 'Entry 4']);
		assert.equal(getUploadsForUser(owner.id, 7).length, 1);
	});
});

describe('POST /api/upload cannot alter another user\'s data', () => {
	test('identity fields in the payload are ignored and the peer\'s rows for the same day and dataset survive', async () => {
		const victim = upsertUser(882101, 'victim', null, null);
		const attacker = upsertUser(882102, 'attacker', null, null);
		const day = today();
		const victimEntry = { ...base, day, datasetId: 'shared-dataset', model: 'victim-model', inputTokens: 111, outputTokens: 22 };
		upsertUpload(victim.id, victimEntry);

		const res = await upload(attacker, JSON.stringify([{
			...victimEntry, inputTokens: 999, outputTokens: 999,
			userId: victim.id, user_id: victim.id, githubId: victim.github_id, github_id: victim.github_id,
			githubLogin: victim.github_login, owner: victim.github_login, id: 1,
		}]));
		assert.equal(res.status, 200);
		assert.equal((await res.json() as { uploaded: number }).uploaded, 1);

		const victimRows = getUploadsForUser(victim.id, 7);
		assert.equal(victimRows.length, 1);
		assert.equal(victimRows[0].input_tokens, 111);
		assert.equal(victimRows[0].output_tokens, 22);
		const attackerRows = getUploadsForUser(attacker.id, 7);
		assert.equal(attackerRows.length, 1);
		assert.equal(attackerRows[0].input_tokens, 999);
	});

	test('a SQL-shaped dataset id or model only ever touches the uploader\'s rows', async () => {
		const victim = upsertUser(882103, 'victim-sql', null, null);
		const attacker = upsertUser(882104, 'attacker-sql', null, null);
		const day = today();
		upsertUpload(victim.id, { ...base, day, model: 'victim-model' });
		const injection = "x' OR '1'='1"; // fits every string limit
		const res = await upload(attacker, JSON.stringify([
			{ ...base, day, datasetId: injection, model: injection, workspaceId: injection, machineId: injection },
			{ ...base, day, datasetId: "default'); DELETE FROM usage_uploads; --" },
		]));
		assert.equal((await res.json() as { uploaded: number }).uploaded, 2);
		assert.equal(getUploadsForUser(victim.id, 7).length, 1);
		const stored = getUploadsForUser(attacker.id, 7).map((row) => row.model).sort();
		assert.deepEqual(stored, [injection, 'model-a'].sort());
	});
});

describe('stored XSS sentinel in every uploaded string', () => {
	/**
	 * Breaks out of element text, a double- or single-quoted attribute and an inline <script>.
	 * Kept under the shortest string limit (clientVersion, 64) so one payload fits every field.
	 */
	const PAYLOAD = `"'></script><img src=x onerror=alert(1)>XSSMARK`;
	/**
	 * Fragments that must never appear raw in a rendered page: an injected element, a script
	 * breakout, and an attribute breakout (a quote that is not JSON-escaped inside a script).
	 */
	const RAW_FRAGMENTS: RegExp[] = [/<img src=x onerror/, /<\/script><img/, /(?<!\\)"'>/];

	function tagged(field: string): string {
		return `${field}${PAYLOAD}`.slice(0, 64);
	}

	function assertEscaped(surface: string, text: string): void {
		for (const fragment of RAW_FRAGMENTS) {
			const at = text.search(fragment);
			assert.ok(at < 0, `${surface} renders the raw fragment ${fragment}: …${text.slice(Math.max(0, at - 160), at + 80)}…`);
		}
	}

	async function seed(): Promise<{ attacker: UserRow; admin: UserRow; member: UserRow }> {
		assert.ok(PAYLOAD.length + 'workspaceName'.length <= 64);
		const attacker = upsertUser(882201, 'xss-uploader', 'XSS Uploader', null);
		const admin = upsertUser(882202, 'xss-admin', 'XSS Admin', null);
		const member = upsertUser(882203, 'xss-member', 'XSS Member', null);
		getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);
		const day = today();
		upsertUpload(admin.id, { ...base, day, inputTokens: 50, outputTokens: 5 });
		upsertUpload(member.id, { ...base, day, inputTokens: 70, outputTokens: 7 });

		const entry = {
			day,
			model: tagged('model'),
			workspaceId: tagged('workspaceId'),
			workspaceName: tagged('workspaceName'),
			machineId: tagged('machineId'),
			machineName: tagged('machineName'),
			datasetId: tagged('datasetId'),
			editor: tagged('editor'),
			clientVersion: tagged('clientVersion'),
			inputTokens: 1000, outputTokens: 100, interactions: 5, estimatedCostUsd: 1.5,
			fluencyMetrics: { [tagged('fluencyKey')]: tagged('fluencyValue') },
			activity: {
				sessions: 2, modes: { agent: 2 }, toolCalls: 3, mcpCalls: 1,
				toolsByName: { [tagged('tool')]: 3 },
				mcpByServer: { [tagged('mcpServer')]: 1 },
			},
			practice: {
				skillCandidates: [{ id: '0123456789abcdef', sessions: 2 }],
				corrections: { moments: 1, userCorrections: 1, sessions: 2, sessionsWithCorrections: 1 },
				skillsByName: { [tagged('skill')]: 2 },
			},
		};
		// Model and editor labels with `<`/`>` are rejected at upload (S7), so the sentinel reaches
		// those two columns as a pre-existing stored row: the pages must still escape such data.
		const uploadable = { ...entry, model: 'model-sentinel-row', editor: 'editor-sentinel-row' };
		assert.match(validateEntry(entry)!, /"model" contains characters that are not allowed/);
		assert.equal(validateEntry(uploadable), null, 'the sentinel entry must pass validation to reach the pages');
		const res = await upload(attacker, JSON.stringify([uploadable]));
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { uploaded: 1 });
		upsertUpload(attacker.id, { ...entry, datasetId: tagged('legacyDataset') });
		return { attacker, admin, member };
	}

	async function page(path: string, user: UserRow): Promise<string> {
		const res = await app.request(path, { headers: { Cookie: cookie(user) } });
		assert.equal(res.status, 200, `${path} status`);
		return res.text();
	}

	test('the uploader\'s own dashboard escapes every stored string', async () => {
		const { attacker } = await seed();
		const html = await page('/dashboard', attacker);
		assert.ok(html.includes('XSSMARK'), 'the sentinel should be rendered (escaped) on the owner dashboard');
		assertEscaped('/dashboard', html);
	});

	test('the admin dashboard escapes every stored string, including breakdown labels', async () => {
		const { admin } = await seed();
		const html = await page('/admin', admin);
		assert.ok(html.includes('XSSMARK'), 'the sentinel should be rendered (escaped) on the admin dashboard');
		assertEscaped('/admin', html);
	});

	test('Team Insights pages and exports escape aggregate labels for every member and the admin', async () => {
		const { member, admin, attacker } = await seed();
		for (const viewer of [member, admin, attacker]) {
			for (const days of [7, 30, 90]) {
				const html = await page(`/team?days=${days}`, viewer);
				assert.ok(html.includes('XSSMARK'), `the aggregate labels should be rendered on /team?days=${days}`);
				assertEscaped(`/team?days=${days}`, html);
			}
			const json = await app.request('/team/export?format=json', { headers: { Cookie: cookie(viewer) } });
			assert.match(json.headers.get('Content-Type') ?? '', /^application\/json/);
			const csv = await app.request('/team/export?format=csv', { headers: { Cookie: cookie(viewer) } });
			assert.match(csv.headers.get('Content-Type') ?? '', /^text\/csv/);
			assert.match(csv.headers.get('Content-Disposition') ?? '', /^attachment;/);
		}
	});

	test('the other HTML pages that render upload data escape it', async () => {
		const { member, admin } = await seed();
		for (const path of ['/ai-spend']) {
			for (const viewer of [member, admin]) assertEscaped(path, await page(path, viewer));
		}
	});

	test('JSON APIs return the stored strings as JSON, never as HTML', async () => {
		const { attacker } = await seed();
		const res = await app.request('/api/data?days=7', { headers: bearerFor(attacker) });
		assert.equal(res.status, 200);
		assert.match(res.headers.get('Content-Type') ?? '', /^application\/json/);
		const body = await res.text();
		assert.ok(body.includes('XSSMARK'));
	});
});
