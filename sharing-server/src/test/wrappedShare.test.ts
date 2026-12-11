/**
 * Published Wrapped reviews: POST/GET/DELETE /api/wrapped-shares (bearer-authenticated) and the
 * anonymous GET /w/:id and /w/:id/card.png.
 *
 * Isolated temporary SQLite via LOCAL_DATA_DIR; GitHub token validation is stubbed through
 * globalThis.fetch, never a live call. The anonymous routes are requested with no credentials
 * at all, and the rendered HTML is checked for the absence of the owner's identity.
 */
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createApp } from '../app.js';
import { closeDb, getDb, upsertUser } from '../db.js';
import { MAX_WRAPPED_IMAGE_BYTES, MAX_WRAPPED_SHARE_BODY_BYTES, PUBLIC_GLOBAL_RATE_MAX, PUBLIC_IP_RATE_MAX } from '../config.js';
import { RequestThrottle } from '../requestThrottle.js';
import { publicThrottle } from '../routes/wrappedSharePage.js';
import { decodeWrappedImage, validateWrappedSharePayload, wrappedPeriodKey } from '../validation/wrappedShareSchema.js';
import { clearWrappedShareCache, getPublicWrappedShare, purgeExpiredWrappedShares, scheduleWrappedSharePurge, upsertWrappedShare } from '../wrappedShares.js';

const realFetch = globalThis.fetch;
const ENV_KEYS = ['LOCAL_DATA_DIR', 'ADMIN_GITHUB_LOGINS', 'ALLOWED_GITHUB_ORG', 'WRAPPED_SHARING_ENABLED', 'WRAPPED_SHARE_TTL_DAYS', 'BASE_URL'] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
let dataDir: string;
let app: ReturnType<typeof createApp>;
let tokenCounter = 0;

before(() => {
	dataDir = mkdtempSync(join(process.cwd(), '.wrapped-share-test-'));
	process.env.LOCAL_DATA_DIR = dataDir;
	process.env.BASE_URL = 'https://team.example.test';
	delete process.env.ADMIN_GITHUB_LOGINS;
	delete process.env.ALLOWED_GITHUB_ORG;
	delete process.env.WRAPPED_SHARE_TTL_DAYS;
	app = createApp();
});

beforeEach(() => {
	process.env.WRAPPED_SHARING_ENABLED = 'true';
	getDb().exec('DELETE FROM wrapped_shares; DELETE FROM users;');
	clearWrappedShareCache();
	publicThrottle.reset();
});

afterEach(() => { globalThis.fetch = realFetch; });

after(() => {
	closeDb();
	for (const key of ENV_KEYS) {
		if (originalEnv[key] === undefined) { delete process.env[key]; } else { process.env[key] = originalEnv[key]; }
	}
	rmSync(dataDir, { recursive: true, force: true });
});

/** Stub GitHub auth so a fresh bearer token resolves to the given user; returns request headers. */
function signIn(userId: number, login: string): Record<string, string> {
	upsertUser(userId, login, `${login} Fullname`, `https://avatars.example.test/${login}.png`);
	globalThis.fetch = async () => Response.json({ id: userId, login, name: `${login} Fullname`, avatar_url: `https://avatars.example.test/${login}.png` });
	return { Authorization: `Bearer gho_test_${login}_${++tokenCounter}`, 'Content-Type': 'application/json' };
}

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) { crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** A real, tiny PNG of the given pixel size (grey, one channel). */
function png(width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth; colour type 0 (greyscale) and the rest stay 0
	const pixels = deflateSync(Buffer.alloc((width + 1) * height));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

const dataUrl = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString('base64')}`;

function validPayload(): Record<string, unknown> {
	return {
		version: 1,
		period: { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-09' },
		totals: { tokens: 99_400_000, sessions: 430, interactions: 3120, activeDays: 168, streakDays: 12 },
		weeklyTokens: [1000, 250_000, 0, 4_000_000],
		models: [{ name: 'Claude Sonnet 4.5', share: 0.46 }, { name: 'GPT-5', share: 0.22 }],
		tools: [{ name: 'Read File', share: 0.3 }],
		archetype: 'delegator',
		chronotype: 'nightOwl',
		peakHour: 22,
		fluency: {
			quarters: [{ quarter: 1, overall: 2, stages: [2, 2, 1, 2, 1, 2] }, { quarter: 4, overall: 3, stages: [3, 2, 3, 4, 1, 4] }],
			growth: { category: 'agentic', from: 1, to: 3 },
		},
	};
}

async function publish(headers: Record<string, string>, body: unknown = { payload: validPayload(), image: dataUrl(png(1080, 1350)) }): Promise<Response> {
	return app.request('/api/wrapped-shares', { method: 'POST', headers, body: JSON.stringify(body) });
}

async function publishedId(headers: Record<string, string>, body?: unknown): Promise<string> {
	const res = await publish(headers, body);
	assert.equal(res.status, 200);
	return ((await res.json()) as { id: string }).id;
}

describe('validateWrappedSharePayload', () => {
	test('accepts a full payload and returns only the allowlisted fields', () => {
		const result = validateWrappedSharePayload(validPayload());
		assert.ok(result.ok);
		assert.deepEqual(result.value, validPayload());
		assert.equal(wrappedPeriodKey(result.value.period), 'year-2026');
	});

	test('accepts the rolling periods and a payload without fluency or labels', () => {
		const result = validateWrappedSharePayload({ ...validPayload(), period: { id: 'last30', startDay: '2026-11-10', endDay: '2026-12-09' }, fluency: null, archetype: null, chronotype: null, peakHour: -1, models: [], tools: [] });
		assert.ok(result.ok);
		assert.equal(wrappedPeriodKey(result.value.period), 'last30');
	});

	test('rejects unknown fields at every level, so nothing extra can ride along', () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			['payload', { ...validPayload(), login: 'octocat' }],
			['period', { ...validPayload(), period: { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-09', machine: 'laptop' } }],
			['totals', { ...validPayload(), totals: { tokens: 1, sessions: 1, interactions: 1, activeDays: 1, streakDays: 1, costUsd: 12 } }],
			['models', { ...validPayload(), models: [{ name: 'GPT-5', share: 0.5, repository: 'secret-repo' }] }],
			['fluency', { ...validPayload(), fluency: { quarters: [{ quarter: 1, overall: 2, stages: [1, 1, 1, 1, 1, 1], tips: ['x'] }], growth: null } }],
		];
		for (const [where, payload] of cases) {
			assert.equal(validateWrappedSharePayload(payload).ok, false, `extra field in ${where}`);
		}
	});

	test('rejects names that carry markup or control characters', () => {
		for (const name of ['<script>alert(1)</script>', 'a"onload="x', "it's", 'line\nbreak', '', ' leading space', 'x'.repeat(81), '&amp;']) {
			assert.equal(validateWrappedSharePayload({ ...validPayload(), models: [{ name, share: 0.5 }] }).ok, false, JSON.stringify(name));
		}
	});

	test('rejects out-of-range numbers, bad days, unknown ids and malformed fluency', () => {
		const bad: Array<Record<string, unknown>> = [
			{ version: 2 },
			{ period: { id: 'month', startDay: '2026-01-01', endDay: '2026-01-31' } },
			{ period: { id: 'year', year: 2026, startDay: '2026-12-09', endDay: '2026-01-01' } },
			{ period: { id: 'last30', year: 2026, startDay: '2026-11-10', endDay: '2026-12-09' } },
			{ totals: { tokens: -1, sessions: 1, interactions: 1, activeDays: 1, streakDays: 1 } },
			{ totals: { tokens: 1.5, sessions: 1, interactions: 1, activeDays: 1, streakDays: 1 } },
			{ totals: { tokens: 1, sessions: 1, interactions: 1, activeDays: 400, streakDays: 1 } },
			{ weeklyTokens: new Array(55).fill(1) },
			{ models: [{ name: 'A', share: 0.1 }, { name: 'B', share: 0.1 }, { name: 'C', share: 0.1 }, { name: 'D', share: 0.1 }] },
			{ models: [{ name: 'A', share: 1.5 }] },
			{ archetype: 'wizard' },
			{ chronotype: 'vampire' },
			{ peakHour: 24 },
			{ fluency: { quarters: [], growth: null } },
			{ fluency: { quarters: [{ quarter: 2, overall: 2, stages: [1, 1, 1, 1, 1, 1] }, { quarter: 1, overall: 2, stages: [1, 1, 1, 1, 1, 1] }], growth: null } },
			{ fluency: { quarters: [{ quarter: 1, overall: 5, stages: [1, 1, 1, 1, 1, 1] }], growth: null } },
			{ fluency: { quarters: [{ quarter: 1, overall: 2, stages: [1, 1, 1] }], growth: null } },
			{ fluency: { quarters: [{ quarter: 1, overall: 2, stages: [1, 1, 1, 1, 1, 1] }], growth: { category: 'agentic', from: 3, to: 2 } } },
			{ fluency: { quarters: [{ quarter: 1, overall: 2, stages: [1, 1, 1, 1, 1, 1] }], growth: { category: 'charisma', from: 1, to: 2 } } },
		];
		for (const override of bad) {
			assert.equal(validateWrappedSharePayload({ ...validPayload(), ...override }).ok, false, JSON.stringify(override));
		}
		for (const notObject of [null, [], 'text', 4]) { assert.equal(validateWrappedSharePayload(notObject).ok, false); }
	});
});

describe('decodeWrappedImage', () => {
	test('accepts a PNG within the limits and treats a missing image as none', () => {
		const bytes = png(1080, 1350);
		const result = decodeWrappedImage(dataUrl(bytes));
		assert.ok(result.ok);
		assert.deepEqual(result.value, bytes);
		assert.deepEqual(decodeWrappedImage(undefined), { ok: true, value: null });
		assert.deepEqual(decodeWrappedImage(null), { ok: true, value: null });
	});

	test('rejects other types, broken base64, non-PNG bytes, oversized pixels and oversized files', () => {
		assert.equal(decodeWrappedImage(42).ok, false);
		assert.equal(decodeWrappedImage(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`).ok, false);
		assert.equal(decodeWrappedImage('data:image/png;base64,not base64!').ok, false);
		assert.equal(decodeWrappedImage(dataUrl(Buffer.from('GIF89a, not a PNG at all, padded to length....'))).ok, false);
		assert.equal(decodeWrappedImage(dataUrl(png(1080, 1350).subarray(0, 20))).ok, false, 'truncated before the end of IHDR');
		assert.equal(decodeWrappedImage(dataUrl(png(2401, 10))).ok, false);
		assert.equal(decodeWrappedImage(dataUrl(png(10, 3001))).ok, false);
		const huge = Buffer.concat([png(10, 10), Buffer.alloc(MAX_WRAPPED_IMAGE_BYTES)]);
		assert.match((decodeWrappedImage(dataUrl(huge)) as { error: string }).error, /too large/);
	});
});

describe('RequestThrottle', () => {
	const options = { perClientMax: 3, globalMax: 5, windowMs: 1000, maxClients: 4 };

	test('refuses a client over its own budget and tells it when to retry', () => {
		const throttle = new RequestThrottle(options);
		for (let i = 0; i < 3; i++) { assert.deepEqual(throttle.check('a', 0), { allowed: true }); }
		assert.deepEqual(throttle.check('a', 400), { allowed: false, reason: 'client', retryAfterSeconds: 1 });
		assert.deepEqual(throttle.check('b', 400), { allowed: true }, 'another client is unaffected');
		assert.deepEqual(throttle.check('a', 1000), { allowed: true }, 'a new window starts');
	});

	test('the shared budget stops a flood spread over many addresses', () => {
		const throttle = new RequestThrottle(options);
		for (let i = 0; i < 5; i++) { assert.equal(throttle.check(`client-${i}`, 0).allowed, true); }
		assert.deepEqual(throttle.check('client-5', 10), { allowed: false, reason: 'global', retryAfterSeconds: 1 });
		assert.equal(throttle.check('client-5', 1000).allowed, true);
	});

	test('a client refused for its own budget does not spend the shared budget', () => {
		const throttle = new RequestThrottle(options);
		for (let i = 0; i < 20; i++) { throttle.check('noisy', 0); }
		assert.equal(throttle.check('quiet-1', 0).allowed, true);
		assert.equal(throttle.check('quiet-2', 0).allowed, true, 'only the 3 served requests of the noisy client counted');
		assert.equal(throttle.check('quiet-3', 0).allowed, false);
	});

	test('the tracked-client map stays bounded when addresses rotate', () => {
		const throttle = new RequestThrottle({ ...options, globalMax: 1_000_000 });
		for (let i = 0; i < 500; i++) { throttle.check(`rotating-${i}`, 0); }
		assert.ok(throttle.trackedClients <= options.maxClients);
	});
});

describe('POST /api/wrapped-shares', () => {
	test('needs a bearer token', async () => {
		const res = await app.request('/api/wrapped-shares', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload: validPayload() }) });
		assert.equal(res.status, 401);
		assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM wrapped_shares').get()!.n, 0);
	});

	test('is refused while sharing is not enabled, and stores nothing', async () => {
		delete process.env.WRAPPED_SHARING_ENABLED;
		const res = await publish(signIn(1, 'alice'));
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: 'Wrapped sharing is not enabled on this server.' });
		assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM wrapped_shares').get()!.n, 0);
	});

	test('stores the share and returns an unguessable id and its path', async () => {
		const res = await publish(signIn(1, 'alice'));
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
		const body = await res.json() as Record<string, unknown>;
		assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'id', 'ok', 'path', 'periodKey', 'updatedAt']);
		assert.match(body.id as string, /^[A-Za-z0-9_-]{22}$/);
		assert.equal(body.path, `/w/${body.id}`);
		assert.equal(body.periodKey, 'year-2026');
		const days = (Date.parse(body.expiresAt as string) - Date.parse(body.updatedAt as string)) / 86_400_000;
		assert.equal(days, 365);
	});

	test('republishing a period keeps the link and replaces the content; another period gets its own', async () => {
		const headers = signIn(1, 'alice');
		const first = await publishedId(headers);
		const again = await publishedId(headers, { payload: { ...validPayload(), totals: { tokens: 5, sessions: 1, interactions: 1, activeDays: 1, streakDays: 1 } } });
		assert.equal(again, first);
		const share = getPublicWrappedShare(first)!;
		assert.equal(share.payload.totals.tokens, 5);
		assert.equal(share.hasImage, false, 'the earlier image went with the earlier content');
		const other = await publishedId(headers, { payload: { ...validPayload(), period: { id: 'last30', startDay: '2026-11-10', endDay: '2026-12-09' } } });
		assert.notEqual(other, first);
	});

	test('two members publishing the same period get different links', async () => {
		const alice = await publishedId(signIn(1, 'alice'));
		const bob = await publishedId(signIn(2, 'bob'));
		assert.notEqual(alice, bob);
	});

	test('rejects an invalid payload, an invalid image, unknown top-level fields and non-JSON', async () => {
		const headers = signIn(1, 'alice');
		assert.equal((await publish(headers, { payload: { ...validPayload(), login: 'alice' } })).status, 400);
		assert.equal((await publish(headers, { payload: validPayload(), image: 'data:text/html;base64,PGI+' })).status, 400);
		assert.equal((await publish(headers, { payload: validPayload(), owner: 7 })).status, 400);
		assert.equal((await publish(headers, [validPayload()])).status, 400);
		assert.equal((await app.request('/api/wrapped-shares', { method: 'POST', headers, body: '{not json' })).status, 400);
		assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM wrapped_shares').get()!.n, 0);
	});

	test('refuses an oversized body with 413 before authenticating', async () => {
		globalThis.fetch = (() => { throw new Error('Unexpected network call: an oversized body must be refused before auth'); }) as typeof fetch;
		const res = await app.request('/api/wrapped-shares', {
			method: 'POST',
			headers: { Authorization: 'Bearer gho_never_checked', 'Content-Type': 'application/json' },
			body: `{"payload":"${'x'.repeat(MAX_WRAPPED_SHARE_BODY_BYTES)}"}`,
		});
		assert.equal(res.status, 413);
	});

	test('honours WRAPPED_SHARE_TTL_DAYS and falls back to a year for nonsense', async () => {
		const headers = signIn(1, 'alice');
		process.env.WRAPPED_SHARE_TTL_DAYS = '7';
		const short = await (await publish(headers)).json() as { expiresAt: string; updatedAt: string };
		assert.equal((Date.parse(short.expiresAt) - Date.parse(short.updatedAt)) / 86_400_000, 7);
		process.env.WRAPPED_SHARE_TTL_DAYS = '0';
		const fallback = await (await publish(headers)).json() as { expiresAt: string; updatedAt: string };
		assert.equal((Date.parse(fallback.expiresAt) - Date.parse(fallback.updatedAt)) / 86_400_000, 365);
		delete process.env.WRAPPED_SHARE_TTL_DAYS;
	});
});

describe('GET and DELETE /api/wrapped-shares', () => {
	test('lists only the caller\'s own shares', async () => {
		const aliceHeaders = signIn(1, 'alice');
		const aliceId = await publishedId(aliceHeaders);
		const bobHeaders = signIn(2, 'bob');
		const bobId = await publishedId(bobHeaders);
		const res = await app.request('/api/wrapped-shares', { headers: bobHeaders });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
		const { shares } = await res.json() as { shares: Array<Record<string, unknown>> };
		assert.deepEqual(shares.map(share => share.id), [bobId]);
		assert.deepEqual(Object.keys(shares[0]).sort(), ['expiresAt', 'id', 'path', 'periodKey', 'updatedAt']);
		assert.ok(!JSON.stringify(shares).includes(aliceId));
		assert.equal((await app.request('/api/wrapped-shares')).status, 401);
	});

	test('a member cannot delete someone else\'s share, and the answer does not reveal that it exists', async () => {
		const aliceId = await publishedId(signIn(1, 'alice'));
		const bobHeaders = signIn(2, 'bob');
		const foreign = await app.request(`/api/wrapped-shares/${aliceId}`, { method: 'DELETE', headers: bobHeaders });
		const unknown = await app.request('/api/wrapped-shares/AAAAAAAAAAAAAAAAAAAAAA', { method: 'DELETE', headers: bobHeaders });
		assert.equal(foreign.status, 404);
		assert.deepEqual(await foreign.json(), await unknown.json());
		assert.equal((await app.request(`/w/${aliceId}`)).status, 200, 'still published');
		assert.equal((await app.request(`/api/wrapped-shares/${aliceId}`, { method: 'DELETE' })).status, 401);
	});

	test('the owner can stop sharing, and the link and image stop working at once', async () => {
		const headers = signIn(1, 'alice');
		const id = await publishedId(headers);
		assert.equal((await app.request(`/w/${id}`)).status, 200); // warms the lookup cache
		const res = await app.request(`/api/wrapped-shares/${id}`, { method: 'DELETE', headers });
		assert.deepEqual(await res.json(), { ok: true });
		assert.equal((await app.request(`/w/${id}`)).status, 404);
		assert.equal((await app.request(`/w/${id}/card.png`)).status, 404);
	});
});

describe('GET /w/:id (anonymous)', () => {
	test('serves the story without any credentials, with caching and security headers', async () => {
		const id = await publishedId(signIn(1, 'alice'));
		globalThis.fetch = (() => { throw new Error('Unexpected network call: the public page must not authenticate'); }) as typeof fetch;
		const res = await app.request(`/w/${id}`);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('Content-Type')!, /^text\/html/);
		assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');
		assert.ok(res.headers.get('ETag'));
		assert.equal(res.headers.get('Set-Cookie'), null);
		const csp = res.headers.get('Content-Security-Policy')!;
		assert.match(csp, /script-src 'nonce-/);
		assert.match(csp, /frame-ancestors 'none'/);
		const html = await res.text();
		for (const expected of ['2026, wrapped', '99.4M', '430', '168', 'Claude Sonnet 4.5', 'Read File', 'The Delegator', 'Night owl, busiest around 10 PM', 'Biggest growth: Agentic', 'From Stage 1 to Stage 3 between Q1 and Q4.']) {
			assert.ok(html.includes(expected), `page shows ${expected}`);
		}
		assert.ok(html.includes(`<meta property="og:image" content="https://team.example.test/w/${id}/card.png">`));
		assert.ok(html.includes('<meta name="robots" content="noindex">'));
		const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1];
		assert.equal((html.match(/<script/g) ?? []).length, 1);
		assert.ok(html.includes(`<script nonce="${nonce}">`), 'the only script carries the CSP nonce');
	});

	test('never contains the owner: no login, name, avatar, internal id or period key', async () => {
		const id = await publishedId(signIn(424242, 'sentinel-login'));
		const html = await (await app.request(`/w/${id}`)).text();
		for (const sentinel of ['sentinel-login', 'Fullname', 'avatars.example.test', '424242', 'year-2026', 'user_id', 'gho_']) {
			assert.ok(!html.includes(sentinel), `page must not contain ${sentinel}`);
		}
	});

	test('renders a share with no image, no fluency and no labels', async () => {
		const id = await publishedId(signIn(1, 'alice'), { payload: { ...validPayload(), period: { id: 'last90', startDay: '2026-09-11', endDay: '2026-12-09' }, models: [], tools: [], archetype: null, chronotype: null, peakHour: -1, fluency: null, weeklyTokens: [] } });
		const res = await app.request(`/w/${id}`);
		const html = await res.text();
		assert.equal(res.status, 200);
		assert.ok(html.includes('The last 90 days, wrapped'));
		assert.ok(!html.includes('og:image'));
		assert.ok(!html.includes('card.png'));
		assert.ok(!html.includes('Top models'));
		assert.ok(!html.includes('Fluency over time'));
		assert.equal((await app.request(`/w/${id}/card.png`)).status, 404);
	});

	test('answers 304 for a matching ETag and a fresh page after republishing', async () => {
		const headers = signIn(1, 'alice');
		const id = await publishedId(headers);
		const etag = (await app.request(`/w/${id}`)).headers.get('ETag')!;
		const cached = await app.request(`/w/${id}`, { headers: { 'If-None-Match': etag } });
		assert.equal(cached.status, 304);
		assert.equal(await cached.text(), '');
		await new Promise(resolve => setTimeout(resolve, 5));
		await publishedId(headers);
		assert.equal((await app.request(`/w/${id}`, { headers: { 'If-None-Match': etag } })).status, 200);
	});

	test('unknown, malformed and expired ids are all a plain 404', async () => {
		upsertUser(1, 'alice', 'alice', null);
		const validated = validateWrappedSharePayload(validPayload());
		assert.ok(validated.ok);
		const expired = upsertWrappedShare(1, 'year-2026', validated.value, null, 1, new Date(Date.now() - 2 * 86_400_000));
		for (const id of [expired.id, 'AAAAAAAAAAAAAAAAAAAAAA', 'short', 'a'.repeat(23), '..%2F..%2Fetc', "x'OR'1'='1xxxxxxxxxxxx"]) {
			const res = await app.request(`/w/${id}`);
			assert.equal(res.status, 404, id);
			assert.equal(res.headers.get('Cache-Control'), 'no-store', 'a 404 must not be stored by a CDN');
			assert.equal(await res.text(), 'Not found');
		}
		assert.equal(purgeExpiredWrappedShares(), 1);
	});

	test('is a 404 for every id while sharing is not enabled, even for a stored share', async () => {
		const id = await publishedId(signIn(1, 'alice'));
		delete process.env.WRAPPED_SHARING_ENABLED;
		const page = await app.request(`/w/${id}`);
		assert.equal(page.status, 404);
		assert.equal(page.headers.get('Cache-Control'), 'no-store');
		const card = await app.request(`/w/${id}/card.png`);
		assert.equal(card.status, 404);
		assert.equal(card.headers.get('Cache-Control'), 'no-store');
	});

	test('does not fall through to the dashboard sign-in for /w paths', async () => {
		const res = await app.request('/w/AAAAAAAAAAAAAAAAAAAAAA', { redirect: 'manual' });
		assert.equal(res.status, 404);
		assert.equal(res.headers.get('Location'), null);
	});
});

describe('GET /w/:id/card.png (anonymous)', () => {
	test('serves the stored image bytes as a PNG', async () => {
		const bytes = png(1080, 1350);
		const id = await publishedId(signIn(1, 'alice'), { payload: validPayload(), image: dataUrl(bytes) });
		const res = await app.request(`/w/${id}/card.png`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Content-Type'), 'image/png');
		assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
		assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');
		assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
	});
});

describe('public rate limiting', () => {
	test('one address is cut off at its budget with 429 and Retry-After; others keep being served', async () => {
		const id = await publishedId(signIn(1, 'alice'));
		const from = (ip: string) => app.request(`/w/${id}`, { headers: { 'x-forwarded-for': ip } });
		for (let i = 0; i < PUBLIC_IP_RATE_MAX; i++) { assert.equal((await from('203.0.113.7')).status, 200); }
		const limited = await from('203.0.113.7');
		assert.equal(limited.status, 429);
		assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
		assert.equal(limited.headers.get('Cache-Control'), 'no-store');
		assert.equal((await app.request(`/w/${id}/card.png`, { headers: { 'x-forwarded-for': '203.0.113.7' } })).status, 429, 'the image shares the budget');
		assert.equal((await from('203.0.113.8')).status, 200);
	});

	test('a flood from rotating addresses is cut off by the shared budget with 503, before any lookup', async () => {
		const id = await publishedId(signIn(1, 'alice'));
		for (let i = 0; i < PUBLIC_GLOBAL_RATE_MAX; i++) { publicThrottle.check(`198.51.100.${i}`); }
		const res = await app.request(`/w/${id}`, { headers: { 'x-forwarded-for': '192.0.2.1' } });
		assert.equal(res.status, 503);
		assert.ok(Number(res.headers.get('Retry-After')) >= 1);
		assert.equal((await app.request('/health')).status, 200, 'the rest of the server keeps answering');
	});

	test('requests for unknown ids count against the budget too', async () => {
		for (let i = 0; i < PUBLIC_IP_RATE_MAX; i++) { await app.request('/w/AAAAAAAAAAAAAAAAAAAAAA', { headers: { 'x-forwarded-for': '203.0.113.9' } }); }
		assert.equal((await app.request('/w/AAAAAAAAAAAAAAAAAAAAAA', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 429);
	});
});

describe('scheduleWrappedSharePurge', () => {
	const quietLog = { log: () => {}, error: () => {} };

	test('removes expired shares at once and keeps live ones', () => {
		upsertUser(1, 'alice', 'alice', null);
		const validated = validateWrappedSharePayload(validPayload());
		assert.ok(validated.ok);
		const expired = upsertWrappedShare(1, 'year-2025', validated.value, null, 1, new Date(Date.now() - 2 * 86_400_000));
		const live = upsertWrappedShare(1, 'year-2026', validated.value, null, 365);
		const messages: string[] = [];
		const stop = scheduleWrappedSharePurge(60_000, { purge: () => purgeExpiredWrappedShares(), log: { log: (m: string) => messages.push(m), error: () => {} } });
		stop();
		const ids = (getDb().prepare('SELECT id FROM wrapped_shares').all() as Array<{ id: string }>).map(row => row.id);
		assert.deepEqual(ids, [live.id]);
		assert.ok(!ids.includes(expired.id));
		assert.deepEqual(messages, ['[wrapped] Removed 1 expired shared Wrapped review(s)']);
	});

	test('runs again on every interval until stopped', async () => {
		let runs = 0;
		const stop = scheduleWrappedSharePurge(10, { purge: () => { runs++; return 0; }, log: quietLog });
		await new Promise(resolve => setTimeout(resolve, 75));
		stop();
		const atStop = runs;
		assert.ok(atStop >= 3, `ran ${atStop} times in 75 ms at a 10 ms interval`);
		await new Promise(resolve => setTimeout(resolve, 40));
		assert.equal(runs, atStop, 'no runs after stopping');
	});

	test('an interval of 0 purges once, at startup only', async () => {
		let runs = 0;
		scheduleWrappedSharePurge(0, { purge: () => { runs++; return 0; }, log: quietLog });
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(runs, 1);
	});

	test('a failing purge is logged, not thrown, and the schedule keeps going', async () => {
		const errors: unknown[] = [];
		let runs = 0;
		const stop = scheduleWrappedSharePurge(10, { purge: () => { runs++; throw new Error('database is locked'); }, log: { log: () => {}, error: (...args: unknown[]) => errors.push(args) } });
		await new Promise(resolve => setTimeout(resolve, 45));
		stop();
		assert.ok(runs >= 2, 'it tried again after the failure');
		assert.equal(errors.length, runs);
		assert.match(String((errors[0] as unknown[])[0]), /Removing expired shared Wrapped reviews failed/);
	});
});
