/**
 * Tests for the `segment` command's optional API mode: when AI_ENGINEERING_FLUENCY_API_URL and
 * AI_ENGINEERING_FLUENCY_API_TOKEN point at a running `serve` instance, the segment is fetched
 * from its slim `/usage?fields=…` endpoint (short timeout) and any error/timeout falls back to
 * the local path. Tests cli/src/commands/segment.ts (fetch/mapping/env parsing) against both a
 * stubbed fetch and a real in-process `serve` server.
 *
 * HOME/USERPROFILE (and friends) point at a scratch dir, so the real server's session discovery
 * only ever sees the fixture planted there — never the machine's real session stores. node --test
 * runs each test file in its own process, so the env changes below are contained. The scratch dir
 * is not under os.tmpdir(): the shared safe file reader refuses to read session files there.
 */
import test, { after, before } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';

import {
	segmentApiSourceFromEnv,
	fetchSegmentEntryFromApi,
	tryFetchSegmentEntryFromApi,
	SEGMENT_API_URL_ENV,
	SEGMENT_API_TOKEN_ENV,
	SEGMENT_API_TIMEOUT_MS_ENV,
	DEFAULT_SEGMENT_API_TIMEOUT_MS,
	SEGMENT_API_FIELDS,
	type SegmentApiSource,
} from '../commands/segment';
import { startServeServer, type ServeServerHandle } from '../commands/serve';

// cli/out/ is git-ignored build output; compiled test bundles live in cli/out/test/.
const fakeHome = fs.mkdtempSync(path.join(__dirname, '..', 'segment-api-home-'));

const REDIRECTED = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
const CLEARED = ['CODEX_HOME', 'HERMES_HOME', 'VIBE_HOME', 'CLAUDE_CONFIG_DIR', 'WSL_DISTRO_NAME', 'WSL_INTEROP'];
const API_ENVS = [SEGMENT_API_URL_ENV, SEGMENT_API_TOKEN_ENV, SEGMENT_API_TIMEOUT_MS_ENV];
const savedEnv: Record<string, string | undefined> = {};
for (const name of [...REDIRECTED, ...CLEARED, 'AI_ENGINEERING_FLUENCY_WSL', ...API_ENVS]) {
	savedEnv[name] = process.env[name];
}
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.APPDATA = path.join(fakeHome, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(fakeHome, 'AppData', 'Local');
process.env.XDG_CONFIG_HOME = path.join(fakeHome, '.config');
process.env.XDG_DATA_HOME = path.join(fakeHome, '.local', 'share');
process.env.AI_ENGINEERING_FLUENCY_WSL = '0';
for (const name of CLEARED) { delete process.env[name]; }
for (const name of API_ENVS) { delete process.env[name]; }

after(() => {
	for (const name of Object.keys(savedEnv)) {
		if (savedEnv[name] === undefined) { delete process.env[name]; } else { process.env[name] = savedEnv[name]; }
	}
	fs.rmSync(fakeHome, { recursive: true, force: true });
});

// ── segmentApiSourceFromEnv ─────────────────────────────────────────────────

test('API mode is off unless both URL and token are set', () => {
	assert.equal(segmentApiSourceFromEnv({}), null);
	assert.equal(segmentApiSourceFromEnv({ [SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770' }), null);
	assert.equal(segmentApiSourceFromEnv({ [SEGMENT_API_TOKEN_ENV]: 'secret' }), null);
	assert.equal(segmentApiSourceFromEnv({ [SEGMENT_API_URL_ENV]: '   ', [SEGMENT_API_TOKEN_ENV]: 'secret' }), null);
});

test('a valid URL + token enable API mode, with the default timeout and a normalized URL', () => {
	const source = segmentApiSourceFromEnv({
		[SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770/',
		[SEGMENT_API_TOKEN_ENV]: 'secret',
	});
	assert.deepEqual(source, {
		url: 'http://127.0.0.1:4770',
		token: 'secret',
		timeoutMs: DEFAULT_SEGMENT_API_TIMEOUT_MS,
	});
});

test('non-http(s) or unparseable URLs leave API mode off', () => {
	assert.equal(segmentApiSourceFromEnv({ [SEGMENT_API_URL_ENV]: 'not a url', [SEGMENT_API_TOKEN_ENV]: 't' }), null);
	assert.equal(segmentApiSourceFromEnv({ [SEGMENT_API_URL_ENV]: 'ftp://example.invalid', [SEGMENT_API_TOKEN_ENV]: 't' }), null);
});

test('the timeout env var overrides the default and is clamped to a sane range', () => {
	const custom = segmentApiSourceFromEnv({
		[SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770',
		[SEGMENT_API_TOKEN_ENV]: 't',
		[SEGMENT_API_TIMEOUT_MS_ENV]: '250',
	});
	assert.equal(custom?.timeoutMs, 250);

	const invalid = segmentApiSourceFromEnv({
		[SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770',
		[SEGMENT_API_TOKEN_ENV]: 't',
		[SEGMENT_API_TIMEOUT_MS_ENV]: 'abc',
	});
	assert.equal(invalid?.timeoutMs, DEFAULT_SEGMENT_API_TIMEOUT_MS);

	const negative = segmentApiSourceFromEnv({
		[SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770',
		[SEGMENT_API_TOKEN_ENV]: 't',
		[SEGMENT_API_TIMEOUT_MS_ENV]: '-5',
	});
	assert.equal(negative?.timeoutMs, DEFAULT_SEGMENT_API_TIMEOUT_MS);

	const huge = segmentApiSourceFromEnv({
		[SEGMENT_API_URL_ENV]: 'http://127.0.0.1:4770',
		[SEGMENT_API_TOKEN_ENV]: 't',
		[SEGMENT_API_TIMEOUT_MS_ENV]: '999999',
	});
	assert.equal(huge?.timeoutMs, 60_000);
});

// ── fetchSegmentEntryFromApi with a stubbed fetch ───────────────────────────

interface CapturedRequest {
	url: string;
	headers: Record<string, string>;
	hasSignal: boolean;
}

function stubFetch(status: number, body: unknown, captured: CapturedRequest[] = []): typeof fetch {
	return (async (url: unknown, init: unknown) => {
		const i = init as { headers?: Record<string, string>; signal?: unknown };
		captured.push({
			url: String(url),
			headers: i.headers ?? {},
			hasSignal: i.signal !== undefined && i.signal !== null,
		});
		const text = typeof body === 'string' ? body : JSON.stringify(body);
		return new Response(text, { status, headers: { 'Content-Type': 'application/json' } });
	}) as unknown as typeof fetch;
}

const SOURCE: SegmentApiSource = { url: 'http://127.0.0.1:4770', token: 'test-token', timeoutMs: 1_000 };

function usageEnvelope(data: unknown, generatedAt = '2026-12-09T10:00:00.000Z'): unknown {
	return { generatedAt, lastParse: '2026-12-09T09:59:58.000Z', cache: { enabled: true, entries: 1 }, data };
}

test('a 200 /usage response is mapped to a segment entry with the budget suffix', async () => {
	const budget = { kind: 'cost', unit: 'USD', limit: 10, spent: 3.2, pct: 32, state: 'ok', warningThresholdPct: 80, exceededThresholdPct: 100, period: 'month', monthKey: '2026-12' };
	const captured: CapturedRequest[] = [];
	const entry = await fetchSegmentEntryFromApi(SOURCE, stubFetch(200, usageEnvelope({
		today: { tokens: 1_234_567 },
		month: { tokens: 12_345_678 },
		last30Days: { tokens: 123_456_789 },
		lastUpdated: '2026-12-09T09:59:58.000Z',
		budget,
	}), captured));

	assert.equal(entry.todayTokens, 1_234_567);
	assert.equal(entry.thisMonthTokens, 12_345_678);
	assert.equal(entry.last30DaysTokens, 123_456_789);
	assert.equal(entry.formatted, '1.2M today · 12.3M month · 123.5M 30d · $3.20/$10.00');
	assert.deepEqual(entry.budget, budget);
	assert.equal(entry.updatedAt, '2026-12-09T10:00:00.000Z');

	// The request hits the slim /usage endpoint with the bearer token and a timeout signal.
	assert.equal(captured.length, 1);
	assert.ok(captured[0].url.startsWith('http://127.0.0.1:4770/usage?fields='), captured[0].url);
	assert.ok(decodeURIComponent(captured[0].url).includes(SEGMENT_API_FIELDS), captured[0].url);
	assert.equal(captured[0].headers.Authorization, 'Bearer test-token');
	assert.equal(captured[0].hasSignal, true);
});

test('the budget is rebuilt from known fields only before it reaches the cache file', async () => {
	const budget = { kind: 'tokens', unit: 'tokens', limit: 1000, spent: 500, pct: 50, state: 'warning', warningThresholdPct: 40, exceededThresholdPct: 100, period: 'month', monthKey: '2026-12' };
	const entry = await fetchSegmentEntryFromApi(SOURCE, stubFetch(200, usageEnvelope({
		today: { tokens: 1 }, month: { tokens: 2 }, last30Days: { tokens: 3 },
		lastUpdated: '2026-12-09T09:59:58.000Z',
		budget: { ...budget, injected: 'x'.repeat(100), nested: { a: 1 } },
	}, '2026-12-09T10:00:00Z')));
	assert.deepEqual(entry.budget, budget);
	// The timestamp is re-serialized, not copied.
	assert.equal(entry.updatedAt, '2026-12-09T10:00:00.000Z');

	const usage = (b: unknown) => usageEnvelope({
		today: { tokens: 1 }, month: { tokens: 2 }, last30Days: { tokens: 3 }, lastUpdated: 'x', budget: b,
	});
	// A budget that fails validation is dropped; the token totals are still used.
	for (const bad of [
		{ ...budget, state: 'unknown' },
		{ ...budget, unit: 'EUR' },
		{ ...budget, limit: '1000' },
		{ ...budget, spent: Number.NaN },
		{ ...budget, monthKey: '2026-12\nx' },
		{ ...budget, period: undefined },
		'not an object',
		[1, 2],
	]) {
		const fallback = await tryFetchSegmentEntryFromApi(SOURCE, stubFetch(200, usage(bad)));
		assert.ok(fallback, JSON.stringify(bad));
		assert.equal(fallback.budget, null, JSON.stringify(bad));
		assert.equal(fallback.formatted, '1 today · 2 month · 3 30d', JSON.stringify(bad));
	}
});

test('a 200 response without a budget formats without the suffix', async () => {
	const entry = await fetchSegmentEntryFromApi(SOURCE, stubFetch(200, usageEnvelope({
		today: { tokens: 0 },
		month: { tokens: 500 },
		last30Days: { tokens: 2_500 },
		lastUpdated: '2026-12-09T09:59:58.000Z',
	})));
	assert.equal(entry.formatted, '0 today · 500 month · 2.5K 30d');
	assert.equal(entry.budget, null);
});

test('the documented empty-machine payload ({} data) maps to zeros, not an error', async () => {
	const entry = await fetchSegmentEntryFromApi(SOURCE, stubFetch(200, usageEnvelope({})));
	assert.equal(entry.todayTokens, 0);
	assert.equal(entry.thisMonthTokens, 0);
	assert.equal(entry.last30DaysTokens, 0);
	assert.equal(entry.formatted, '0 today · 0 month · 0 30d');
	assert.equal(entry.budget, null);
});

test('HTTP errors, malformed bodies and missing fields all reject (so the caller falls back)', async () => {
	const source = SOURCE;
	// Non-OK statuses.
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(401, { error: 'unauthorized' })), null);
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(500, { error: 'failed to build payload' })), null);
	// Body that is not JSON.
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, '<html>not json</html>')), null);
	// JSON without a data object.
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, { generatedAt: 'x' })), null);
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, usageEnvelope('a string'))), null);
	// Data present but the shape is wrong: no lastUpdated, or missing/invalid token counts.
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, usageEnvelope({ today: { tokens: 1 } }))), null);
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, usageEnvelope({
		lastUpdated: 'x', today: { tokens: 1 }, month: { tokens: 2 }, last30Days: {},
	}))), null);
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, usageEnvelope({
		lastUpdated: 'x', today: { tokens: -1 }, month: { tokens: 2 }, last30Days: { tokens: 3 },
	}))), null);
	assert.equal(await tryFetchSegmentEntryFromApi(source, stubFetch(200, usageEnvelope({
		lastUpdated: 'x', today: { tokens: 'lots' }, month: { tokens: 2 }, last30Days: { tokens: 3 },
	}))), null);
	// A network-level failure (fetch itself rejects).
	const failing = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
	assert.equal(await tryFetchSegmentEntryFromApi(source, failing), null);
	// tryFetch never rejects even when the fetch throws synchronously-ish.
	await assert.doesNotReject(tryFetchSegmentEntryFromApi(source, failing));
});

test('fetchSegmentEntryFromApi rejects on HTTP errors (tryFetch is the non-throwing wrapper)', async () => {
	await assert.rejects(fetchSegmentEntryFromApi(SOURCE, stubFetch(401, { error: 'unauthorized' })), /HTTP 401/);
});

test('a hanging server times out and falls back (null) instead of blocking the prompt', async () => {
	const hang = http.createServer(() => { /* never respond */ });
	await new Promise<void>(resolve => hang.listen(0, '127.0.0.1', resolve));
	try {
		const address = hang.address();
		const port = typeof address === 'object' && address !== null ? address.port : 0;
		const started = Date.now();
		const entry = await tryFetchSegmentEntryFromApi({ url: `http://127.0.0.1:${port}`, token: 't', timeoutMs: 150 });
		assert.equal(entry, null);
		assert.ok(Date.now() - started < 5_000, 'the fetch must give up quickly, not hang');
	} finally {
		hang.closeAllConnections();
		await new Promise<void>(resolve => hang.close(() => resolve()));
	}
});

// ── Integration: a real in-process `serve` server ───────────────────────────

const TOKEN = 'segment-api-test-token';
let handle: ServeServerHandle;

before(async () => {
	// Plant one fixture session so the server has a real snapshot to serve.
	const fixtures = path.resolve(__dirname, '..', '..', 'src', 'test', 'fixtures');
	const target = path.join(fakeHome, '.claude', 'projects', '-work-demo', '99999999-9999-4999-8999-999999999999.jsonl');
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.copyFileSync(path.join(fixtures, 'claude-code-session.jsonl'), target);

	handle = await startServeServer({ host: '127.0.0.1', port: 0, token: TOKEN, minRefreshIntervalMs: 0 });
	await handle.whenReady();
	await handle.refresh();
});

after(async () => {
	await handle.close();
});

test('against a real serve instance the segment entry matches the slim /usage fields response', async () => {
	const source: SegmentApiSource = { url: handle.url, token: TOKEN, timeoutMs: 5_000 };
	const entry = await tryFetchSegmentEntryFromApi(source);
	assert.ok(entry, 'expected an entry from the running serve instance');

	// Compare against the raw endpoint to prove the mapping carried the fields through.
	const res = await fetch(`${handle.url}/usage?fields=${encodeURIComponent(SEGMENT_API_FIELDS)}`, {
		headers: { Authorization: `Bearer ${TOKEN}` },
	});
	assert.equal(res.status, 200);
	const body = await res.json() as { data: { today?: { tokens?: number }; month?: { tokens?: number }; last30Days?: { tokens?: number } } };
	assert.equal(entry!.todayTokens, body.data.today?.tokens ?? 0);
	assert.equal(entry!.thisMonthTokens, body.data.month?.tokens ?? 0);
	assert.equal(entry!.last30DaysTokens, body.data.last30Days?.tokens ?? 0);

	assert.match(entry!.formatted, /^\d+(?:\.\d+)?[KMB]? today · \d+(?:\.\d+)?[KMB]? month · \d+(?:\.\d+)?[KMB]? 30d/);
	assert.ok(!Number.isNaN(Date.parse(entry!.updatedAt)));
});

test('a wrong token against a real serve instance falls back (null), never throws', async () => {
	const entry = await tryFetchSegmentEntryFromApi({ url: handle.url, token: 'wrong-token', timeoutMs: 5_000 });
	assert.equal(entry, null);
});

test('a stopped server (connection refused) falls back (null), never throws', async () => {
	const dead = http.createServer(() => { /* nothing */ });
	await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve));
	const address = dead.address();
	const port = typeof address === 'object' && address !== null ? address.port : 0;
	dead.closeAllConnections();
	await new Promise<void>(resolve => dead.close(() => resolve()));

	const entry = await tryFetchSegmentEntryFromApi({ url: `http://127.0.0.1:${port}`, token: TOKEN, timeoutMs: 1_000 });
	assert.equal(entry, null);
});
