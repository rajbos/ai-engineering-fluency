/**
 * PA-05 (docs/SECURITY-TESTING.md): SQLite databases written by other tools (Cursor's
 * state.vscdb, OpenCode/Kilo's db, the Copilot app's data.db, ...) are untrusted input.
 * These tests pin that every reader opens them read-only, never with native extension loading,
 * and never mutates the other tool's files. All fixtures are temp databases created here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	ReadOnlySqliteReader,
	READ_ONLY_OPEN_OPTIONS,
	type NodeSqliteModule,
} from '../utils/readOnlySqlite';
import { readDbBufferWithWal, setNodeSqliteLoaderForTests } from '../utils/sqliteWal';
import { SqlJsLoader } from '../utils/sqlJsLoader';

type DatabaseSyncCtor = NodeSqliteModule['DatabaseSync'];

function loadNodeSqlite(): NodeSqliteModule {
	return require('node:sqlite') as NodeSqliteModule;
}

/** A temp WAL-mode db with one seeded row; the writer stays open so later rows sit in the WAL. */
function createFixture(name: string) {
	const { DatabaseSync } = loadNodeSqlite();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pa05-${name}-`));
	const dbPath = path.join(dir, 'other-tool.db');
	const writer = new DatabaseSync(dbPath);
	writer.exec('PRAGMA journal_mode=WAL;');
	writer.exec('CREATE TABLE t (v TEXT);');
	writer.exec("INSERT INTO t VALUES ('seed')");
	return {
		dir,
		dbPath,
		writer,
		rowCount: () => Number((writer.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number | bigint }).n),
		cleanup: () => {
			try { writer.close(); } catch { /* ignore */ }
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Wraps the real DatabaseSync so a test can see every path and options object it was opened with. */
function recordingModule(opens: Array<{ dbPath: string; options: unknown }>): NodeSqliteModule {
	const real = loadNodeSqlite();
	const Recording = function (this: unknown, dbPath: string, options?: object) {
		opens.push({ dbPath, options });
		return new real.DatabaseSync(dbPath, options);
	} as unknown as DatabaseSyncCtor;
	return { ...real, DatabaseSync: Recording };
}

function fileSnapshot(p: string): string {
	return fs.existsSync(p) ? fs.readFileSync(p).toString('base64') : '<missing>';
}

test('READ_ONLY_OPEN_OPTIONS is read-only with extension loading off, and cannot be mutated', () => {
	assert.equal(READ_ONLY_OPEN_OPTIONS.readOnly, true);
	assert.equal(READ_ONLY_OPEN_OPTIONS.allowExtension, false);
	assert.ok(Object.isFrozen(READ_ONLY_OPEN_OPTIONS));
});

test('ReadOnlySqliteReader opens the live db with readOnly: true and allowExtension: false', () => {
	const fixture = createFixture('opts');
	try {
		const opens: Array<{ dbPath: string; options: unknown }> = [];
		const reader = new ReadOnlySqliteReader();
		reader.getNodeSqliteModule = () => recordingModule(opens);

		const rows = reader.query(fixture.dbPath, 'SELECT v FROM t');

		assert.deepEqual(rows?.map(r => r.v), ['seed']);
		assert.equal(opens.length, 1);
		assert.equal(opens[0].dbPath, fixture.dbPath);
		assert.deepEqual(opens[0].options, { readOnly: true, allowExtension: false });
	} finally {
		fixture.cleanup();
	}
});

test('ReadOnlySqliteReader cannot write to the other tool\'s database', () => {
	const fixture = createFixture('write');
	try {
		const reader = new ReadOnlySqliteReader();
		const statements = [
			"INSERT INTO t VALUES ('pa05-sentinel')",
			"UPDATE t SET v = 'pa05-sentinel'",
			'DELETE FROM t',
			'DROP TABLE t',
			'CREATE TABLE pa05_sentinel (x)',
		];
		for (const sql of statements) {
			reader.clear(); // a failed write demotes the path; reset so every statement is really tried
			assert.equal(reader.query(fixture.dbPath, sql), null, `"${sql}" must fail on a read-only connection`);
		}
		assert.equal(fixture.rowCount(), 1);
		const values = fixture.writer.prepare('SELECT v FROM t').all().map(r => (r as { v: string }).v);
		assert.deepEqual(values, ['seed']);
		const tables = fixture.writer.prepare("SELECT name FROM sqlite_master WHERE name = 'pa05_sentinel'").all();
		assert.equal(tables.length, 0);
	} finally {
		fixture.cleanup();
	}
});

test('ReadOnlySqliteReader cannot create files through ATTACH', () => {
	const fixture = createFixture('attach');
	try {
		const reader = new ReadOnlySqliteReader();
		const attached = path.join(fixture.dir, 'pa05-attached.db');
		const sql = `ATTACH DATABASE '${attached.replace(/'/g, "''")}' AS pa05`;
		assert.equal(reader.query(fixture.dbPath, sql), null);
		assert.equal(fs.existsSync(attached), false, 'a read-only connection must not create the attached file');
	} finally {
		fixture.cleanup();
	}
});

test('ReadOnlySqliteReader rejects load_extension()', () => {
	const fixture = createFixture('ext');
	try {
		const reader = new ReadOnlySqliteReader();
		const missingLib = path.join(fixture.dir, 'pa05-no-such-extension');
		assert.equal(reader.query(fixture.dbPath, 'SELECT load_extension(?)', [missingLib]), null);

		// The SQL-level refusal is "not authorized", not merely "file not found": extension loading
		// is disabled on the connection, whatever library path a crafted query names.
		const { DatabaseSync } = loadNodeSqlite();
		const db = new DatabaseSync(fixture.dbPath, { ...READ_ONLY_OPEN_OPTIONS });
		try {
			assert.throws(() => db.prepare('SELECT load_extension(?)').get(missingLib), /not authorized/i);
			assert.throws(() => (db as unknown as { loadExtension(p: string): void }).loadExtension(missingLib));
		} finally {
			db.close();
		}
	} finally {
		fixture.cleanup();
	}
});

test('ReadOnlySqliteReader runs every query with trusted_schema off', () => {
	const fixture = createFixture('trusted');
	try {
		const reader = new ReadOnlySqliteReader();
		const rows = reader.query(fixture.dbPath, 'PRAGMA trusted_schema');
		assert.deepEqual(rows?.map(r => Number(r.trusted_schema)), [0]);
	} finally {
		fixture.cleanup();
	}
});

test('a read through ReadOnlySqliteReader leaves the other tool\'s db and WAL byte-identical', () => {
	const fixture = createFixture('bytes');
	try {
		fixture.writer.exec("INSERT INTO t VALUES ('pending-in-wal')");
		const before = [fixture.dbPath, fixture.dbPath + '-wal'].map(fileSnapshot);

		const rows = new ReadOnlySqliteReader().query(fixture.dbPath, 'SELECT v FROM t ORDER BY rowid');

		assert.deepEqual(rows?.map(r => r.v), ['seed', 'pending-in-wal'], 'pending WAL frames are still visible');
		assert.deepEqual([fixture.dbPath, fixture.dbPath + '-wal'].map(fileSnapshot), before);
	} finally {
		fixture.cleanup();
	}
});

test('the sqliteWal fallback opens only its private temp copy, with extension loading off', async () => {
	const fixture = createFixture('walmerge');
	const opens: Array<{ dbPath: string; options: unknown }> = [];
	setNodeSqliteLoaderForTests(() => recordingModule(opens));
	try {
		fixture.writer.exec("INSERT INTO t VALUES ('pending-in-wal')");
		const before = [fixture.dbPath, fixture.dbPath + '-wal', fixture.dbPath + '-shm'].map(fileSnapshot);

		const buffer = await readDbBufferWithWal(fixture.dbPath);

		assert.ok(buffer.length > 0);
		assert.equal(opens.length, 1, 'the WAL merge should open exactly one connection');
		assert.notEqual(path.resolve(opens[0].dbPath), path.resolve(fixture.dbPath), 'must never open the other tool\'s db');
		assert.ok(!path.resolve(opens[0].dbPath).startsWith(path.resolve(fixture.dir)), 'the temp copy lives outside the source folder');
		assert.equal((opens[0].options as { allowExtension?: boolean } | undefined)?.allowExtension, false);
		assert.deepEqual(
			[fixture.dbPath, fixture.dbPath + '-wal', fixture.dbPath + '-shm'].map(fileSnapshot),
			before,
			'the other tool\'s db, WAL and shm must be byte-identical after the merge'
		);
		assert.equal(fs.existsSync(opens[0].dbPath), false, 'the temp copy is removed afterwards');
	} finally {
		setNodeSqliteLoaderForTests(undefined);
		fixture.cleanup();
	}
});

test('sql.js (the in-memory fallback backend) has no load_extension()', async () => {
	const SQL = await new SqlJsLoader().load();
	const db = new SQL.Database();
	try {
		assert.throws(() => db.exec("SELECT load_extension('pa05-no-such-extension')"), /no such function/i);
	} finally {
		db.close();
	}
});

/** Walks up from this compiled test to the repository root (the folder holding AGENTS.md). */
function findRepoRoot(): string {
	let dir = __dirname;
	while (!fs.existsSync(path.join(dir, 'AGENTS.md'))) {
		const parent = path.dirname(dir);
		assert.notEqual(parent, dir, 'repository root not found');
		dir = parent;
	}
	return dir;
}

function listSourceFiles(dir: string, out: string[] = []): string[] {
	if (!fs.existsSync(dir)) { return out; }
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (['node_modules', 'out', 'dist', 'test', 'tests', '__tests__'].includes(entry.name)) { continue; }
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) { listSourceFiles(full, out); }
		else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.includes('.test.') && !entry.name.endsWith('.d.ts')) { out.push(full); }
	}
	return out;
}

test('every native SQLite open outside tests goes through a PA-05-hardened helper', () => {
	// The sharing server opens its own database (not another tool's) and is out of scope here.
	const root = findRepoRoot();
	const hosts = ['src', 'vscode-extension/src', 'cli/src', 'desktop/src', 'copilot-app'];
	const allowed = new Set(['src/utils/readOnlySqlite.ts', 'src/utils/sqliteWal.ts']);
	const offenders: string[] = [];
	for (const host of hosts) {
		for (const file of listSourceFiles(path.join(root, host))) {
			const rel = path.relative(root, file).split(path.sep).join('/');
			const text = fs.readFileSync(file, 'utf8');
			const opensNative = /\bDatabaseSync\s*\(/.test(text);
			const otherDriver = /require\(\s*['"](better-sqlite3|sqlite3)['"]\s*\)|from\s+['"](better-sqlite3|sqlite3)['"]/.test(text);
			if ((opensNative && !allowed.has(rel)) || otherDriver) { offenders.push(rel); }
		}
	}
	assert.deepEqual(
		offenders, [],
		'open other tools\' SQLite databases through ReadOnlySqliteReader (src/utils/readOnlySqlite.ts), '
		+ 'or as an in-memory sql.js buffer, so they stay read-only with extension loading off'
	);
});
