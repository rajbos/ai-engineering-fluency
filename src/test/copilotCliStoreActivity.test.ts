/**
 * A DB-only Copilot CLI session reports its own last activity, so it is not versioned by the
 * shared database (which every other session's writes change).
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import initSqlJs from 'sql.js';

import { CopilotCliStoreAccess } from '../copilotCliStore';

async function store(t: { after: (fn: () => void) => void }, statements: string[]): Promise<string> {
	const root = fs.mkdtempSync(path.join(__dirname, 'cli-store-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const SQL = await initSqlJs();
	const db = new SQL.Database();
	db.run('CREATE TABLE sessions (id TEXT, updated_at TEXT)');
	db.run('CREATE TABLE turns (session_id TEXT, timestamp TEXT)');
	for (const statement of statements) { db.run(statement); }
	const file = path.join(root, 'session-store.db');
	fs.writeFileSync(file, Buffer.from(db.export()));
	db.close();
	return file;
}

test('last activity is the latest of the session row, its turns and its billed calls', async t => {
	const file = await store(t, [
		'CREATE TABLE assistant_usage_events (session_id TEXT, created_at TEXT)',
		"INSERT INTO sessions VALUES ('row', '2026-05-03T10:00:00.000Z'), ('turn', '2026-05-01T10:00:00.000Z'), ('call', '2026-05-01T10:00:00.000Z')",
		"INSERT INTO turns VALUES ('turn', '2026-05-04T10:00:00.000Z')",
		// SQLite's datetime('now') form: UTC without a zone.
		"INSERT INTO assistant_usage_events VALUES ('call', '2026-05-05 10:00:00')",
	]);
	const access = new CopilotCliStoreAccess();
	t.after(() => access.dispose());
	const last = async (id: string) => (await access.getLastActivity(`${file}#${id}`))?.toISOString() ?? null;

	assert.equal(await last('row'), '2026-05-03T10:00:00.000Z');
	assert.equal(await last('turn'), '2026-05-04T10:00:00.000Z');
	assert.equal(await last('call'), '2026-05-05T10:00:00.000Z');
	assert.equal(await last('missing'), null);
});

test('a store without the billing table still reports activity', async t => {
	const file = await store(t, ["INSERT INTO sessions VALUES ('a', '2026-05-03T10:00:00.000Z')"]);
	const access = new CopilotCliStoreAccess();
	t.after(() => access.dispose());
	assert.equal((await access.getLastActivity(`${file}#a`))?.toISOString(), '2026-05-03T10:00:00.000Z');
});
