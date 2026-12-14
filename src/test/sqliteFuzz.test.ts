/**
 * PA-01 (docs/SECURITY-TESTING.md): fuzz the SQLite-backed session readers with malformed
 * database files. Every reader that opens another tool's SQLite store (Cursor, Crush, OpenCode,
 * Kilo Code, Codex CLI, the Copilot CLI session store, Devin CLI, Hermes, the Copilot app's
 * data.db) gets a small valid seed database shaped like the real one, then truncated, bit-flipped
 * and hand-crafted variants of it, plus a junk `-wal` sidecar. Each reader must return (empty
 * data is fine) within a time budget, never throw out of its public methods, and never hang.
 *
 * A hang inside sql.js is synchronous WASM, and one inside `node:sqlite` is native code; neither
 * can be interrupted from the same process (a worker thread stuck in native code even blocks
 * process exit). So the readers run in a child process, which the test kills when a case
 * overruns its budget.
 * The mutations come from a fixed-seed PRNG, so every run feeds the same inputs. The hostile
 * schema cases (a session table replaced by an endlessly recursive view) pin the fix in
 * src/utils/sqliteSchemaGuard.ts. Seeds are created here in temp folders; no real store is read.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fork, type ChildProcess } from 'child_process';
import { ReadOnlySqliteReader } from '../utils/readOnlySqlite';
import { openSqlJsDatabase } from '../utils/sqliteSchemaGuard';
import { SqlJsLoader } from '../utils/sqlJsLoader';

/** Per-case budget for all of a reader's calls on one malformed file. */
const CASE_BUDGET_MS = 3000;
/** Random mutations per reader, on top of the fixed truncation and crafted cases. */
const RANDOM_TRUNCATIONS = 4;
const RANDOM_BIT_FLIPS = 12;
const SEED = 0x2905_5a1e;
const VALID_SEED = 'valid seed';

const FAKE_URI = { fsPath: '', path: '', scheme: 'file' };

// ── Readers (run inside the child) ─────────────────────────────────────────────────────────

type ReaderRun = (dbPath: string) => Promise<unknown>;

interface ReaderSpec {
	/** Database file name; several readers key their virtual paths on it. */
	file: string;
	/** Schema and a few rows, shaped like the real store. */
	seedSql: string;
	/** Name of a table the reader always queries, replaced by a hostile view in one case. */
	viewTarget: string;
	/** Columns of `viewTarget`, so the hostile view keeps the queried shape. */
	viewColumns: string[];
	/** Text the reader's results must contain for the unmodified seed, proving it read the rows. */
	expect: string;
}

const SID = 'ses_fuzz0001';

const READERS: Record<string, ReaderSpec> = {
	cursor: {
		file: 'state.vscdb',
		seedSql: `CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
			INSERT INTO cursorDiskKV VALUES ('composerData:${SID}', '${JSON.stringify({
				composerId: SID, name: 'Fuzz', createdAt: 1_700_000_000_000, lastUpdatedAt: 1_700_000_100_000,
				modelConfig: { modelName: 'gpt-4o' }, fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 1 }, { bubbleId: 'b2', type: 2 }],
			})}');
			INSERT INTO cursorDiskKV VALUES ('bubbleId:${SID}:b1', '${JSON.stringify({ type: 1, text: 'hello', tokenCount: { inputTokens: 10, outputTokens: 0 } })}');
			INSERT INTO cursorDiskKV VALUES ('bubbleId:${SID}:b2', '${JSON.stringify({ type: 2, text: 'world', tokenCount: { inputTokens: 0, outputTokens: 20 } })}');`,
		viewTarget: 'cursorDiskKV',
		viewColumns: ['key', 'value'],
		expect: '"interactions":1',
	},
	crush: {
		file: 'crush.db',
		seedSql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, message_count INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER, created_at INTEGER, updated_at INTEGER);
			CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, parts TEXT, model TEXT, provider TEXT, created_at INTEGER, updated_at INTEGER, finished_at INTEGER, is_summary_message INTEGER DEFAULT 0);
			INSERT INTO sessions VALUES ('${SID}', 'Fuzz', 2, 100, 50, 1700000000, 1700000100);
			INSERT INTO messages VALUES ('m1', '${SID}', 'user', '[{"type":"text","data":{"text":"hi"}}]', NULL, NULL, 1700000000, 1700000000, NULL, 0);
			INSERT INTO messages VALUES ('m2', '${SID}', 'assistant', '[{"type":"text","data":{"text":"yo"}}]', 'gpt-4o', 'openai', 1700000001, 1700000002, 1700000002, 0);`,
		viewTarget: 'sessions',
		viewColumns: ['id', 'title', 'message_count', 'prompt_tokens', 'completion_tokens', 'created_at', 'updated_at'],
		expect: '"tokens":150',
	},
	opencode: openCodeFamilySpec('opencode.db'),
	kilo: openCodeFamilySpec('kilo.db'),
	codex: {
		file: 'state_5.sqlite',
		seedSql: `CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, tokens_used INTEGER, has_user_event INTEGER, archived INTEGER, first_user_message TEXT, model TEXT);
			INSERT INTO threads VALUES ('${SID}', '', 1700000000, 1700000100, '/repo', 'Fuzz', 1234, 1, 0, 'hi', 'gpt-5');`,
		viewTarget: 'threads',
		viewColumns: ['id', 'rollout_path', 'created_at', 'updated_at', 'cwd', 'title', 'tokens_used', 'has_user_event', 'archived', 'first_user_message', 'model'],
		expect: '"tokens_used":1234',
	},
	copilotCliStore: {
		file: 'session-store.db',
		seedSql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, branch TEXT, summary TEXT, created_at TEXT, updated_at TEXT);
			CREATE TABLE turns (session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
			CREATE TABLE assistant_usage_events (session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_nano_aiu INTEGER);
			INSERT INTO sessions VALUES ('${SID}', '/repo', 'o/r', 'main', 'Fuzz', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z');
			INSERT INTO turns VALUES ('${SID}', 0, 'hi', 'yo', '2026-01-01T00:00:00Z');
			INSERT INTO turns VALUES ('${SID}', 1, 'more', 'ok', '2026-01-01T00:30:00Z');
			INSERT INTO assistant_usage_events VALUES ('${SID}', 'gpt-5', 100, 20, 5, 1, 9000);`,
		viewTarget: 'turns',
		viewColumns: ['session_id', 'turn_index', 'user_message', 'assistant_response', 'timestamp'],
		expect: '"turn_index":1',
	},
	devin: {
		file: 'sessions.db',
		seedSql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, model TEXT, agent_mode TEXT, created_at INTEGER, last_activity_at INTEGER, title TEXT, main_chain_id TEXT, cogs_json TEXT, hidden INTEGER);
			CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT, node_id TEXT, parent_node_id TEXT, chat_message TEXT, created_at INTEGER, metadata TEXT);
			CREATE TABLE tool_call_state (session_id TEXT, tool_call_id TEXT, tool_call_json TEXT, tool_call_update_json TEXT);
			CREATE TABLE prompt_history (session_id TEXT, prompt TEXT);
			INSERT INTO sessions VALUES ('${SID}', '/repo', 'x', 'claude-sonnet-4', 'agent', 1700000000, 1700000100, 'Fuzz', 'n1', '{"input_tokens":10,"output_tokens":5}', 0);
			INSERT INTO message_nodes VALUES (1, '${SID}', 'n1', NULL, '{"role":"user","content":"hi"}', 1700000000, '{}');
			INSERT INTO message_nodes VALUES (2, '${SID}', 'n2', 'n1', '{"role":"assistant","content":"yo"}', 1700000001, '{"usage":{"input_tokens":10,"output_tokens":5}}');
			INSERT INTO tool_call_state VALUES ('${SID}', 't1', '{"name":"read"}', NULL);
			INSERT INTO prompt_history VALUES ('${SID}', 'hi');`,
		viewTarget: 'message_nodes',
		viewColumns: ['row_id', 'session_id', 'node_id', 'parent_node_id', 'chat_message', 'created_at', 'metadata'],
		expect: '"tokens":15,',
	},
	hermes: {
		file: 'state.db',
		seedSql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, display_name TEXT, model TEXT, started_at REAL, ended_at REAL, message_count INTEGER, tool_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, cwd TEXT, git_branch TEXT, git_repo_root TEXT, title TEXT, api_call_count INTEGER, parent_session_id TEXT, archived INTEGER, pinned INTEGER);
			CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER, reasoning TEXT, reasoning_content TEXT, finish_reason TEXT, active INTEGER, compacted INTEGER);
			CREATE TABLE session_model_usage (session_id TEXT, model TEXT, task TEXT, api_call_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER);
			INSERT INTO sessions VALUES ('${SID}', 'cli', 'Fuzz', 'gpt-5', 1700000000, 1700000100, 2, 0, 100, 20, 0, 0, 0, '/repo', 'main', '/repo', 'Fuzz', 1, NULL, 0, 0);
			INSERT INTO messages VALUES (1, '${SID}', 'user', 'hi', NULL, NULL, NULL, 1700000000, 3, NULL, NULL, NULL, 1, 0);
			INSERT INTO messages VALUES (2, '${SID}', 'assistant', 'yo', NULL, NULL, NULL, 1700000001, 5, NULL, NULL, 'stop', 1, 0);
			INSERT INTO session_model_usage VALUES ('${SID}', 'gpt-5', 'chat', 1, 100, 20, 0, 0, 0);`,
		viewTarget: 'messages',
		viewColumns: ['id', 'session_id', 'role', 'content', 'tool_call_id', 'tool_calls', 'tool_name', 'timestamp', 'token_count', 'reasoning', 'reasoning_content', 'finish_reason', 'active', 'compacted'],
		expect: '"tokens":120',
	},
	copilotAppData: {
		file: 'data.db',
		seedSql: `CREATE TABLE projects (id TEXT PRIMARY KEY, main_repo_path TEXT, github_owner TEXT, github_repo TEXT);
			CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT, interval TEXT, cron_expression TEXT, schedule_hour INTEGER, schedule_minute INTEGER, enabled INTEGER, created_at TEXT, last_run_at TEXT, next_run_at TEXT, project_id TEXT);
			CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT, session_id TEXT, started_at TEXT);
			INSERT INTO projects VALUES ('p1', '/repo', 'o', 'r');
			INSERT INTO workflows VALUES ('w1', 'Daily review', 'x', 'daily', NULL, 9, 0, 1, '2026-01-01', '2026-01-02', '2026-01-03', 'p1');
			INSERT INTO workflow_runs VALUES ('r1', 'w1', 'completed', 'schedule', '${SID}', '2026-01-02T09:00:00Z');`,
		viewTarget: 'workflow_runs',
		viewColumns: ['id', 'task_id', 'status', 'trigger', 'session_id', 'started_at'],
		expect: 'Daily review',
	},
};

function openCodeFamilySpec(file: string): ReaderSpec {
	return {
		file,
		seedSql: `CREATE TABLE session (id TEXT PRIMARY KEY, slug TEXT, title TEXT, project_id TEXT, directory TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
			CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
			CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
			INSERT INTO session VALUES ('${SID}', 'fuzz', 'Fuzz', 'p1', '/repo', 1700000000000, 1700000100000);
			INSERT INTO message VALUES ('msg_1', '${SID}', 1700000000000, 1700000000000, '{"role":"user","time":{"created":1700000000000}}');
			INSERT INTO message VALUES ('msg_2', '${SID}', 1700000001000, 1700000002000, '{"role":"assistant","modelID":"gpt-5","providerID":"openai","tokens":{"input":100,"output":20,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1700000001000}}');
			INSERT INTO part VALUES ('prt_1', 'msg_2', '${SID}', 1700000001000, 1700000001000, '{"type":"text","text":"yo"}');`,
		viewTarget: 'message',
		viewColumns: ['id', 'session_id', 'time_created', 'time_updated', 'data'],
		expect: '"tokens":120',
	};
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the child drives each reader's public API loosely */
function buildRunners(): Record<string, { run: ReaderRun; dispose: () => void }> {
	const { CursorDataAccess } = require('../cursor');
	const { CrushDataAccess } = require('../crush');
	const { OpenCodeDataAccess } = require('../opencode');
	const { KiloDataAccess } = require('../kilo');
	const { CodexCliDataAccess } = require('../codexcli');
	const { CopilotCliStoreAccess } = require('../copilotCliStore');
	const { DevinCliDataAccess } = require('../devinCli');
	const { HermesDataAccess } = require('../hermes');
	const { CopilotAutomationRunsAccess } = require('../copilotAutomationRuns');

	const cursor = new CursorDataAccess(FAKE_URI);
	const crush = new CrushDataAccess(FAKE_URI);
	const opencode = new OpenCodeDataAccess(FAKE_URI);
	const kilo = new KiloDataAccess(FAKE_URI);
	const codex = new CodexCliDataAccess();
	const cliStore = new CopilotCliStoreAccess();
	const devin = new DevinCliDataAccess();
	const hermes = new HermesDataAccess();

	return {
		cursor: {
			run: async dbPath => {
				const v = `${dbPath}#${SID}`;
				return [await cursor.getSessionData(v), await cursor.getSessionMeta(v), await cursor.readBubbles(v, ['b1', 'b2'])];
			},
			dispose: () => cursor.dispose?.(),
		},
		crush: {
			run: async dbPath => {
				const v = `${dbPath}#${SID}`;
				return [await crush.discoverSessionsInDb(dbPath), await crush.getCrushSessionData(v), await crush.readCrushSession(v)];
			},
			dispose: () => crush.dispose?.(),
		},
		opencode: {
			run: async dbPath => {
				opencode.getOpenCodeDbPath = () => dbPath;
				const v = `${path.dirname(dbPath)}/opencode.db#${SID}`;
				return [await opencode.getOpenCodeSessionData(v), await opencode.getOpenCodeModelUsage(v)];
			},
			dispose: () => opencode.dispose?.(),
		},
		kilo: {
			run: async dbPath => {
				kilo.getKiloDbPath = () => dbPath;
				const v = `${path.dirname(dbPath)}/kilo/kilo.db#${SID}`;
				return [await kilo.getKiloSessionData(v), await kilo.getKiloModelUsage(v)];
			},
			dispose: () => kilo.dispose?.(),
		},
		codex: {
			run: async dbPath => {
				codex.setCodexHomeOverrideForTests(path.dirname(dbPath));
				const v = `${dbPath}#${SID}`;
				return [await codex.readThread(v), await codex.getSessionData?.(v)];
			},
			dispose: () => codex.dispose?.(),
		},
		copilotCliStore: {
			run: async dbPath => {
				cliStore.getDbPath = () => dbPath;
				const v = `${dbPath}#${SID}`;
				return [await cliStore.readSession(v), await cliStore.getTurns(v), await cliStore.countTurns(v), await cliStore.getDailyFractions(v)];
			},
			dispose: () => cliStore.dispose?.(),
		},
		devin: {
			run: async dbPath => {
				devin.setDbPathOverrideForTests(dbPath);
				const v = `${dbPath}#${SID}`;
				return [await devin.getTokens(v), await devin.countInteractions(v), await devin.getModelUsage(v), await devin.getDailyFractions(v)];
			},
			dispose: () => devin.dispose?.(),
		},
		hermes: {
			run: async dbPath => {
				hermes.setDbPathOverrideForTests(dbPath);
				const v = `${dbPath}#${SID}`;
				return [await hermes.getTokens(v), await hermes.countInteractions(v), await hermes.getModelUsage(v), await hermes.getDailyFractions(v)];
			},
			dispose: () => hermes.dispose?.(),
		},
		copilotAppData: {
			run: async dbPath => {
				const access = new CopilotAutomationRunsAccess(dbPath);
				try {
					return [await access.getAutomationRuns(), await access.getAutomations()];
				} finally {
					access.dispose();
				}
			},
			dispose: () => undefined,
		},
	};
}
/* eslint-enable @typescript-eslint/no-explicit-any */

interface CaseRequest { reader: string; dbPath: string; name: string }
interface CaseReply { name: string; ok: boolean; error?: string; ms: number; data?: string }

/** Serializes a reader's results (Maps included) so the main thread can check the valid seed was read. */
function describeResult(value: unknown): string {
	return JSON.stringify(value, (_k, v) => (v instanceof Map ? Object.fromEntries(v) : v)) ?? '';
}

/** Set in the forked child's environment; the child runs readers instead of registering tests. */
const CHILD_ENV = 'PA01_SQLITE_FUZZ_CHILD';
const isChild = process.env[CHILD_ENV] === '1' && typeof process.send === 'function';

function send(message: CaseReply | 'ready'): void {
	process.send?.(message);
}

if (isChild) {
	const runners = buildRunners();
	// Reader diagnostics for corrupt files are expected noise here.
	console.error = () => undefined;
	console.warn = () => undefined;
	console.log = () => undefined;
	send('ready');
	process.on('disconnect', () => process.exit(0));
	process.on('message', async (req: CaseRequest) => {
		const start = Date.now();
		try {
			const result = await runners[req.reader].run(req.dbPath);
			send({ name: req.name, ok: true, ms: Date.now() - start, data: describeResult(result) });
		} catch (err) {
			const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
			send({ name: req.name, ok: false, error, ms: Date.now() - start });
		}
	});
}

// ── Inputs (main thread) ───────────────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function createSeedDb(dbPath: string, sql: string): Buffer {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const db = new DatabaseSync(dbPath);
	try {
		// A small page size gives several pages, so page-level crafting has something to hit.
		db.exec('PRAGMA page_size = 1024; PRAGMA journal_mode = DELETE;');
		db.exec(sql);
	} finally {
		db.close();
	}
	return fs.readFileSync(dbPath);
}

interface FuzzCase { name: string; bytes: Buffer; wal?: Buffer }

function withU32(buf: Buffer, offset: number, value: number): Buffer {
	const b = Buffer.from(buf);
	if (offset + 4 <= b.length) { b.writeUInt32BE(value >>> 0, offset); }
	return b;
}

function withU16(buf: Buffer, offset: number, value: number): Buffer {
	const b = Buffer.from(buf);
	if (offset + 2 <= b.length) { b.writeUInt16BE(value & 0xffff, offset); }
	return b;
}

function withByte(buf: Buffer, offset: number, value: number): Buffer {
	const b = Buffer.from(buf);
	if (offset < b.length) { b[offset] = value & 0xff; }
	return b;
}

/**
 * Hand-crafted corruptions of the structures SQLite trusts least: the 100-byte file header,
 * b-tree page headers, child-page pointers (cycles), and the freelist.
 */
function craftedCases(seed: Buffer): FuzzCase[] {
	const pageSize = seed.readUInt16BE(16) === 1 ? 65536 : seed.readUInt16BE(16);
	const pages = Math.floor(seed.length / pageSize);
	const out: FuzzCase[] = [
		{ name: 'header: page size 1 (65536) on a 1 KB-page file', bytes: withU16(seed, 16, 1) },
		{ name: 'header: page size 513 (not a power of two)', bytes: withU16(seed, 16, 513) },
		{ name: 'header: page size 0', bytes: withU16(seed, 16, 0) },
		{ name: 'header: page count 0xFFFFFFFF', bytes: withU32(withU32(seed, 28, 0xffffffff), 92, seed.readUInt32BE(24)) },
		{ name: 'header: freelist trunk points at page 1, count huge', bytes: withU32(withU32(seed, 32, 1), 36, 0x7fffffff) },
		{ name: 'header: freelist trunk beyond EOF', bytes: withU32(withU32(seed, 32, pages + 50), 36, 3) },
		{ name: 'header: text encoding 9', bytes: withU32(seed, 56, 9) },
		{ name: 'header: schema format 99', bytes: withU32(seed, 44, 99) },
		{ name: 'header: read/write version 2 (WAL) with no WAL', bytes: withByte(withByte(seed, 18, 2), 19, 2) },
		{ name: 'header: reserved bytes 255', bytes: withByte(seed, 20, 255) },
		{ name: 'header: payload fractions zeroed', bytes: withByte(withByte(withByte(seed, 21, 0), 22, 0), 23, 0) },
		{ name: 'header: magic string wiped', bytes: Buffer.concat([Buffer.alloc(16), seed.subarray(16)]) },
		{ name: 'header only (100 bytes)', bytes: seed.subarray(0, 100) },
		{ name: 'not a database (zeros)', bytes: Buffer.alloc(seed.length) },
		{ name: 'not a database (0xFF)', bytes: Buffer.alloc(seed.length, 0xff) },
		{ name: 'empty file', bytes: Buffer.alloc(0) },
		{ name: 'magic string then garbage', bytes: Buffer.concat([seed.subarray(0, 16), Buffer.alloc(4096, 0x5a)]) },
		{ name: 'trailing garbage appended', bytes: Buffer.concat([seed, Buffer.alloc(pageSize * 3, 0xa5)]) },
	];
	// b-tree headers live at offset 100 on page 1 and at offset 0 on every other page. Page 1
	// (sqlite_master) and the first table roots matter most; the last page stands in for the rest.
	const targetPages = [...new Set([1, 2, 3, pages].filter(p => p >= 1 && p <= pages))];
	for (const p of targetPages) {
		const base = p === 1 ? 100 : (p - 1) * pageSize;
		const type = seed[base];
		out.push({ name: `page ${p}: b-tree type byte 0x00`, bytes: withByte(seed, base, 0) });
		out.push({ name: `page ${p}: cell count 0xFFFF`, bytes: withU16(seed, base + 3, 0xffff) });
		out.push({ name: `page ${p}: cell content offset 0`, bytes: withU16(seed, base + 5, 0) });
		out.push({ name: `page ${p}: first cell pointer past page end`, bytes: withU16(seed, base + (type === 2 || type === 5 ? 12 : 8), 0xfff0) });
		if (type === 2 || type === 5) {
			out.push({ name: `page ${p}: right child points at itself (cycle)`, bytes: withU32(seed, base + 8, p) });
			out.push({ name: `page ${p}: right child points at page 1 (cycle)`, bytes: withU32(seed, base + 8, 1) });
		}
		if (p > 1) {
			out.push({ name: `page ${p}: replaced by a copy of page 1's body (cycle)`, bytes: copyPage(seed, pageSize, 1, p) });
		}
	}
	return out;
}

function copyPage(seed: Buffer, pageSize: number, from: number, to: number): Buffer {
	const b = Buffer.from(seed);
	// Page 1's b-tree starts after the file header; copy it to the start of page `to`.
	seed.copy(b, (to - 1) * pageSize, (from - 1) * pageSize + 100, from * pageSize);
	return b;
}

function randomCases(seed: Buffer, rand: () => number): FuzzCase[] {
	const pageSize = seed.readUInt16BE(16);
	const cases: FuzzCase[] = [];
	for (const at of [1, 16, 99, pageSize - 1, pageSize, pageSize + 1, seed.length - 1]) {
		if (at < seed.length) { cases.push({ name: `truncated at ${at}`, bytes: seed.subarray(0, at) }); }
	}
	for (let i = 0; i < RANDOM_TRUNCATIONS; i++) {
		const at = Math.floor(rand() * seed.length);
		cases.push({ name: `truncated at ${at} (random ${i})`, bytes: seed.subarray(0, at) });
	}
	for (let i = 0; i < RANDOM_BIT_FLIPS; i++) {
		const b = Buffer.from(seed);
		const flips = 1 + Math.floor(rand() * 8);
		// Half the flips target page 1, where the header and schema table live.
		const span = i % 2 === 0 ? Math.min(pageSize, b.length) : b.length;
		const at: number[] = [];
		for (let f = 0; f < flips; f++) {
			const off = Math.floor(rand() * span);
			b[off] ^= 1 << Math.floor(rand() * 8);
			at.push(off);
		}
		cases.push({ name: `bit flips at ${at.join(',')} (random ${i})`, bytes: b });
	}
	cases.push({ name: 'junk -wal sidecar', bytes: seed, wal: Buffer.alloc(4096, 0x3c) });
	cases.push({
		name: 'WAL header magic with a garbage frame',
		bytes: withByte(withByte(seed, 18, 2), 19, 2),
		wal: Buffer.concat([Buffer.from([0x37, 0x7f, 0x06, 0x82]), Buffer.alloc(32 + 24 + pageSize, 0x41)]),
	});
	return cases;
}

/** A store whose queried table is a view that never stops producing rows. */
function hostileViewSql(spec: ReaderSpec): string {
	const cols = spec.viewColumns.map(c => `x AS ${c}`).join(', ');
	return spec.seedSql
		.split(';')
		.filter(stmt => !new RegExp(`(TABLE|INTO)\\s+${spec.viewTarget}\\s*\\(|INTO\\s+${spec.viewTarget}\\s+VALUES`, 'i').test(stmt))
		.join(';')
		+ `;CREATE VIEW ${spec.viewTarget} AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT ${cols} FROM c;`;
}

// ── Child driver (test process) ────────────────────────────────────────────────────────────

class ReaderChild {
	private readonly child: ChildProcess;
	private pending: { resolve: (r: CaseReply) => void } | undefined;
	/** Resolves once the child has loaded every reader module, so start-up is not billed to a case. */
	readonly ready: Promise<void>;

	constructor() {
		const env: NodeJS.ProcessEnv = { ...process.env, [CHILD_ENV]: '1' };
		// The child registers no tests; keep it out of the test runner's reporting protocol.
		delete env.NODE_TEST_CONTEXT;
		this.child = fork(__filename, [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
		let markReady: () => void = () => undefined;
		this.ready = new Promise(resolve => { markReady = resolve; });
		this.child.on('message', (reply: CaseReply | 'ready') => {
			if (reply === 'ready') { markReady(); return; }
			const p = this.pending;
			this.pending = undefined;
			p?.resolve(reply);
		});
		this.child.on('exit', code => {
			markReady();
			const p = this.pending;
			this.pending = undefined;
			p?.resolve({ name: '?', ok: false, error: `reader process exited (code ${code})`, ms: 0 });
		});
	}

	/** Runs one case; a reply later than the budget (or none at all) counts as a hang. */
	run(req: CaseRequest, budgetMs: number): Promise<CaseReply & { hung?: boolean }> {
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.pending = undefined;
				resolve({ name: req.name, ok: false, hung: true, error: `no reply within ${budgetMs} ms`, ms: budgetMs });
			}, budgetMs);
			this.pending = {
				resolve: reply => {
					clearTimeout(timer);
					resolve(reply);
				},
			};
			this.child.send(req);
		});
	}

	/** Kills the child; SIGKILL also stops a query stuck in sql.js WASM or native node:sqlite code. */
	kill(): Promise<void> {
		if (this.child.exitCode !== null || this.child.signalCode !== null) { return Promise.resolve(); }
		const exited = new Promise<void>(resolve => this.child.once('exit', () => resolve()));
		this.child.kill('SIGKILL');
		return exited;
	}
}

function writeCase(root: string, index: number, spec: ReaderSpec, c: FuzzCase): string {
	const dir = path.join(root, `case-${index}`);
	fs.mkdirSync(dir, { recursive: true });
	const dbPath = path.join(dir, spec.file);
	fs.writeFileSync(dbPath, c.bytes);
	if (c.wal) { fs.writeFileSync(`${dbPath}-wal`, c.wal); }
	return dbPath;
}

/**
 * Runs every case for one reader in a fresh child process. A hung case kills the child (the only
 * way to stop a query stuck in WASM or native code) and starts another for the remaining cases.
 */
async function startChild(reader: string, warmUpPath: string, budgetMs: number): Promise<ReaderChild> {
	const child = new ReaderChild();
	await child.ready;
	// The first query also loads the sql.js WASM; keep that out of the cases' budget too.
	await child.run({ reader, dbPath: warmUpPath, name: 'warm-up' }, budgetMs * 5);
	return child;
}

async function runCases(reader: string, cases: FuzzCase[], budgetMs: number): Promise<string[]> {
	const spec = READERS[reader];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `pa01-sqlite-${reader}-`));
	const warmUpPath = writeCase(root, -1, spec, { name: 'warm-up', bytes: Buffer.alloc(0) });
	const failures: string[] = [];
	let child = await startChild(reader, warmUpPath, budgetMs);
	try {
		for (let i = 0; i < cases.length; i++) {
			const dbPath = writeCase(root, i, spec, cases[i]);
			const reply = await child.run({ reader, dbPath, name: cases[i].name }, budgetMs);
			if (process.env.PA01_FUZZ_VERBOSE) { process.stderr.write(`${reader} #${i} ${cases[i].name}: ${reply.ok ? 'ok' : reply.error} (${reply.ms} ms)\n`); }
			if (cases[i].name === VALID_SEED && reply.ok && !(reply.data ?? '').includes(spec.expect)) {
				failures.push(`${reader} / ${cases[i].name}: read no data (expected ${spec.expect} in ${reply.data})`);
			}
			if (!reply.ok) {
				failures.push(`${reader} / ${cases[i].name}: ${reply.error}`);
				if (reply.hung) {
					await child.kill();
					child = await startChild(reader, warmUpPath, budgetMs);
				}
			}
		}
	} finally {
		await child.kill();
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
	return failures;
}

if (!isChild) {
	const seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa01-sqlite-seeds-'));
	process.on('exit', () => fs.rmSync(seedRoot, { recursive: true, force: true }));
	const only = process.env.PA01_FUZZ_ONLY;

	// Each reader runs in its own child process, so readers can be fuzzed side by side.
	describe('PA-01 SQLite fuzz', { concurrency: Math.min(4, os.availableParallelism()) }, () => {
		for (const [index, [reader, spec]] of Object.entries(READERS).entries()) {
			if (only && only !== reader) { continue; }
			test(`${reader}: truncated, bit-flipped and crafted databases, and an endlessly recursive ${spec.viewTarget} view`, async () => {
				const seed = createSeedDb(path.join(seedRoot, `${reader}-${spec.file}`), spec.seedSql);
				const hostile = createSeedDb(path.join(seedRoot, `${reader}-view-${spec.file}`), hostileViewSql(spec));
				const rand = mulberry32(SEED + index);
				const cases: FuzzCase[] = [
					{ name: VALID_SEED, bytes: seed },
					{ name: `endless recursive ${spec.viewTarget} view`, bytes: hostile },
					...craftedCases(seed),
					...randomCases(seed, rand),
				];
				const failures = await runCases(reader, cases, CASE_BUDGET_MS);
				assert.deepEqual(failures, [], `${failures.length} of ${cases.length} cases failed`);
			});
		}
	});

	const RECURSIVE_VIEW_SQL = `CREATE TABLE sessions (id TEXT);
		INSERT INTO sessions VALUES ('s1');
		CREATE VIEW messages AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x AS id FROM c;`;

	test('openSqlJsDatabase drops views from the in-memory copy, keeps tables, and leaves the file alone', async () => {
		const dbPath = path.join(seedRoot, 'guard-sqljs.db');
		const bytes = createSeedDb(dbPath, RECURSIVE_VIEW_SQL);
		const original = Buffer.from(bytes);
		const SQL = await new SqlJsLoader().load();
		const db = openSqlJsDatabase(SQL, bytes);
		try {
			assert.deepEqual(db.exec("SELECT name FROM sqlite_master WHERE type = 'view'"), []);
			assert.deepEqual(db.exec('SELECT id FROM sessions')[0].values, [['s1']]);
			assert.throws(() => db.exec('SELECT id FROM messages'), /no such table/);
		} finally {
			db.close();
		}
		// sql.js backs its in-memory file with the array it is given; sqliteWal may cache and serve
		// that array again, so dropping views must not write into it.
		assert.ok(bytes.equals(original), 'the caller\'s buffer must not change');
		assert.ok(fs.readFileSync(dbPath).equals(original), 'the database file must not change');
	});

	test('ReadOnlySqliteReader hands a database with a view to the sql.js fallback, and still reads one without', () => {
		const withView = path.join(seedRoot, 'guard-readonly-view.db');
		const plain = path.join(seedRoot, 'guard-readonly-plain.db');
		createSeedDb(withView, RECURSIVE_VIEW_SQL);
		createSeedDb(plain, "CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('s1');");
		const reader = new ReadOnlySqliteReader();

		assert.equal(reader.query(withView, 'SELECT id FROM sessions'), null);
		assert.equal(reader.isDemoted(withView), true);
		assert.deepEqual(reader.query(plain, 'SELECT id FROM sessions')?.map(r => r.id), ['s1']);
	});
}
