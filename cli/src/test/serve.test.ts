/**
 * Tests for the `serve` command's local HTTP API (cli/src/commands/serve.ts). The server runs
 * in-process on an ephemeral port and every endpoint is hit with global fetch.
 *
 * HOME/USERPROFILE (and friends) point at a scratch dir before anything resolves the home
 * directory, so discovery only ever sees what the tests place there — never the machine's
 * real session stores. node --test runs each test file in its own process, so the env changes
 * below are contained. The scratch dir is not under os.tmpdir(): the shared safe file reader
 * refuses to read session files there.
 */
import test, { after, before } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
	startServeServer,
	isLoopbackHost,
	generateToken,
	applyFields,
	ServeHostRefusedError,
	DEFAULT_SERVE_HOST,
	DEFAULT_WATCH_INTERVAL_MS,
	MAX_RECENT_SESSIONS_LIMIT,
	type ServeServerHandle,
} from '../commands/serve';

// cli/out/ is git-ignored build output; compiled test bundles live in cli/out/test/.
const fakeHome = fs.mkdtempSync(path.join(__dirname, '..', 'serve-home-'));

const REDIRECTED = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
const CLEARED = ['CODEX_HOME', 'HERMES_HOME', 'VIBE_HOME', 'CLAUDE_CONFIG_DIR', 'WSL_DISTRO_NAME', 'WSL_INTEROP'];
const savedEnv: Record<string, string | undefined> = {};
for (const name of [...REDIRECTED, ...CLEARED, 'AI_ENGINEERING_FLUENCY_WSL']) {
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

after(() => {
	for (const name of Object.keys(savedEnv)) {
		if (savedEnv[name] === undefined) { delete process.env[name]; } else { process.env[name] = savedEnv[name]; }
	}
	fs.rmSync(fakeHome, { recursive: true, force: true });
});

const TOKEN = 'test-token-0123456789abcdef';

let handle: ServeServerHandle;
let base: string;

before(async () => {
	handle = await startServeServer({ host: '127.0.0.1', port: 0, token: TOKEN, minRefreshIntervalMs: 0 });
	base = `http://127.0.0.1:${handle.port}`;
	await handle.whenReady();
});

after(async () => {
	await handle.close();
});

async function api(pathname: string, init: RequestInit = {}, token: string | null = TOKEN): Promise<Response> {
	const headers: Record<string, string> = { ...(init.headers as Record<string, string> ?? {}) };
	if (token !== null) { headers.Authorization = `Bearer ${token}`; }
	return fetch(`${base}${pathname}`, { ...init, headers });
}

async function apiJson(pathname: string, init: RequestInit = {}, token: string | null = TOKEN): Promise<{ res: Response; body: any }> {
	const res = await api(pathname, init, token);
	const body = await res.json();
	return { res, body };
}

/** Reads Server-Sent Events frames from a fetch response body, one block at a time. */
class SseReader {
	private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
	private buffer = '';

	constructor(res: Response) {
		this.reader = res.body!.getReader();
	}

	/** Next event frame (`event` + parsed `data`); skips comments/keepalives and retry hints. */
	async next(timeoutMs = 8_000): Promise<{ event: string; data: any }> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const frame = this.takeFrame();
			if (frame) { return frame; }
			const remaining = deadline - Date.now();
			if (remaining <= 0) { throw new Error('SSE event timed out'); }
			const chunk = await Promise.race([
				this.reader.read(),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE read timed out')), remaining)),
			]);
			if (chunk.done) { throw new Error('SSE stream ended'); }
			this.buffer += new TextDecoder().decode(chunk.value);
		}
	}

	private takeFrame(): { event: string; data: any } | null {
		for (;;) {
			const idx = this.buffer.indexOf('\n\n');
			if (idx < 0) { return null; }
			const raw = this.buffer.slice(0, idx);
			this.buffer = this.buffer.slice(idx + 2);
			if (raw.startsWith(':')) { continue; } // keepalive comment
			let event = 'message';
			const dataLines: string[] = [];
			for (const line of raw.split('\n')) {
				if (line.startsWith('event: ')) { event = line.slice('event: '.length); }
				else if (line.startsWith('data: ')) { dataLines.push(line.slice('data: '.length)); }
			}
			if (dataLines.length === 0) { continue; } // e.g. the initial "retry: 3000" block
			return { event, data: JSON.parse(dataLines.join('\n')) };
		}
	}

	async close(): Promise<void> {
		try { await this.reader.cancel(); } catch { /* already closed */ }
	}
}

// ── Host / token helpers ────────────────────────────────────────────────────

test('isLoopbackHost classifies loopback and remote addresses', () => {
	for (const h of ['127.0.0.1', '127.0.0.5', '127.255.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
		assert.ok(isLoopbackHost(h), `${h} should be loopback`);
	}
	for (const h of ['0.0.0.0', '::', '192.168.1.10', '10.0.0.2', 'example.com', '']) {
		assert.ok(!isLoopbackHost(h), `${h} should not be loopback`);
	}
});

test('generateToken returns distinct url-safe tokens of a safe length', () => {
	const a = generateToken();
	const b = generateToken();
	assert.match(a, /^[A-Za-z0-9_-]+$/);
	assert.ok(a.length >= 32, `token too short to be safe: ${a.length}`);
	assert.notEqual(a, b);
});

test('the server binds loopback on an ephemeral port by default', () => {
	assert.equal(handle.host, DEFAULT_SERVE_HOST);
	assert.equal(handle.host, '127.0.0.1');
	const address = handle.server.address();
	assert.equal(typeof address, 'object');
	assert.equal((address as { address: string }).address, '127.0.0.1');
	assert.ok(handle.port > 0, 'ephemeral port should be assigned');
	assert.equal(handle.port, (address as { port: number }).port);
});

test('a non-loopback host is refused without allowRemote', async () => {
	await assert.rejects(startServeServer({ host: '0.0.0.0', port: 0 }), ServeHostRefusedError);
	await assert.rejects(startServeServer({ host: '192.168.1.10', port: 0 }), ServeHostRefusedError);
	await assert.rejects(startServeServer({ host: '::', port: 0 }), ServeHostRefusedError);
});

test('loopback hostnames bind without allowRemote', async () => {
	const local = await startServeServer({ host: 'localhost', port: 0, token: 'x' });
	assert.equal(local.host, 'localhost');
	await local.close();
});

// ── Auth ────────────────────────────────────────────────────────────────────

test('missing or wrong bearer token gets 401 on every route, with a WWW-Authenticate header', async () => {
	for (const pathname of ['/health', '/stats', '/usage', '/refresh', '/events']) {
		const init = pathname === '/refresh' ? { method: 'POST' } : {};
		const noToken = await api(pathname, init, null);
		assert.equal(noToken.status, 401, `${pathname} without token`);
		assert.equal(noToken.headers.get('www-authenticate'), 'Bearer realm="ai-engineering-fluency"');
		assert.deepEqual(await noToken.json(), { error: 'unauthorized' });

		const wrong = await api(pathname, init, 'wrong-token');
		assert.equal(wrong.status, 401, `${pathname} with wrong token`);

		const malformed = await api(pathname, init, 'Token abc');
		assert.equal(malformed.status, 401, `${pathname} with a non-Bearer scheme`);

		const nearMiss = await api(pathname, init, TOKEN + 'x');
		assert.equal(nearMiss.status, 401, `${pathname} with a near-miss token`);
	}
});

test('no response ever carries CORS headers', async () => {
	const sseRes = await api('/events');                      // 200 SSE (headers only)
	void sseRes.body?.cancel().catch(() => {});                // don't hold the stream open
	const responses = [
		await api('/health', {}, null),                       // 401
		await api('/health'),                                  // 200
		await api('/nope'),                                    // 404
		await api('/stats', { method: 'POST' }),               // 405
		await api('/stats', { method: 'OPTIONS' }),            // 405
		await api('/refresh', { method: 'POST' }),             // 200
		sseRes,
	];
	for (const res of responses) {
		assert.equal(res.headers.get('access-control-allow-origin'), null, `CORS header on ${res.status} response`);
		assert.equal(res.headers.get('access-control-allow-headers'), null);
		assert.equal(res.headers.get('access-control-allow-methods'), null);
	}
});

// ── Endpoints ───────────────────────────────────────────────────────────────

test('GET /health reports status, version and lastParse', async () => {
	const { res, body } = await apiJson('/health');
	assert.equal(res.status, 200);
	assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	assert.equal(body.status, 'ok');
	assert.equal(typeof body.version, 'string');
	assert.ok(body.version.length > 0);
	assert.ok(body.lastParse, 'lastParse should be set after the initial parse');
	assert.ok(!Number.isNaN(Date.parse(body.lastParse)));
	assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
	assert.deepEqual(body.watch, { enabled: true, intervalMs: DEFAULT_WATCH_INTERVAL_MS }, 'the shared server watches with the default interval');
	assert.ok(Array.isArray(body.endpoints));
});

test('every GET endpoint answers 200 with the generatedAt/lastParse/cache envelope', async () => {
	for (const pathname of ['/stats', '/usage', '/fluency', '/environmental', '/work-items', '/chart', '/usage-analysis', '/sessions/recent']) {
		const { res, body } = await apiJson(pathname);
		assert.equal(res.status, 200, `${pathname} status`);
		assert.ok(!Number.isNaN(Date.parse(body.generatedAt)), `${pathname} generatedAt`);
		assert.ok(body.lastParse, `${pathname} lastParse`);
		assert.equal(typeof body.cache.enabled, 'boolean', `${pathname} cache.enabled`);
		assert.equal(typeof body.cache.entries, 'number', `${pathname} cache.entries`);
		assert.ok(body.data !== undefined, `${pathname} data present`);
	}
});

test('empty data yields empty payloads, not errors (fresh machine, no session files)', async () => {
	const stats = await apiJson('/stats');
	assert.deepEqual(stats.body.data, {}, 'stats --json prints {} when no files are found');

	const usage = await apiJson('/usage');
	assert.deepEqual(usage.body.data, {}, 'usage --json prints {} when no files are found');

	const fluency = await apiJson('/fluency');
	assert.deepEqual(fluency.body.data, {}, 'fluency --json prints {} when no files are found');

	const chart = await apiJson('/chart');
	assert.equal(typeof chart.body.data.totalTokens, 'number');
	assert.equal(chart.body.data.totalTokens, 0);
	assert.ok(chart.body.data.periods, 'chart keeps its full shape with zero days');

	const env = await apiJson('/environmental');
	for (const period of ['today', 'month', 'lastMonth', 'last30Days']) {
		assert.equal(env.body.data.periods[period].tokens, 0, `${period} tokens`);
		assert.equal(env.body.data.periods[period].co2, 0, `${period} co2`);
	}
	assert.equal(env.body.data.comparisons.last30Days.drivingKm, 0);

	const work = await apiJson('/work-items');
	assert.deepEqual(work.body.data.items, []);
	assert.equal(work.body.data.ungroupedCount, 0);

	const usageAnalysis = await apiJson('/usage-analysis');
	assert.ok(usageAnalysis.body.data.lastUpdated, 'usage-analysis keeps its shape when empty');

	const recent = await apiJson('/sessions/recent');
	assert.deepEqual(recent.body.data, { sessions: [], total: 0, limit: 10 });
});

test('GET /sessions/recent honours ?limit= and rejects invalid limits', async () => {
	const three = await apiJson('/sessions/recent?limit=3');
	assert.equal(three.body.data.limit, 3);

	const clamped = await apiJson(`/sessions/recent?limit=${MAX_RECENT_SESSIONS_LIMIT + 500}`);
	assert.equal(clamped.body.data.limit, MAX_RECENT_SESSIONS_LIMIT, 'limit is clamped to the max');

	for (const bad of ['0', '-1', 'abc', '1.5']) {
		const res = await apiJson(`/sessions/recent?limit=${encodeURIComponent(bad)}`);
		assert.equal(res.res.status, 400, `limit=${bad}`);
		assert.equal(res.body.error, 'invalid limit');
	}
});

test('unknown routes get 404 JSON, wrong methods get 405 with Allow', async () => {
	const missing = await apiJson('/nope');
	assert.equal(missing.res.status, 404);
	assert.equal(missing.body.error, 'not found');
	assert.equal(missing.body.path, '/nope');

	const post = await api('/stats', { method: 'POST' });
	assert.equal(post.status, 405);
	assert.equal(post.headers.get('allow'), 'GET');

	const getRefresh = await api('/refresh');
	assert.equal(getRefresh.status, 405);
	assert.equal(getRefresh.headers.get('allow'), 'POST');

	const options = await api('/usage', { method: 'OPTIONS' });
	assert.equal(options.status, 405);

	const del = await api('/usage', { method: 'DELETE' });
	assert.equal(del.status, 405);
});

test('POST /refresh re-parses and reports ok; it is rate-limited when asked again too soon', async () => {
	// The shared server runs with minRefreshIntervalMs: 0, so refreshes always succeed.
	const first = await apiJson('/refresh', { method: 'POST' });
	assert.equal(first.res.status, 200);
	assert.equal(first.body.status, 'ok');
	assert.ok(!Number.isNaN(Date.parse(first.body.lastParse)));
	const second = await apiJson('/refresh', { method: 'POST' });
	assert.equal(second.res.status, 200);

	// A server with a real rate limit: the first refresh goes through, an immediate second is 429.
	const limited = await startServeServer({ host: '127.0.0.1', port: 0, token: TOKEN, minRefreshIntervalMs: 60_000 });
	try {
		await limited.whenReady();
		const lbase = `http://127.0.0.1:${limited.port}`;
		const okRes = await fetch(`${lbase}/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
		assert.equal(okRes.status, 200);
		const limitedRes = await fetch(`${lbase}/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
		assert.equal(limitedRes.status, 429);
		const body = await limitedRes.json() as { status: string; retryAfterMs: number };
		assert.equal(body.status, 'rate-limited');
		assert.ok(body.retryAfterMs > 0 && body.retryAfterMs <= 60_000);
	} finally {
		await limited.close();
	}
});

// ── End-to-end with a real session file ─────────────────────────────────────

test('with a session file in the fake home, /stats and /usage report it after a refresh', async () => {
	const fixtures = path.resolve(__dirname, '..', '..', 'src', 'test', 'fixtures');
	const target = path.join(fakeHome, '.claude', 'projects', '-work-demo', '99999999-9999-4999-8999-999999999999.jsonl');
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.copyFileSync(path.join(fixtures, 'claude-code-session.jsonl'), target);

	const refresh = await apiJson('/refresh', { method: 'POST' });
	assert.equal(refresh.res.status, 200);
	assert.equal(refresh.body.status, 'ok');

	const stats = await apiJson('/stats');
	assert.ok(stats.body.data.totalFiles >= 1, `totalFiles: ${JSON.stringify(stats.body.data)}`);
	assert.ok(stats.body.data.processedFiles >= 1);
	assert.ok(stats.body.data.totalTokens > 0);
	assert.ok(stats.body.data.byEditor['Claude Code'], 'byEditor should list Claude Code');

	const usage = await apiJson('/usage');
	assert.ok(usage.body.data.lastUpdated, 'usage payload has periods when files exist');
	assert.ok(usage.body.data.last30Days, 'last30Days period present');

	const recent = await apiJson('/sessions/recent?limit=5');
	assert.equal(recent.res.status, 200);
	assert.ok(Array.isArray(recent.body.data.sessions));

	const work = await apiJson('/work-items');
	assert.equal(work.res.status, 200);
	assert.ok(Array.isArray(work.body.data.items));

	const fluency = await apiJson('/fluency');
	assert.equal(fluency.res.status, 200);
	assert.equal(typeof fluency.body.data.overallStage, 'number');
});

// ── ?fields= payload filter ─────────────────────────────────────────────────

test('applyFields selects dot-separated paths, merging several into one object', () => {
	const payload = { today: { tokens: 5, cost: 0.1, sessions: 2 }, last30Days: { tokens: 99 }, other: true };
	assert.deepEqual(applyFields(payload, 'today.tokens,today.cost'), { today: { tokens: 5, cost: 0.1 } });
	assert.deepEqual(applyFields(payload, 'today.tokens, last30Days.tokens'), { today: { tokens: 5 }, last30Days: { tokens: 99 } });
});

test('applyFields ignores unknown paths and passes non-object payloads through', () => {
	assert.deepEqual(applyFields({ a: 1 }, 'nope,also.nope'), {});
	assert.deepEqual(applyFields({}, 'a'), {});
	assert.deepEqual(applyFields([1, 2, 3], '0'), [1, 2, 3], 'array payloads are not filtered');
	assert.equal(applyFields(null, 'a'), null);
});

test('applyFields indexes arrays with numeric segments', () => {
	const payload = { sessions: [{ totalTokens: 10, editor: 'a' }, { totalTokens: 20, editor: 'b' }] };
	assert.deepEqual(applyFields(payload, 'sessions.1.totalTokens'), { sessions: [undefined, { totalTokens: 20 }] });
});

test('data endpoints honour ?fields= and reject an empty fields list', async () => {
	// Shape assertions, not values: by the time this runs the fixture test has placed a session.
	const chart = await apiJson('/chart?fields=totalTokens,dailyCount');
	assert.equal(chart.res.status, 200);
	assert.deepEqual(Object.keys(chart.body.data).sort(), ['dailyCount', 'totalTokens']);
	assert.equal(typeof chart.body.data.totalTokens, 'number');
	assert.ok(chart.body.generatedAt, 'envelope fields are kept');

	const env = await apiJson('/environmental?fields=periods.today.co2,periods.last30Days.tokens');
	assert.deepEqual(Object.keys(env.body.data), ['periods']);
	assert.deepEqual(Object.keys(env.body.data.periods).sort(), ['last30Days', 'today']);
	assert.deepEqual(Object.keys(env.body.data.periods.today), ['co2']);
	assert.deepEqual(Object.keys(env.body.data.periods.last30Days), ['tokens']);

	const recent = await apiJson('/sessions/recent?limit=3&fields=total,limit');
	assert.equal(recent.body.data.limit, 3);
	assert.equal(recent.body.data.total, 0);
	assert.ok(!('sessions' in recent.body.data), 'unselected keys are dropped');

	const unknown = await apiJson('/chart?fields=does.not.exist');
	assert.equal(unknown.res.status, 200);
	assert.deepEqual(unknown.body.data, {}, 'unknown paths are ignored, not errors');

	const empty = await apiJson('/chart?fields=');
	assert.equal(empty.res.status, 400);
	assert.equal(empty.body.error, 'invalid fields');
});

test('?fields= rejects prototype-polluting or malformed path segments with 400', async () => {
	for (const bad of ['__proto__.polluted', 'constructor.prototype.polluted', 'a..b', 'a b', 'x'.repeat(65)]) {
		const res = await apiJson(`/chart?fields=${encodeURIComponent(bad)}`);
		assert.equal(res.res.status, 400, `rejects ${bad}`);
		assert.equal(res.body.error, 'invalid fields');
	}
	assert.equal(({} as Record<string, unknown>).polluted, undefined, 'Object.prototype not polluted');
	assert.equal((Object.prototype as Record<string, unknown>).polluted, undefined, 'prototype chain clean');
});

test('with the fixture in place, ?fields= slims /stats to the requested keys', async () => {
	const res = await apiJson('/stats?fields=totalFiles,totalTokens');
	assert.equal(res.res.status, 200);
	assert.deepEqual(Object.keys(res.body.data).sort(), ['totalFiles', 'totalTokens']);
	assert.ok(res.body.data.totalFiles >= 1);
});

// ── SSE: GET /events ────────────────────────────────────────────────────────

test('GET /events is an SSE stream: hello on connect, parse after each refresh', async () => {
	const res = await api('/events');
	assert.equal(res.status, 200);
	assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
	assert.equal(res.headers.get('access-control-allow-origin'), null);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const reader = new SseReader(res);
	try {
		const hello = await reader.next();
		assert.equal(hello.event, 'hello');
		assert.equal(hello.data.status, 'ok');
		assert.equal(typeof hello.data.version, 'string');
		assert.ok(hello.data.lastParse, 'hello carries the last parse time');

		const refresh = await apiJson('/refresh', { method: 'POST' });
		assert.equal(refresh.body.status, 'ok');

		const parse = await reader.next();
		assert.equal(parse.event, 'parse');
		assert.ok(!Number.isNaN(Date.parse(parse.data.lastParse)));
		assert.equal(typeof parse.data.files, 'number');
	} finally {
		await reader.close();
	}
});

test('GET /events broadcasts parse events to every connected client', async () => {
	const resA = await api('/events');
	const resB = await api('/events');
	const a = new SseReader(resA);
	const b = new SseReader(resB);
	try {
		assert.equal((await a.next()).event, 'hello');
		assert.equal((await b.next()).event, 'hello');

		await apiJson('/refresh', { method: 'POST' });

		const [eventA, eventB] = await Promise.all([a.next(), b.next()]);
		assert.equal(eventA.event, 'parse');
		assert.equal(eventB.event, 'parse');
		assert.equal(eventA.data.lastParse, eventB.data.lastParse);
	} finally {
		await a.close();
		await b.close();
	}
});

test('POST /events is rejected like any other non-GET', async () => {
	const res = await api('/events', { method: 'POST' });
	assert.equal(res.status, 405);
	assert.equal(res.headers.get('allow'), 'GET');
});

// ── Session watcher: `session` SSE events between full re-parses ────────────

/** The fixture placed by the earlier end-to-end test, still in the fake home. */
const FIXTURE_SESSION = path.join(fakeHome, '.claude', 'projects', '-work-demo', '99999999-9999-4999-8999-999999999999.jsonl');

test('GET /events pushes a session event when a known session file changes on disk', async () => {
	// Dedicated server with a fast watcher (the fixture is already discovered in the fake home).
	const watcher = await startServeServer({ host: '127.0.0.1', port: 0, token: TOKEN, minRefreshIntervalMs: 0, watchIntervalMs: 50 });
	try {
		await watcher.whenReady();
		const wbase = `http://127.0.0.1:${watcher.port}`;
		const res = await fetch(`${wbase}/events`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const reader = new SseReader(res);
		try {
			const hello = await reader.next();
			assert.equal(hello.event, 'hello');
			assert.deepEqual(hello.data.watch, { enabled: true, intervalMs: 50 });

			// A new turn lands in the session file: mtime+size change, no re-parse yet.
			fs.appendFileSync(FIXTURE_SESSION, '{"type":"user","message":{"role":"user","content":"watch me"}}\n');

			const ev = await reader.next(5_000);
			assert.equal(ev.event, 'session');
			assert.ok(ev.data.changed >= 1, `changed count: ${JSON.stringify(ev.data)}`);
			assert.ok(ev.data.files.includes(FIXTURE_SESSION), `changed file listed: ${JSON.stringify(ev.data.files)}`);
			assert.equal(ev.data.checked, 1, 'only the discovered files are checked');
			assert.ok(ev.data.lastParse, 'the event says which parse the data still reflects');

			// The change is reported once, not on every watcher tick.
			await assert.rejects(reader.next(500), /timed out/, 'the same change must not be re-reported every tick');
		} finally {
			await reader.close();
		}
	} finally {
		await watcher.close();
	}
});

test('watchIntervalMs: 0 disables the session watcher (no session events)', async () => {
	const still = await startServeServer({ host: '127.0.0.1', port: 0, token: TOKEN, minRefreshIntervalMs: 0, watchIntervalMs: 0 });
	try {
		await still.whenReady();
		const sbase = `http://127.0.0.1:${still.port}`;
		const health = await (await fetch(`${sbase}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as any;
		assert.deepEqual(health.watch, { enabled: false, intervalMs: 0 });

		const res = await fetch(`${sbase}/events`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const reader = new SseReader(res);
		try {
			assert.equal((await reader.next()).event, 'hello');
			fs.appendFileSync(FIXTURE_SESSION, '{"type":"user","ignored":true}\n');
			await assert.rejects(reader.next(500), /timed out/, 'no session event should arrive when watching is disabled');
		} finally {
			await reader.close();
		}
	} finally {
		await still.close();
	}
});
