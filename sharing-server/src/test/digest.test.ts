/**
 * Tests for the weekly team digest webhook (issue #2804 §4 —
 * docs/specs/budgets-alerts.md, payload schema in docs/features/WEEKLY-DIGEST.md):
 *  - currentDigestPeriod: the last 7 complete UTC days
 *  - buildTeamDigest: allowlisted aggregate payload (team totals, byModel/byEditor team
 *    sums, uploaded cost estimate, activity sessions, fluency stage delta, team budget,
 *    team day-total anomalies) and never peer identity/workspace/machine sentinels
 *  - adaptPayloadForUrl: Slack/Teams get {"text": …}, generic URLs get the JSON schema
 *  - sendDigest: retries 5xx with backoff against a real local HTTP fixture, no retry on
 *    4xx, gives up after 3 attempts, retries network errors
 *  - maybeSendScheduledDigest: sends at most once per period, only on the configured UTC
 *    day of week, no-op when unconfigured; records digest_state
 *  - POST /admin/digest/send (cookie form on /admin): admin-only manual run; the former
 *    bearer route POST /api/admin/digest/send refuses even an admin
 *
 * Uses a real node:sqlite database in a temp directory, a mocked GitHub /user endpoint
 * for bearer auth, and a loopback HTTP server as the webhook fixture — no live GitHub,
 * no production data, no external network.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.js';
import {
	closeDb, getDb, upsertUpload, upsertUser, upsertUserFluencyScore,
	getDigestState, recordDigestSend,
	type UserRow,
} from '../db.js';
import { COOKIE_NAME, csrfTokenForSession, encodeSession, makeClaims } from '../session.js';
import { setTeamBudget } from '../teamBudget.js';
import {
	adaptPayloadForUrl,
	buildTeamDigest,
	currentDigestPeriod,
	digestMarkdown,
	getDigestConfigFromEnv,
	maybeSendScheduledDigest,
	runDigestNow,
	sendDigest,
	type WeeklyDigestPayload,
} from '../digest.js';

// Fixed "now": Monday 2026-11-30 12:00 UTC → digest period 2026-11-23 .. 2026-11-29.
const NOW = new Date('2026-11-30T12:00:00Z');
const PERIOD_FROM = '2026-11-23';
const PERIOD_TO = '2026-11-29';

// ── fetch mock (GitHub /user for bearer auth; everything else passes through) ────

const realFetch = globalThis.fetch;
const tokenUsers = new Map<string, { id: number; login: string }>();
let tokenSeq = 0;

function tokenFor(user: UserRow): string {
	const token = `gho_fixture00000000000000000000000000000-tok-digest-${user.github_login}-${tokenSeq++}`;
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

// ── webhook fixture (loopback HTTP server) ──────────────────────────────────────

interface FixtureRequest { body: string; contentType: string | undefined }

let fixtureServer: Server;
let fixtureUrl: string;
let fixtureRequests: FixtureRequest[];
let fixtureBehavior: (count: number) => { status: number; body: string };

async function startFixture(): Promise<void> {
	fixtureRequests = [];
	fixtureBehavior = () => ({ status: 200, body: 'ok' });
	fixtureServer = createServer((req, res) => {
		let body = '';
		req.on('data', chunk => { body += chunk; });
		req.on('end', () => {
			fixtureRequests.push({ body, contentType: req.headers['content-type'] });
			const behavior = fixtureBehavior(fixtureRequests.length);
			res.writeHead(behavior.status, { 'Content-Type': 'application/json' });
			res.end(behavior.body);
		});
	});
	await new Promise<void>(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
	fixtureUrl = `http://127.0.0.1:${(fixtureServer.address() as AddressInfo).port}/webhook`;
}

// ── suite setup ────────────────────────────────────────────────────────────────

const app = createApp();
let dataDir: string;
let admin: UserRow;
let member: UserRow;
let peer: UserRow;
const PEER_LOGIN = 'PEER_LOGIN_SENTINEL';
const PEER_NAME = 'PEER_NAME_SENTINEL';

function dayOffset(base: string, offset: number): string {
	const d = new Date(`${base}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + offset);
	return d.toISOString().slice(0, 10);
}

before(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'sharing-digest-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.GITHUB_ORG_CHECK_TOKEN;
	delete process.env.DIGEST_WEBHOOK_URL;
	delete process.env.DIGEST_DAY_OF_WEEK;
	installFetchMock();
	await startFixture();

	admin = upsertUser(930001, 'digest-admin', 'Admin Name', null);
	member = upsertUser(930002, 'digest-member', 'Member Name', null);
	peer = upsertUser(930003, PEER_LOGIN, PEER_NAME, null);
	getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.id);

	// Baseline history: 10 days at 1000 tokens/day before the period.
	for (let i = 0; i < 10; i++) {
		upsertUpload(member.id, {
			day: dayOffset('2026-11-16', -i), model: 'digest-model', workspaceId: 'member-ws', machineId: 'member-machine',
			inputTokens: 1000, outputTokens: 0, interactions: 1, estimatedCostUsd: 0.5,
			activity: { sessions: 2 },
		});
	}
	// The 7-day digest period: 2000 tokens/day, except 2026-11-26 at 9000 (anomaly).
	for (let i = 0; i < 7; i++) {
		const day = dayOffset(PERIOD_FROM, i);
		upsertUpload(member.id, {
			day, model: 'digest-model', workspaceId: 'member-ws', machineId: 'member-machine',
			editor: i % 2 === 0 ? 'VS Code' : 'CLI',
			inputTokens: day === '2026-11-26' ? 9000 : 2000, outputTokens: 0, interactions: 2,
			estimatedCostUsd: 0.5, activity: { sessions: 3 },
		});
	}
	// A peer upload inside the period with identity/device sentinels — must never appear
	// in the payload (model labels are allowed team aggregates; workspace/machine are not).
	upsertUpload(peer.id, {
		day: '2026-11-24', model: 'PEER_MODEL_SENTINEL', workspaceId: 'PEER_WORKSPACE_ID_SENTINEL',
		workspaceName: 'PEER_WORKSPACE_NAME_SENTINEL', machineId: 'PEER_MACHINE_ID_SENTINEL',
		machineName: 'PEER_MACHINE_NAME_SENTINEL',
		inputTokens: 500, outputTokens: 0, interactions: 1, estimatedCostUsd: 0.25,
	});
	// Stored fluency scores: both at stage 3 → team stage 3.
	upsertUserFluencyScore(member.id, JSON.stringify({ overallStage: 3, overallLabel: 'x', categories: [] }));
	upsertUserFluencyScore(peer.id, JSON.stringify({ overallStage: 3, overallLabel: 'y', categories: [] }));
	// A previously sent digest recorded stage 2 → delta 2 → 3.
	recordDigestSend('2026-11-16', 'ok', null, 2);
});

after(async () => {
	globalThis.fetch = realFetch;
	closeDb();
	await new Promise<void>(resolve => fixtureServer.close(() => resolve()));
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

// ── period & payload ───────────────────────────────────────────────────────────

describe('currentDigestPeriod / buildTeamDigest', () => {
	test('the period is the last 7 complete UTC days, keyed by its start day', () => {
		const period = currentDigestPeriod(NOW);
		assert.deepEqual(period, { from: PERIOD_FROM, to: PERIOD_TO, label: 'last 7 days', key: PERIOD_FROM });
	});

	test('the payload is the allowlisted team aggregate and carries no peer identity sentinels', () => {
		const payload = buildTeamDigest(NOW);
		assert.equal(payload.type, 'weekly-digest');
		assert.equal(payload.version, 1);
		assert.equal(payload.scope, 'team');
		assert.deepEqual(payload.period, { from: PERIOD_FROM, to: PERIOD_TO, label: 'last 7 days' });

		// Tokens: period days only (baseline days are outside the period).
		// 6 × 2000 + 9000 + peer 500 = 21500.
		assert.equal(payload.tokens.total, 21_500);
		assert.equal(payload.tokens.byModel['digest-model'], 21_000);
		assert.equal(payload.tokens.byModel['PEER_MODEL_SENTINEL'], 500, 'model labels are allowed team aggregates');
		assert.equal(payload.tokens.byEditor['VS Code'], 2000 * 4 + 500); // days 23,25,27,29 + the peer's default editor
		assert.equal(payload.tokens.byEditor['CLI'], 2000 * 2 + 9000); // days 24,28 plus the 9000 anomaly day 26
		assert.equal(payload.cost.estimatedUsd, 3.75); // 7 period uploads × 0.5 + peer 0.25
		assert.equal(payload.sessions, 21); // 7 × 3
		assert.deepEqual(payload.fluencyStageDelta, { from: 2, to: 3 });
		assert.equal(payload.budget, null, 'no team budget set yet');

		// Day anomaly: 2026-11-26 at 9000 vs the trailing mean (baseline + earlier period days).
		assert.equal(payload.anomalies.length, 1);
		assert.equal(payload.anomalies[0].kind, 'day-total');
		assert.equal(payload.anomalies[0].date, '2026-11-26');
		assert.ok(payload.anomalies[0].ratio >= 3);

		// Privacy: no prompt text, no logins, no workspace/machine identifiers anywhere.
		const json = JSON.stringify(payload);
		for (const sentinel of [PEER_LOGIN, PEER_NAME, 'PEER_WORKSPACE_ID_SENTINEL', 'PEER_WORKSPACE_NAME_SENTINEL', 'PEER_MACHINE_ID_SENTINEL', 'PEER_MACHINE_NAME_SENTINEL', 'member-ws', 'member-machine']) {
			assert.ok(!json.includes(sentinel), `payload leaked ${sentinel}`);
		}
		// Explicit allowlist: exactly these top-level keys.
		assert.deepEqual(Object.keys(payload).sort(),
			['anomalies', 'budget', 'cost', 'fluencyStageDelta', 'period', 'scope', 'sessions', 'tokens', 'type', 'version']);
	});

	test('the payload includes the team budget status when one is set', () => {
		setTeamBudget('digest-admin', { kind: 'tokens', limit: 100_000, monthKey: '2026-11' });
		const payload = buildTeamDigest(NOW);
		assert.ok(payload.budget);
		assert.equal(payload.budget!.kind, 'tokens');
		assert.equal(payload.budget!.limit, 100_000);
		assert.equal(payload.budget!.monthKey, '2026-11');
		// November spend: 10 × 1000 baseline + 21500 period = 31500.
		assert.equal(payload.budget!.spent, 31_500);
		assert.equal(payload.budget!.pct, 31.5);
		assert.equal(payload.budget!.state, 'ok');
	});

	test('after a digest is recorded, the next payload reports the previous stage as delta.from', () => {
		recordDigestSend(PERIOD_FROM, 'ok', null, 3);
		const payload = buildTeamDigest(NOW);
		assert.deepEqual(payload.fluencyStageDelta, { from: 3, to: 3 });
	});
});

// ── payload adaptation ─────────────────────────────────────────────────────────

describe('adaptPayloadForUrl / digestMarkdown', () => {
	test('Slack and Teams webhook hosts get a markdown {"text": …} body', () => {
		const payload = buildTeamDigest(NOW);
		for (const url of ['https://hooks.slack.com/services/T00/B00/XXX', 'https://contoso.webhook.office.com/webhookb2/abc/IncomingWebhook/def']) {
			const { body } = adaptPayloadForUrl(url, payload);
			const parsed = JSON.parse(body) as { text: string };
			assert.ok(typeof parsed.text === 'string' && parsed.text.includes('weekly team digest'), url);
			assert.ok(parsed.text.includes(PERIOD_FROM) && parsed.text.includes(PERIOD_TO));
			assert.ok(parsed.text.includes('21,500'), 'markdown carries the token total');
		}
	});

	test('a generic URL gets the JSON payload schema', () => {
		const payload = buildTeamDigest(NOW);
		const { body } = adaptPayloadForUrl('https://example.com/hook', payload);
		const parsed = JSON.parse(body) as WeeklyDigestPayload;
		assert.equal(parsed.type, 'weekly-digest');
		assert.equal(parsed.version, 1);
		assert.equal(parsed.scope, 'team');
		assert.equal(parsed.tokens.total, 21_500);
	});

	test('digestMarkdown is aggregate-only text', () => {
		const payload = buildTeamDigest(NOW);
		const text = digestMarkdown(payload);
		assert.match(text, /Fluency stage: \d+ → 3/);
		assert.ok(!text.includes(PEER_LOGIN));
	});
});

// ── delivery & retries (local HTTP fixture) ────────────────────────────────────

describe('sendDigest', () => {
	test('retries 5xx with backoff and succeeds on the third attempt', async () => {
		fixtureBehavior = count => count < 3 ? { status: 500, body: 'err' } : { status: 200, body: 'ok' };
		const result = await sendDigest(fixtureUrl, buildTeamDigest(NOW), { backoffMs: [1, 1] });
		assert.deepEqual(result, { ok: true, attempts: 3, status: 200, error: null });
		assert.equal(fixtureRequests.length, 3);
		// Generic host → the JSON schema was POSTed.
		const sent = JSON.parse(fixtureRequests[2].body) as WeeklyDigestPayload;
		assert.equal(sent.type, 'weekly-digest');
		assert.equal(fixtureRequests[2].contentType, 'application/json');
	});

	test('does not retry 4xx', async () => {
		fixtureRequests = [];
		fixtureBehavior = () => ({ status: 400, body: 'bad' });
		const result = await sendDigest(fixtureUrl, buildTeamDigest(NOW), { backoffMs: [1, 1] });
		assert.equal(result.ok, false);
		assert.equal(result.attempts, 1);
		assert.equal(result.status, 400);
		assert.ok(result.error?.includes('400'));
		assert.equal(fixtureRequests.length, 1);
	});

	test('gives up after 3 attempts on a persistent 500', async () => {
		fixtureRequests = [];
		fixtureBehavior = () => ({ status: 500, body: 'err' });
		const result = await sendDigest(fixtureUrl, buildTeamDigest(NOW), { backoffMs: [1, 1] });
		assert.deepEqual(result, { ok: false, attempts: 3, status: 500, error: 'HTTP 500' });
		assert.equal(fixtureRequests.length, 3);
	});

	test('retries network/timeout errors via the injected fetch', async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls++;
			if (calls === 1) { throw new Error('socket hang up'); }
			return new Response('ok', { status: 200 });
		}) as unknown as typeof fetch;
		const result = await sendDigest('https://hooks.slack.com/services/T/B/X', buildTeamDigest(NOW), { fetchImpl, backoffMs: [1] });
		assert.deepEqual(result, { ok: true, attempts: 2, status: 200, error: null });
		assert.equal(calls, 2);
	});
});

// ── scheduling ─────────────────────────────────────────────────────────────────

describe('maybeSendScheduledDigest / runDigestNow', () => {
	test('sends at most once per period, only on the configured UTC day, and records state', async () => {
		fixtureRequests = [];
		fixtureBehavior = () => ({ status: 200, body: 'ok' });
		getDb().prepare('DELETE FROM digest_state').run();
		const env = { DIGEST_WEBHOOK_URL: fixtureUrl, DIGEST_DAY_OF_WEEK: '1' }; // Monday; NOW is a Monday

		const first = await maybeSendScheduledDigest(NOW, { env, backoffMs: [1] });
		assert.equal(first.sent, true);
		assert.equal(first.reason, 'sent');
		assert.equal(first.period?.key, PERIOD_FROM);
		assert.equal(fixtureRequests.length, 1);
		const state = getDigestState();
		assert.equal(state.last_sent_period, PERIOD_FROM);
		assert.equal(state.last_status, 'ok');
		assert.equal(state.last_fluency_stage, 3);

		const second = await maybeSendScheduledDigest(NOW, { env, backoffMs: [1] });
		assert.equal(second.sent, false);
		assert.equal(second.reason, 'already-sent');
		assert.equal(fixtureRequests.length, 1, 'at most once per period');

		const wrongDay = await maybeSendScheduledDigest(NOW, { env: { ...env, DIGEST_DAY_OF_WEEK: '2' }, backoffMs: [1] });
		assert.equal(wrongDay.reason, 'not-scheduled-day');

		const unconfigured = await maybeSendScheduledDigest(NOW, { env: {}, backoffMs: [1] });
		assert.equal(unconfigured.reason, 'not-configured');
		assert.equal(fixtureRequests.length, 1);
	});

	test('runDigestNow sends regardless of the day of week and reports when unconfigured', async () => {
		fixtureRequests = [];
		fixtureBehavior = () => ({ status: 200, body: 'ok' });
		getDb().prepare('DELETE FROM digest_state').run();
		const env = { DIGEST_WEBHOOK_URL: fixtureUrl, DIGEST_DAY_OF_WEEK: '5' }; // Friday; NOW is Monday

		const result = await runDigestNow(NOW, { env, backoffMs: [1] });
		assert.equal(result.ok, true);
		assert.equal(result.period?.key, PERIOD_FROM);
		assert.equal(fixtureRequests.length, 1);
		assert.equal(getDigestState().last_sent_period, PERIOD_FROM);

		const unconfigured = await runDigestNow(NOW, { env: {}, backoffMs: [1] });
		assert.equal(unconfigured.ok, false);
		assert.ok(unconfigured.error?.includes('DIGEST_WEBHOOK_URL'));
	});

	test('getDigestConfigFromEnv validates the URL, day and timeout', () => {
		assert.deepEqual(getDigestConfigFromEnv({}), { webhookUrl: null, dayOfWeek: 1, timeoutMs: 10_000 });
		assert.deepEqual(
			getDigestConfigFromEnv({ DIGEST_WEBHOOK_URL: 'https://hooks.slack.com/services/x', DIGEST_DAY_OF_WEEK: '6', DIGEST_TIMEOUT_MS: '30000' }),
			{ webhookUrl: 'https://hooks.slack.com/services/x', dayOfWeek: 6, timeoutMs: 30_000 },
		);
		assert.equal(getDigestConfigFromEnv({ DIGEST_WEBHOOK_URL: 'not a url' }).webhookUrl, null);
		assert.equal(getDigestConfigFromEnv({ DIGEST_WEBHOOK_URL: 'ftp://x' }).webhookUrl, null);
		assert.equal(getDigestConfigFromEnv({ DIGEST_DAY_OF_WEEK: '9' }).dayOfWeek, 1);
		assert.equal(getDigestConfigFromEnv({ DIGEST_TIMEOUT_MS: '10' }).timeoutMs, 10_000);
	});
});

// ── admin route ────────────────────────────────────────────────────────────────

/** Posts the /admin "send digest" form as `user`'s signed-in browser would (same-origin, with the session's CSRF token). */
function sendDigestForm(user: UserRow | null): Promise<Response> {
	const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin' };
	const form = new URLSearchParams();
	if (user) {
		const session = encodeSession(makeClaims(user.id));
		headers.Cookie = `${COOKIE_NAME}=${session}`;
		form.set('csrf', csrfTokenForSession(session));
	}
	return Promise.resolve(app.request('/admin/digest/send', { method: 'POST', headers, body: form.toString() }));
}

describe('POST /admin/digest/send', () => {
	test('an admin sends the digest from /admin; non-admin gets 403, unauthenticated 401', async () => {
		fixtureRequests = [];
		fixtureBehavior = () => ({ status: 200, body: 'ok' });
		getDb().prepare('DELETE FROM digest_state').run();
		process.env.DIGEST_WEBHOOK_URL = fixtureUrl;
		try {
			assert.equal((await sendDigestForm(null)).status, 401);

			const nonAdmin = await sendDigestForm(member);
			assert.equal(nonAdmin.status, 403);
			assert.equal(fixtureRequests.length, 0, 'non-admin must not trigger a send');

			const res = await sendDigestForm(admin);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get('cache-control'), 'private, no-store');
			const html = await res.text();
			// The route runs against the real clock: the period is the last 7 complete UTC days.
			const sentFor = /Digest sent for (\d{4}-\d{2}-\d{2})\./.exec(html);
			assert.ok(sentFor, 'the page confirms the send');
			assert.equal(new Date(`${sentFor[1]}T00:00:00Z`).getTime(), Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) - 7 * 86_400_000);
			assert.equal(fixtureRequests.length, 1);
			assert.equal(getDigestState().last_status, 'ok');
		} finally {
			delete process.env.DIGEST_WEBHOOK_URL;
		}
	});

	test('returns 502 with the reason when no webhook is configured', async () => {
		delete process.env.DIGEST_WEBHOOK_URL;
		const res = await sendDigestForm(admin);
		assert.equal(res.status, 502);
		assert.match(await res.text(), /The digest was not sent: DIGEST_WEBHOOK_URL is not configured/);
	});

	test('the former bearer route refuses even an admin and sends nothing', async () => {
		fixtureRequests = [];
		process.env.DIGEST_WEBHOOK_URL = fixtureUrl;
		try {
			const res = await app.request('/api/admin/digest/send', { method: 'POST', headers: { Authorization: `Bearer ${tokenFor(admin)}` } });
			assert.equal(res.status, 403);
			assert.equal(((await res.json()) as { code: string }).code, 'admin_dashboard_only');
			assert.equal(fixtureRequests.length, 0);
		} finally {
			delete process.env.DIGEST_WEBHOOK_URL;
		}
	});
});
