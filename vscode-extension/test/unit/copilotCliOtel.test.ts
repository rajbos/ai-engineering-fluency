import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type initSqlJs from 'sql.js';

import { CopilotCliStoreAccess } from '../../../src/copilotCliStore';
import {
	extractCopilotCliSessionId,
	getCopilotCliOtelUsage,
	getCopilotCliStoreUsage,
	getCopilotCliExactUsage,
	pickHigherCopilotCliUsage,
	loadCopilotCliOtelIndex,
	clearCopilotCliOtelCache,
	expireCopilotCliOtelCacheForTests,
	readByteRange,
	loadOtelRecordsInProcess,
	setCopilotCliOtelSnapshotPath,
	setCopilotCliOtelLogger,
	isCopilotCliOtelIndexReady,
	onCopilotCliOtelIndexReady,
	whenCopilotCliOtelIndexReady,
} from '../../../src/copilotCliOtel';
import { computeCopilotCliUsageComparison } from '../../../src/copilotCliUsageComparisonBuilder';
import { getModelUsageFromSession } from '../../../src/sessionModelUsage';
import { estimateTokensFromJsonlSession } from '../../../src/tokenEstimation';
import { makeTmpFixtureDir } from './tmpFixtureDirs';

type StoreRow = {
	session_id: string;
	model: string;
	input_tokens: number;
	output_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	total_nano_aiu: number;
};

/**
 * Builds a fake sql.js factory backed by the supplied rows. We avoid the real sql.js WASM
 * in unit tests because loading it causes a Windows UV handle assertion on forced process
 * exit (see copilotCliAdapter.test.ts for the same workaround).
 */
function createFakeSqlJs(rows: StoreRow[]): typeof initSqlJs {
	return (() => Promise.resolve({
		Database: class FakeDatabase {
			constructor(_data?: Uint8Array | number[]) { /* rows come from closure, not serialized file */ }

			run(_sql: string, _params?: unknown[]): void { /* no-op — tests only read */ }

			exec(sql: string, params?: unknown[]): initSqlJs.QueryExecResult[] {
				if (sql.includes('assistant_usage_events')) {
					const matches = params && params.length > 0
						? rows.filter(r => r.session_id === params[0] as string)
						: rows;
					return [{
						columns: sql.includes('session_id,')
							? ['session_id', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_nano_aiu']
							: ['model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'total_nano_aiu'],
						values: matches.map(r => [
							...(sql.includes('session_id,') ? [r.session_id] : []),
							r.model,
							r.input_tokens,
							r.output_tokens,
							r.cache_read_tokens,
							r.cache_write_tokens,
							r.total_nano_aiu,
						]),
					}];
				}
				return [];
			}

			export(): Uint8Array { return new Uint8Array(); }
			close(): void { /* no-op */ }
		},
	})) as unknown as typeof initSqlJs;
}

const SESSION_ID = 'a19abe35-b44e-4713-bf70-27f015393772';
const SESSION_ID_2 = 'b28cf946-c55b-5824-cf81-38f126404883';
const OTEL_FILE = 'copilot-otel.jsonl';

/** Writes spans as a fresh newline-terminated .jsonl file (real exports terminate every record with \n). */
function writeOtelSpans(otelDir: string, spans: string[], filename = OTEL_FILE): void {
	fs.mkdirSync(otelDir, { recursive: true });
	fs.writeFileSync(path.join(otelDir, filename), spans.map((s) => s + '\n').join(''));
}

/** Appends more newline-terminated spans to an existing export file. */
function appendOtelSpans(otelDir: string, spans: string[], filename = OTEL_FILE): void {
	fs.appendFileSync(path.join(otelDir, filename), spans.map((s) => s + '\n').join(''));
}

function eventsJsonlPath(homeDir: string, sessionId: string): string {
	return path.join(homeDir, '.copilot', 'session-state', sessionId, 'events.jsonl');
}

function dbVirtualPath(homeDir: string, sessionId: string): string {
	return path.join(homeDir, '.copilot', 'session-store.db') + `#${sessionId}`;
}

/**
 * Creates a CopilotCliStoreAccess instance seeded with the supplied assistant_usage_events
 * rows. Uses a fake sql.js implementation so tests don't load the real WASM. Writes a dummy
 * session-store.db file so getDb()/statDb() succeeds without touching the real sql.js WASM.
 */
function createStoreAccess(homeDir: string, rows: StoreRow[]): CopilotCliStoreAccess {
	const dbPath = path.join(homeDir, '.copilot', 'session-store.db');
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	fs.writeFileSync(dbPath, Buffer.alloc(0));
	return new CopilotCliStoreAccess(createFakeSqlJs(rows));
}

function chatSpan(sessionId: string, overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: 'span',
		name: 'chat claude-sonnet-5',
		attributes: {
			'gen_ai.conversation.id': sessionId,
			'gen_ai.response.model': 'claude-sonnet-5',
			'gen_ai.usage.input_tokens': 100,
			'gen_ai.usage.output_tokens': 10,
			'gen_ai.usage.cache_creation.input_tokens': 90,
			'github.copilot.nano_aiu': 12345,
			...overrides,
		},
	});
}

/**
 * Runs fn with ~/.copilot redirected to a fresh temp dir, by overriding HOME/USERPROFILE
 * (os.homedir() consults these env vars on each call — same approach as
 * copilotCliAdapter.test.ts). Resets the module-level OTel cache before/after so tests
 * don't leak state into each other.
 */
async function withHomedir<T>(t: import('node:test').TestContext, fn: (homeDir: string) => Promise<T>): Promise<T | undefined> {
	const homeDir = makeTmpFixtureDir('ctt-otel-test-');
	const originalHome = process.env.HOME;
	const originalUserProfile = process.env.USERPROFILE;
	process.env.HOME = homeDir;
	process.env.USERPROFILE = homeDir;
	clearCopilotCliOtelCache();

	t.after(() => {
		if (originalHome === undefined) { delete process.env.HOME; } else { process.env.HOME = originalHome; }
		if (originalUserProfile === undefined) { delete process.env.USERPROFILE; } else { process.env.USERPROFILE = originalUserProfile; }
		fs.rmSync(homeDir, { recursive: true, force: true });
		clearCopilotCliOtelCache();
	});

	if (os.homedir() !== homeDir) {
		t.skip(`os.homedir() doesn't honour env override on this platform (got ${os.homedir()})`);
		return undefined;
	}
	return fn(homeDir);
}

// extractCopilotCliSessionId's events.jsonl branch uses path.dirname/path.basename, which are
// separator-sensitive — paths here must be built with path.join (not hardcoded Windows-style
// backslash literals) so these tests are meaningful on POSIX CI runners too.
test('readByteRange: refuses a range past the in-process limit instead of letting Node abort the host', async () => {
	// A multi-GB OTel export is real (the file is append-only and unbounded). Asking fs.read for
	// >2 GiB trips a native assertion that kills the whole process, so this must reject cleanly —
	// and it must do so before touching the file, so a tiny file is enough to prove it.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otel-range-'));
	const file = path.join(dir, 'copilot-otel.jsonl');
	fs.writeFileSync(file, '{"a":1}\n');
	try {
		await assert.rejects(readByteRange(file, 0, 3_000_000_000), RangeError);
		const small = await readByteRange(file, 0, 8);
		assert.equal(small.toString('utf8'), '{"a":1}\n', 'ordinary small reads are unaffected');
		assert.equal((await readByteRange(file, 5, 5)).length, 0, 'an empty range stays empty');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('loadOtelRecordsInProcess: bounds the whole plan, not just each range, so a split multi-GB export is not read on the host', async () => {
    // Two ranges that are each under the per-range cap but together over the budget: before the aggregate bound the
    // fallback would have read and parsed both.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otel-plan-'));
    const span = (id: string) => JSON.stringify({ type: 'span', name: 'chat gpt-4o', attributes: { 'gen_ai.conversation.id': id, 'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 7 } }) + '\n';
    fs.writeFileSync(path.join(dir, 'a.jsonl'), span('11111111-1111-4111-8111-111111111111'));
    fs.writeFileSync(path.join(dir, 'b.jsonl'), span('22222222-2222-4222-8222-222222222222'));
    const sizeA = fs.statSync(path.join(dir, 'a.jsonl')).size;
    const sizeB = fs.statSync(path.join(dir, 'b.jsonl')).size;
    const plan = [{ name: 'a.jsonl', start: 0, end: sizeA }, { name: 'b.jsonl', start: 0, end: sizeB }];
    try {
        const within = await loadOtelRecordsInProcess(dir, plan, sizeA + sizeB);
        assert.equal(within.records.length, 2, 'a plan within the budget is parsed');
        const over = await loadOtelRecordsInProcess(dir, plan, sizeA + sizeB - 1);
        assert.deepEqual(over.records, [], 'a plan over the budget is not read at all');
        assert.deepEqual(over.consumed, {}, 'and no offset advances, so it is picked up again later');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('extractCopilotCliSessionId: matches events.jsonl paths', () => {
	const file = eventsJsonlPath('C:\\Users\\x', SESSION_ID);
	assert.equal(extractCopilotCliSessionId(file), SESSION_ID);
});

test('extractCopilotCliSessionId: matches session-store.db virtual paths', () => {
	const file = dbVirtualPath('C:\\Users\\x', SESSION_ID);
	assert.equal(extractCopilotCliSessionId(file), SESSION_ID);
});

test('extractCopilotCliSessionId: returns null for non-Copilot-CLI paths', () => {
	assert.equal(extractCopilotCliSessionId(path.join('C:\\Users\\x', '.claude', 'projects', 'foo', 'session.jsonl')), null);
	assert.equal(extractCopilotCliSessionId(eventsJsonlPath('C:\\Users\\x', 'not-a-uuid')), null);
});

test('getCopilotCliOtelUsage: aggregates multiple chat spans for the same session', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [
			chatSpan(SESSION_ID),
			chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 }),
		]);

		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.ok(usage);
		assert.equal(usage!.actualTokens, 100 + 10 + 50 + 5);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].inputTokens, 150);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].outputTokens, 15);
		assert.equal(usage!.nanoAiu, 12345 * 2);
	});
});

test('getCopilotCliOtelUsage: matches session-store.db virtual paths against the same session id', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);

		const usage = await getCopilotCliOtelUsage(dbVirtualPath(homeDir, SESSION_ID));
		assert.ok(usage);
		assert.equal(usage!.actualTokens, 110);
	});
});

test('getCopilotCliOtelUsage: returns null when no OTel export directory exists', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(usage, null);
	});
});

test('getCopilotCliOtelUsage: returns null for a non-Copilot-CLI path without touching disk', async (t) => {
	await withHomedir(t, async () => {
		const usage = await getCopilotCliOtelUsage(path.join('C:\\Users\\x', '.claude', 'projects', 'foo', 'session.jsonl'));
		assert.equal(usage, null);
	});
});

test('loadCopilotCliOtelIndex: concurrent callers on a cold cache share one load, not N', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);

		// Fire 10 concurrent loads before any of them can populate the cache. The load runs off
		// the main thread now, so we can't count read calls here — instead assert the dedup
		// guarantee directly: every concurrent caller resolves to the *same* index instance. A
		// non-deduplicating implementation would build (and return) a distinct Map per caller.
		const results = await Promise.all(Array.from({ length: 10 }, () => loadCopilotCliOtelIndex()));
		assert.ok(results.every((r) => r === results[0]), 'concurrent cold-cache loads should share one index instance, not one per caller');
		assert.equal(results[0].get(SESSION_ID)?.actualTokens, 110, 'the shared index should hold the parsed span usage');
	});
});

test('loadCopilotCliOtelIndex: parses a large export via the worker path', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		// Exceed the in-process byte threshold (1 MB) so the load routes through the worker thread.
		// Each span is a few hundred bytes, so a few thousand of them is comfortably over 1 MB.
		const spanCount = 4000;
		writeOtelSpans(otelDir, Array.from({ length: spanCount }, () => chatSpan(SESSION_ID)));
		assert.ok(fs.statSync(path.join(otelDir, OTEL_FILE)).size > 1_000_000, 'test fixture should exceed the worker threshold');

		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.ok(usage);
		assert.equal(usage!.actualTokens, spanCount * 110, 'every span across the large file should be aggregated exactly once');
		assert.equal(usage!.modelUsage['claude-sonnet-5'].inputTokens, spanCount * 100);
	});
});

test('loadCopilotCliOtelIndex: an incremental refresh reads only appended spans, without re-counting old ones', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);

		const first = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(first!.actualTokens, 110);

		// Append a second span, then expire the TTL (keeping offsets) to force a refresh. If the
		// refresh re-read the whole file instead of just the tail, the first span would be counted
		// twice (110 + 110 + 55 = 275) rather than once (110 + 55 = 165).
		appendOtelSpans(otelDir, [chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 })]);
		expireCopilotCliOtelCacheForTests();

		const second = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(second!.actualTokens, 110 + 55, 'the appended span should be added once, and the original not re-counted');
		assert.equal(second!.modelUsage['claude-sonnet-5'].inputTokens, 150);
	});
});

test('loadCopilotCliOtelIndex: a shrunken (rotated/truncated) export triggers a full rebuild', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		// Start with two spans for SESSION_ID so the file (and tracked offset) is comparatively large.
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID), chatSpan(SESSION_ID)]);
		const before = await loadCopilotCliOtelIndex();
		assert.equal(before.get(SESSION_ID)?.actualTokens, 220);

		// Overwrite with a single, smaller span for a different session: size now < tracked offset,
		// which must be detected as rotation and rebuilt from scratch (dropping the stale session).
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID_2)]);
		expireCopilotCliOtelCacheForTests();

		const after = await loadCopilotCliOtelIndex();
		assert.equal(after.get(SESSION_ID), undefined, 'the pre-rotation session should be gone after a rebuild');
		assert.equal(after.get(SESSION_ID_2)?.actualTokens, 110, 'the post-rotation session should be parsed fresh');
	});
});

test('getCopilotCliStoreUsage: reads exact usage from assistant_usage_events', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const storeAccess = createStoreAccess(homeDir, [
			{ session_id: SESSION_ID, model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 10, cache_read_tokens: 80, cache_write_tokens: 15, total_nano_aiu: 12345 },
			{ session_id: SESSION_ID, model: 'claude-sonnet-5', input_tokens: 50, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 5, total_nano_aiu: 6000 },
			{ session_id: SESSION_ID_2, model: 'gpt-5', input_tokens: 20, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 2000 },
		]);

		const usage = await getCopilotCliStoreUsage(eventsJsonlPath(homeDir, SESSION_ID), storeAccess);
		assert.ok(usage);
		assert.equal(usage!.actualTokens, 165);
		assert.equal(usage!.cacheReadTokens, 120);
		assert.equal(usage!.nanoAiu, 18345);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].inputTokens, 150);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].outputTokens, 15);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].cachedReadTokens, 120);
		assert.equal(usage!.modelUsage['claude-sonnet-5'].cacheCreationTokens, 20);

		const secondUsage = await getCopilotCliStoreUsage(eventsJsonlPath(homeDir, SESSION_ID_2), storeAccess);
		assert.equal(secondUsage!.actualTokens, 22);
		assert.equal(secondUsage!.modelUsage['gpt-5'].inputTokens, 20);
	});
});

test('getCopilotCliStoreUsage: returns null when assistant_usage_events has no rows for the session', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const storeAccess = createStoreAccess(homeDir, [
			{ session_id: SESSION_ID_2, model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 12345 },
		]);

		const usage = await getCopilotCliStoreUsage(eventsJsonlPath(homeDir, SESSION_ID), storeAccess);
		assert.equal(usage, null);
	});
});

test('getCopilotCliExactUsage: uses whichever of session-store.db and the OTel export counted more', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [
			chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 999, 'github.copilot.nano_aiu': 999999 }),
			chatSpan(SESSION_ID_2, { 'gen_ai.usage.input_tokens': 20 }),
		]);
		const storeAccess = createStoreAccess(homeDir, [
			// A billing table holding a fraction of the session's calls must not shrink it.
			{ session_id: SESSION_ID, model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 12345 },
			{ session_id: SESSION_ID_2, model: 'claude-sonnet-5', input_tokens: 500, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 777 },
		]);

		const fromOtel = await getCopilotCliExactUsage(eventsJsonlPath(homeDir, SESSION_ID), storeAccess);
		assert.equal(fromOtel!.actualTokens, 1009, 'the export counted more, so it is used');
		assert.equal(fromOtel!.nanoAiu, 999999, 'billing follows the same source as the tokens');

		const fromStore = await getCopilotCliExactUsage(eventsJsonlPath(homeDir, SESSION_ID_2), storeAccess);
		assert.equal(fromStore!.actualTokens, 510, 'the billing table counted more, so it is used');
		assert.equal(fromStore!.nanoAiu, 777);
	});
});

test('pickHigherCopilotCliUsage: the billing table on a tie, the other one when either is missing', () => {
	const usage = (actualTokens: number) => ({ modelUsage: {}, actualTokens, cacheReadTokens: 0, nanoAiu: 0 });
	assert.equal(pickHigherCopilotCliUsage(usage(10), usage(10))?.source, 'store');
	assert.equal(pickHigherCopilotCliUsage(usage(10), usage(11))?.source, 'otel');
	assert.equal(pickHigherCopilotCliUsage(usage(11), usage(10))?.source, 'store');
	assert.equal(pickHigherCopilotCliUsage(usage(0), null)?.source, 'store');
	assert.equal(pickHigherCopilotCliUsage(null, usage(0))?.source, 'otel');
	assert.equal(pickHigherCopilotCliUsage(null, null), null);
});

test('getCopilotCliExactUsage: falls back to OTel file export when session-store.db has no billing rows', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		const storeAccess = createStoreAccess(homeDir, []);

		const usage = await getCopilotCliExactUsage(eventsJsonlPath(homeDir, SESSION_ID), storeAccess);
		assert.ok(usage);
		assert.equal(usage!.actualTokens, 110);
	});
});

test('getCopilotCliExactUsage: uses session-store.db when there is no OTel export', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const storeAccess = createStoreAccess(homeDir, [
			{ session_id: SESSION_ID, model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 12345 },
		]);
		const usage = await getCopilotCliExactUsage(eventsJsonlPath(homeDir, SESSION_ID), storeAccess);
		assert.equal(usage!.actualTokens, 110);
		assert.equal(await getCopilotCliExactUsage(eventsJsonlPath(homeDir, SESSION_ID_2), storeAccess), null);
	});
});

test('getCopilotCliOtelUsage: reads the cache counts under the attribute names newer CLIs write', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		writeOtelSpans(otelDir, [
			chatSpan(SESSION_ID, { 'gen_ai.usage.cache_creation.input_tokens': undefined, 'gen_ai.usage.cache_write.input_tokens': 30, 'gen_ai.usage.cache_read.input_tokens': 60 }),
			chatSpan(SESSION_ID, { 'gen_ai.usage.cache_creation.input_tokens': 5, 'gen_ai.usage.cache_write.input_tokens': 999, 'gen_ai.usage.cache_read_input_tokens': 40 }),
		]);
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(usage!.modelUsage['claude-sonnet-5'].cacheCreationTokens, 35, 'cache_write is read when cache_creation is absent, and not added on top of it');
		assert.equal(usage!.cacheReadTokens, 100, 'both spellings of the cache-read attribute are read');
	});
});

// ── The session file's own exact totals, weighed against the looked-up ones ──

function usageRecordLine(usageId: string, inputTokens: number, model = 'claude-opus-5.5'): string {
	return JSON.stringify({ type: 'session.usage_record', timestamp: '2026-10-10T08:11:00.000Z', data: { usage: { model, inputTokens, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { usageId } } } });
}

function writeEventsJsonl(homeDir: string, sessionId: string, lines: string[]): string {
	const file = eventsJsonlPath(homeDir, sessionId);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, lines.join('\n') + '\n');
	return file;
}

const modelDeps = { warn: () => undefined, tokenEstimators: {}, modelPricing: {}, ecosystems: [] };

test('getModelUsageFromSession: the per-model breakdown follows the same source as the token total', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		// SESSION_ID: the export holds one call (110 tokens) of a session whose own file records 2,020.
		// SESSION_ID_2: the export (5,010) holds more than the session file (1,010).
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID), chatSpan(SESSION_ID_2, { 'gen_ai.usage.input_tokens': 5000 })]);
		const partialInExport = writeEventsJsonl(homeDir, SESSION_ID, [usageRecordLine('u1', 1000), usageRecordLine('u2', 1000)]);
		const fullInExport = writeEventsJsonl(homeDir, SESSION_ID_2, [usageRecordLine('u1', 1000)]);

		const fromFile = await getModelUsageFromSession(modelDeps, partialInExport);
		assert.deepEqual(Object.keys(fromFile), ['claude-opus-5.5']);
		assert.equal(fromFile['claude-opus-5.5'].inputTokens, 2000);
		assert.equal(estimateTokensFromJsonlSession(fs.readFileSync(partialInExport, 'utf8'), await getCopilotCliExactUsage(partialInExport)).actualTokens, 2020);

		const fromExport = await getModelUsageFromSession(modelDeps, fullInExport);
		assert.deepEqual(Object.keys(fromExport), ['claude-sonnet-5']);
		assert.equal(fromExport['claude-sonnet-5'].inputTokens, 5000);
		assert.equal(estimateTokensFromJsonlSession(fs.readFileSync(fullInExport, 'utf8'), await getCopilotCliExactUsage(fullInExport)).actualTokens, 5010);
	});
});

test('getModelUsageFromSession: usage records give the per-model breakdown when nothing was looked up', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const file = writeEventsJsonl(homeDir, SESSION_ID, [
			usageRecordLine('u1', 1000),
			usageRecordLine('u2', 400, 'gpt-6-luna'),
			JSON.stringify({ type: 'session.shutdown', data: { modelMetrics: { 'claude-opus-5.5': { usage: { inputTokens: 50, outputTokens: 1 } } } } }),
		]);
		const usage = await getModelUsageFromSession(modelDeps, file);
		assert.equal(usage['claude-opus-5.5'].inputTokens, 1000, 'records, not the lower shutdown totals');
		assert.equal(usage['gpt-6-luna'].inputTokens, 400);
	});
});

// ── The diagnostics "Usage Sources" payload ──────────────────────────────────

test('computeCopilotCliUsageComparison: lists exported sessions with every record and the one that is reported', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const THIRD = 'c39d0a57-d66c-4935-9f92-49a237515994';
		const NOT_EXPORTED = 'd40e1b68-e77d-4a46-8a03-5ab348626aa5';
		writeOtelSpans(otelDir, [
			chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 5000 }),                                   // export is the fullest
			chatSpan(SESSION_ID_2),                                                                          // session file is the fullest
			JSON.stringify({ type: 'span', name: 'chat hydrafusion', attributes: { 'gen_ai.conversation.id': THIRD, 'gen_ai.request.model': 'hydrafusion' } }),
		]);
		const storeAccess = createStoreAccess(homeDir, [
			{ session_id: SESSION_ID, model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 1 },
			{ session_id: THIRD, model: 'gpt-6-luna', input_tokens: 700, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 1 },
			{ session_id: NOT_EXPORTED, model: 'gpt-6-luna', input_tokens: 700, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0, total_nano_aiu: 1 },
		]);
		const files = [
			dbVirtualPath(homeDir, SESSION_ID),
			writeEventsJsonl(homeDir, SESSION_ID_2, [usageRecordLine('u1', 1000), usageRecordLine('u2', 1000)]),
			dbVirtualPath(homeDir, THIRD),
			dbVirtualPath(homeDir, NOT_EXPORTED),
			path.join(homeDir, 'not-a-cli-session.json'),
		];
		const mtime = new Date('2026-12-01T10:00:00.000Z');

		const comparison = await computeCopilotCliUsageComparison(files, {
			statMtime: async (file) => { if (file.includes(THIRD)) { throw new Error('gone'); } return mtime; },
			getStoreUsage: (file) => getCopilotCliStoreUsage(file, storeAccess),
		});

		assert.equal(comparison.otelDirExists, true);
		assert.equal(comparison.otelSessionsIndexed, 3);
		assert.equal(comparison.sessionsChecked, 4, 'every Copilot CLI session counts as checked; other files do not');
		assert.equal(comparison.sessionsMatched, 3, 'a session the export does not have is not listed');
		assert.deepEqual(comparison.sessions.map(s => s.sessionId), [SESSION_ID, SESSION_ID_2, THIRD], 'largest reported count first');

		const [exportFullest, fileFullest, fusion] = comparison.sessions;
		assert.deepEqual(
			{ ...exportFullest, file: '' },
			{ file: '', sessionId: SESSION_ID, models: ['claude-sonnet-5'], lastActivity: mtime.toISOString(), storeTokens: 110, otelTokens: 5010, fileTokens: null, fileSource: null, reportedTokens: 5010, reportedSource: 'otel', otelHasFusionCalls: false },
		);
		assert.equal(fileFullest.storeTokens, null);
		assert.equal(fileFullest.otelTokens, 110);
		assert.equal(fileFullest.fileTokens, 2020);
		assert.equal(fileFullest.fileSource, 'usage-records');
		assert.equal(fileFullest.reportedTokens, 2020);
		assert.equal(fileFullest.reportedSource, 'usage-records');
		assert.deepEqual(fileFullest.models, ['claude-opus-5.5']);
		assert.equal(fusion.otelTokens, 0, 'Fusion spans carry no token counts');
		assert.equal(fusion.otelHasFusionCalls, true);
		assert.equal(fusion.reportedTokens, 707);
		assert.equal(fusion.reportedSource, 'store');
		assert.equal(fusion.lastActivity, null, 'a failed stat leaves the date unknown');

		assert.equal(comparison.totalReportedTokens, 5010 + 2020 + 707);
		assert.equal(comparison.addedByOtelTokens, 4900);
		assert.equal(comparison.sessionsCrossChecked, 3);
		assert.equal(comparison.sessionsAgreeing, 0);

		// The tab reports exactly what the token pipeline reports for the same session.
		const pipeline = estimateTokensFromJsonlSession(fs.readFileSync(files[1], 'utf8'), await getCopilotCliExactUsage(files[1], storeAccess));
		assert.equal(pipeline.actualTokens, fileFullest.reportedTokens);
	});
});

test('computeCopilotCliUsageComparison: no export means nothing to list, not an error', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const comparison = await computeCopilotCliUsageComparison([dbVirtualPath(homeDir, SESSION_ID)], { statMtime: async () => new Date(0), getStoreUsage: async () => null });
		assert.equal(comparison.otelDirExists, false);
		assert.equal(comparison.sessionsChecked, 1);
		assert.equal(comparison.sessionsMatched, 0);
		assert.deepEqual(comparison.sessions, []);
	});
});

/** The file's content once it has been written (read directly; a missing file is retried, not checked first). */
function readIfPresent(file: string): string | undefined {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
		throw error;
	}
}

async function waitForFile(file: string): Promise<string> {
	let content = readIfPresent(file);
	for (let i = 0; i < 100 && content === undefined; i++) {
		await new Promise((r) => setTimeout(r, 20));
		content = readIfPresent(file);
	}
	assert.ok(content !== undefined, 'the snapshot was written');
	return content;
}

/** A file's content and mtime read through one open handle, so both describe the same file. */
function readFileState(file: string): { text: string; mtimeMs: number } {
	const fd = fs.openSync(file, 'r');
	try {
		return { text: fs.readFileSync(fd, 'utf8'), mtimeMs: fs.fstatSync(fd).mtimeMs };
	} finally {
		fs.closeSync(fd);
	}
}

test('the OTel index is saved to disk and restored, so a restart reads only what was appended', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const snapshot = path.join(homeDir, 'storage', 'otel-index.json');
		setCopilotCliOtelSnapshotPath(snapshot);
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		await loadCopilotCliOtelIndex();
		await waitForFile(snapshot);

		// Mark the saved total so a restored index is distinguishable from a rebuilt one.
		const saved = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
		saved.sessions[0][1].actualTokens = 5000;
		fs.writeFileSync(snapshot, JSON.stringify(saved));

		appendOtelSpans(otelDir, [chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 })]);
		clearCopilotCliOtelCache(); // a new process: nothing in memory
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(usage!.actualTokens, 5000 + 55, 'restored from the snapshot plus the appended span, not re-read from the start');
	});
});

test('a read-only snapshot is restored but never rewritten, so a helper process cannot race its host on the file', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const snapshot = path.join(homeDir, 'storage', 'otel-index.json');
		setCopilotCliOtelSnapshotPath(snapshot);
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		await loadCopilotCliOtelIndex();
		await waitForFile(snapshot);
		const before = readFileState(snapshot);

		// The helper restores the host's snapshot, reads what was appended since, and must not save it.
		appendOtelSpans(otelDir, [chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 })]);
		clearCopilotCliOtelCache();
		setCopilotCliOtelSnapshotPath(snapshot, { readOnly: true });
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.ok(usage, 'the index still loads');
		await new Promise((r) => setTimeout(r, 100));
		assert.deepEqual(readFileState(snapshot), before, 'the snapshot file is untouched');
	});
});

test('a cold start with no snapshot of its own restores from a seed (another host\'s snapshot) and never writes the seed', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const seed = path.join(homeDir, 'vscode', 'otel-index.json');
		const own = path.join(homeDir, 'desktop', 'otel-index.json');
		// The extension saves its index for the same export.
		setCopilotCliOtelSnapshotPath(seed);
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		await loadCopilotCliOtelIndex();
				const saved = JSON.parse(await waitForFile(seed));
		saved.sessions[0][1].actualTokens = 7000; // marks a restore apart from a rebuild
		const seedText = JSON.stringify(saved);
		fs.writeFileSync(seed, seedText);
		const seedState = readFileState(seed);

		// The desktop starts cold, seeded from that snapshot.
		appendOtelSpans(otelDir, [chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 })]);
		clearCopilotCliOtelCache();
		setCopilotCliOtelSnapshotPath(own, { seedFrom: [seed] });
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(usage!.actualTokens, 7000 + 55, 'restored from the seed plus the appended span');
		assert.equal(JSON.parse(await waitForFile(own)).sessions[0][1].actualTokens, 7055, 'saved to its own path');
		assert.deepEqual(readFileState(seed), seedState, 'the seed is never written');
		assert.equal(seedState.text, seedText);
	});
});

test('an own snapshot further along than the seed wins; a corrupt seed is ignored', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const own = path.join(homeDir, 'desktop', 'otel-index.json');
		const behindSeed = path.join(homeDir, 'vscode', 'otel-index.json');
		const corruptSeed = path.join(homeDir, 'insiders', 'otel-index.json');
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		// A seed saved after the first span only.
		setCopilotCliOtelSnapshotPath(behindSeed);
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		await loadCopilotCliOtelIndex();
				const behind = JSON.parse(await waitForFile(behindSeed));
		behind.sessions[0][1].actualTokens = 1; // would show if this seed were used
		fs.writeFileSync(behindSeed, JSON.stringify(behind));
		fs.mkdirSync(path.dirname(corruptSeed), { recursive: true });
		fs.writeFileSync(corruptSeed, '{ not json');

		// The desktop's own snapshot, saved after a second span.
		appendOtelSpans(otelDir, [chatSpan(SESSION_ID, { 'gen_ai.usage.input_tokens': 50, 'gen_ai.usage.output_tokens': 5 })]);
		clearCopilotCliOtelCache();
		setCopilotCliOtelSnapshotPath(own);
		await loadCopilotCliOtelIndex();
		await waitForFile(own);

		clearCopilotCliOtelCache();
		setCopilotCliOtelSnapshotPath(own, { seedFrom: [corruptSeed, behindSeed] });
		const usage = await getCopilotCliOtelUsage(eventsJsonlPath(homeDir, SESSION_ID));
		assert.equal(usage!.actualTokens, 110 + 55, 'the own snapshot (both spans) is used, not the seed that is behind');
	});
});

test('a saved OTel index is discarded when the export file was replaced, not just appended to', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const snapshot = path.join(homeDir, 'storage', 'otel-index.json');
		setCopilotCliOtelSnapshotPath(snapshot);
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		await loadCopilotCliOtelIndex();
		await waitForFile(snapshot);

		// A different, larger file under the same name: bigger than the saved offset, but not the same bytes.
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID_2), chatSpan(SESSION_ID_2), chatSpan(SESSION_ID_2)]);
		clearCopilotCliOtelCache();
		const index = await loadCopilotCliOtelIndex();
		assert.equal(index.get(SESSION_ID), undefined, 'the old file totals are gone');
		assert.equal(index.get(SESSION_ID_2)?.actualTokens, 330);
	});
});

/**
 * Builds and saves an index for one session, then rewrites the snapshot with `edit` and marks the saved total as
 * 5000 tokens, so a restored index (5000) is distinguishable from a rebuilt one (110).
 */
/** Waits until a rebuild has re-saved the snapshot over `written`, so its background save cannot land in the next test. */
async function waitForResave(snapshot: string, written: string): Promise<void> {
	const current = () => readIfPresent(snapshot) ?? written;
	for (let i = 0; i < 100 && current() === written; i++) { await new Promise((r) => setTimeout(r, 20)); }
	assert.notEqual(current(), written, 'the rebuilt index was saved again');
}

async function saveEditedSnapshot(t: import('node:test').TestContext, homeDir: string, edit: (saved: any) => void): Promise<{ snapshot: string; written: string }> {
	const otelDir = path.join(homeDir, '.copilot', 'otel');
	const snapshot = path.join(homeDir, 'storage', 'otel-index.json');
	setCopilotCliOtelSnapshotPath(snapshot);
	t.after(() => setCopilotCliOtelSnapshotPath(undefined));
	writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
	await loadCopilotCliOtelIndex();
		const saved = JSON.parse(await waitForFile(snapshot));
	saved.sessions[0][1].actualTokens = 5000;
	edit(saved);
	const written = JSON.stringify(saved);
	fs.writeFileSync(snapshot, written);
	clearCopilotCliOtelCache();
	return { snapshot, written };
}

test('a saved OTel index from another snapshot version is ignored and the export is re-read', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const { snapshot, written } = await saveEditedSnapshot(t, homeDir, (saved) => { saved.version = 999; });
		const index = await loadCopilotCliOtelIndex();
		assert.equal(index.get(SESSION_ID)?.actualTokens, 110, 'rebuilt from the export, not the saved 5000');
		await waitForResave(snapshot, written);
	});
});

test('a saved OTel index with a malformed file entry is discarded as a whole', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const { snapshot, written } = await saveEditedSnapshot(t, homeDir, (saved) => { saved.files[OTEL_FILE].offset = 'not-a-number'; });
		const index = await loadCopilotCliOtelIndex();
		assert.equal(index.get(SESSION_ID)?.actualTokens, 110);
		await waitForResave(snapshot, written);
	});
});

test('a saved OTel index drops unsafe or malformed session entries but keeps the valid ones', async (t) => {
	await withHomedir(t, async (homeDir) => {
		await saveEditedSnapshot(t, homeDir, (saved) => {
			saved.sessions.push(['__proto__', { actualTokens: 1 }], [SESSION_ID_2, { actualTokens: 'many' }], [42, { actualTokens: 1 }]);
		});
		const index = await loadCopilotCliOtelIndex();
		assert.equal(index.get(SESSION_ID)?.actualTokens, 5000, 'the valid entry is restored');
		assert.equal(index.get(SESSION_ID_2), undefined);
		assert.equal(index.size, 1);
		assert.equal(Object.getPrototypeOf({}).actualTokens, undefined, 'no prototype pollution');
	});
});

test('a save still finishing after a reset does not stop the next index from being saved', async (t) => {
	await withHomedir(t, async (homeDir) => {
		writeOtelSpans(path.join(homeDir, '.copilot', 'otel'), [chatSpan(SESSION_ID)]);
		const first = path.join(homeDir, 'storage', 'first.json');
		const second = path.join(homeDir, 'storage', 'second.json');
		t.after(() => setCopilotCliOtelSnapshotPath(undefined));
		setCopilotCliOtelSnapshotPath(first);
		await loadCopilotCliOtelIndex(); // its save is still running when the reset below happens
		clearCopilotCliOtelCache();
		setCopilotCliOtelSnapshotPath(second);
		await waitForFile(first);
		await loadCopilotCliOtelIndex(); // same export, same byte count as the save that just finished
		await waitForFile(second);
	});
});

test('an unreadable OTel snapshot is logged and rebuilt; a missing one stays silent', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const messages: string[] = [];
		setCopilotCliOtelLogger((m) => messages.push(m));
		t.after(() => setCopilotCliOtelLogger(undefined));
		const { snapshot } = await saveEditedSnapshot(t, homeDir, () => { /* unchanged */ });
		fs.writeFileSync(snapshot, '{ not json');
		messages.length = 0;
		const index = await loadCopilotCliOtelIndex();
		assert.equal(index.get(SESSION_ID)?.actualTokens, 110);
		assert.ok(messages.some((m) => /snapshot could not be used/.test(m)), messages.join(' | '));
		await waitForResave(snapshot, '{ not json');

		fs.rmSync(snapshot);
		clearCopilotCliOtelCache();
		messages.length = 0;
		await loadCopilotCliOtelIndex();
		assert.ok(!messages.some((m) => /snapshot could not be used/.test(m)), messages.join(' | '));
		await waitForFile(snapshot);
	});
});

test('subscribers are told once when the OTel index is ready, instead of each waiting on their own read', async (t) => {
	await withHomedir(t, async (homeDir) => {
		writeOtelSpans(path.join(homeDir, '.copilot', 'otel'), [chatSpan(SESSION_ID)]);
		let told = 0;
		const off = onCopilotCliOtelIndexReady(() => { told++; });
		t.after(off);
		assert.equal(isCopilotCliOtelIndexReady(), false);
		assert.equal(await whenCopilotCliOtelIndexReady(20), false, 'a load that has not started is not ready');
		const waiting = whenCopilotCliOtelIndexReady(5_000);
		await loadCopilotCliOtelIndex();
		assert.equal(await waiting, true);
		assert.equal(isCopilotCliOtelIndexReady(), true);
		expireCopilotCliOtelCacheForTests();
		await loadCopilotCliOtelIndex(); // a refresh is not a new "ready"
		assert.equal(told, 1);
	});
});

test('the OTel index reports when it is ready, saved, and restored, so the output log can show it', async (t) => {
	await withHomedir(t, async (homeDir) => {
		const otelDir = path.join(homeDir, '.copilot', 'otel');
		const snapshot = path.join(homeDir, 'storage', 'otel-index.json');
		const messages: string[] = [];
		setCopilotCliOtelLogger((m) => messages.push(m));
		setCopilotCliOtelSnapshotPath(snapshot);
		t.after(() => { setCopilotCliOtelSnapshotPath(undefined); setCopilotCliOtelLogger(undefined); });
		writeOtelSpans(otelDir, [chatSpan(SESSION_ID)]);
		await loadCopilotCliOtelIndex();
		await waitForFile(snapshot);
		for (let i = 0; i < 50 && !messages.some((m) => /saved to disk/.test(m)); i++) { await new Promise((r) => setTimeout(r, 20)); }
		assert.ok(messages.some((m) => /OTel index ready after .*\(1 sessions\)/.test(m)), messages.join(' | '));
		assert.ok(messages.some((m) => /OTel index saved to disk \(1 sessions/.test(m)), messages.join(' | '));

		clearCopilotCliOtelCache();
		await loadCopilotCliOtelIndex();
		assert.ok(messages.some((m) => /OTel index restored from disk \(1 sessions\)/.test(m)), messages.join(' | '));
	});
});
