/**
 * Backup integrity: a backup holds every committed row (including rows still in the WAL),
 * is written atomically, keeps dated generations, refuses to replace a clearly larger backup,
 * and a backup location that cannot be stat'ed is never read as "no backup yet".
 *
 * Uses temporary directories via LOCAL_DATA_DIR (live database) and DATA_DIR (backup);
 * never the user's or production data.
 */
import { test, describe, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, copyFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';

let root: string;
let liveDir: string;
let backupDir: string;
const saved = { LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR, DATA_DIR: process.env.DATA_DIR };

before(() => {
	root = mkdtempSync(join(tmpdir(), 'backup-integrity-test-'));
});

after(async () => {
	const { closeDb } = await import('../db.js');
	closeDb();
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) { delete process.env[k]; } else { process.env[k] = v; }
	}
	rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

let caseNo = 0;
beforeEach(async () => {
	const { closeDb, resetBackupStateForTests } = await import('../db.js');
	closeDb();
	resetBackupStateForTests();
	caseNo++;
	liveDir = join(root, `live-${caseNo}`);
	backupDir = join(root, `backup-${caseNo}`);
	mkdirSync(backupDir, { recursive: true });
	process.env.LOCAL_DATA_DIR = liveDir;
	process.env.DATA_DIR = backupDir;
});

afterEach(() => {
	mock.restoreAll();
});

/** Count users in a database file, opened read-only from a private copy so no -wal/-shm is created beside it. */
function countUsers(file: string): number {
	const copy = join(root, `count-${caseNo}-${Math.random().toString(36).slice(2)}.db`);
	copyFileSync(file, copy);
	const db = new DatabaseSync(copy, { readOnly: true });
	try {
		return (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
	} finally {
		db.close();
		rmSync(copy, { force: true });
	}
}

async function insertUsers(n: number, offset = 0): Promise<void> {
	const { getDb } = await import('../db.js');
	const db = getDb();
	const stmt = db.prepare('INSERT INTO users (github_id, github_login) VALUES (?, ?)');
	for (let i = 0; i < n; i++) {
		stmt.run(900_000 + offset + i, `backup-probe-${offset + i}`);
	}
}

describe('backup consistency', () => {
	test('a row written immediately before a backup is present in the backup', async () => {
		const { backupToAzureFiles } = await import('../db.js');
		await insertUsers(200);
		await insertUsers(1, 5_000); // the last write, almost certainly still only in the -wal file
		backupToAzureFiles();
		assert.equal(countUsers(join(backupDir, 'sharing.db')), 201);
	});

	test('the shutdown path writes a backup holding every committed row', async () => {
		const { registerShutdownHandlers } = await import('../lifecycle.js');
		const exit = mock.method(process, 'exit', (() => undefined) as never);
		registerShutdownHandlers();
		await insertUsers(25);
		process.emit('SIGTERM');
		assert.equal(exit.mock.callCount(), 1);
		assert.equal(countUsers(join(backupDir, 'sharing.db')), 25);
	});

	test('the backup is written through a temporary file and leaves none behind', async () => {
		const { backupToAzureFiles } = await import('../db.js');
		await insertUsers(3);
		backupToAzureFiles();
		await insertUsers(3, 100);
		backupToAzureFiles();
		const leftovers = readdirSync(backupDir).filter(f => f.includes('.tmp'));
		assert.deepEqual(leftovers, []);
		assert.equal(countUsers(join(backupDir, 'sharing.db')), 6);
	});
});

describe('restore stat errors', () => {
	test('a backup location that fails to stat with anything but ENOENT blocks backups', async () => {
		const { restoreFromBackup, isBackupOverwriteBlocked } = await import('../db.js');
		const backupPath = join(backupDir, 'sharing.db');
		const realStat = fs.statSync;
		mock.method(fs, 'statSync', ((p: fs.PathLike, ...rest: unknown[]) => {
			if (String(p) === backupPath) {
				throw Object.assign(new Error(`EACCES: permission denied, stat '${backupPath}'`), { code: 'EACCES' });
			}
			return (realStat as (...a: unknown[]) => unknown)(p, ...rest);
		}) as never);
		mock.method(console, 'error', () => undefined);
		assert.equal(restoreFromBackup(), false);
		assert.equal(isBackupOverwriteBlocked(), true);
	});

	test('a missing backup with dated generations beside it is not a first deploy', async () => {
		const { restoreFromBackup, isBackupOverwriteBlocked } = await import('../db.js');
		writeFileSync(join(backupDir, 'sharing.2020-01-01.db'), 'older generation');
		mock.method(console, 'error', () => undefined);
		assert.equal(restoreFromBackup(), false);
		assert.equal(isBackupOverwriteBlocked(), true);
	});

	test('ENOENT (first deploy) is still "no backup yet"', async () => {
		const { restoreFromBackup, isBackupOverwriteBlocked } = await import('../db.js');
		assert.equal(restoreFromBackup(), true);
		assert.equal(isBackupOverwriteBlocked(), false);
	});
});

describe('refuse to overwrite a larger backup', () => {
	test('an empty live database never replaces a backup that has users', async () => {
		const { backupToAzureFiles, closeDb, getDb, getBackupStatus } = await import('../db.js');
		await insertUsers(10);
		backupToAzureFiles();
		const backupPath = join(backupDir, 'sharing.db');
		assert.equal(countUsers(backupPath), 10);

		// Accidental empty start: a new local disk, no restore.
		closeDb();
		process.env.LOCAL_DATA_DIR = join(root, `live-${caseNo}-empty`);
		getDb(); // the server starts on a new, empty database
		const errors = mock.method(console, 'error', () => undefined);
		backupToAzureFiles();

		assert.equal(countUsers(backupPath), 10, 'the good backup was overwritten by the empty database');
		assert.equal(getBackupStatus().status, 'refused');
		assert.ok(errors.mock.calls.some(c => String(c.arguments[0]).includes('Refusing')), 'expected a loud refusal log line');
	});

	test('a small drop (one user deleted) is still backed up', async () => {
		const { backupToAzureFiles, getDb, getBackupStatus } = await import('../db.js');
		await insertUsers(10);
		backupToAzureFiles();
		getDb().exec("DELETE FROM users WHERE github_login = 'backup-probe-0'");
		backupToAzureFiles();
		assert.equal(countUsers(join(backupDir, 'sharing.db')), 9);
		assert.equal(getBackupStatus().status, 'ok');
	});
});

describe('dated generations', () => {
	test('keeps today\'s generation and prunes all but the newest 7', async () => {
		const { backupToAzureFiles, BACKUP_GENERATIONS } = await import('../db.js');
		assert.equal(BACKUP_GENERATIONS, 7);
		for (let d = 1; d <= 10; d++) {
			writeFileSync(join(backupDir, `sharing.2020-01-${String(d).padStart(2, '0')}.db`), 'old');
		}
		writeFileSync(join(backupDir, 'unrelated.txt'), 'keep me');
		await insertUsers(2);
		backupToAzureFiles();

		const today = new Date().toISOString().slice(0, 10);
		const gens = readdirSync(backupDir).filter(f => /^sharing\.\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
		assert.equal(gens.length, 7);
		assert.ok(gens.includes(`sharing.${today}.db`));
		assert.equal(countUsers(join(backupDir, `sharing.${today}.db`)), 2);
		assert.ok(!gens.includes('sharing.2020-01-04.db'), 'the oldest generations should be pruned');
		assert.ok(readdirSync(backupDir).includes('unrelated.txt'));
	});
});

describe('backup status on /health', () => {
	test('reports a failing backup without leaking paths or error text', async () => {
		const { backupToAzureFiles } = await import('../db.js');
		const { createApp } = await import('../app.js');
		await insertUsers(1);
		// The backup target is a directory: the final rename fails.
		mkdirSync(join(backupDir, 'sharing.db', 'blocker'), { recursive: true });
		mock.method(console, 'error', () => undefined);
		backupToAzureFiles();

		const body = await (await createApp().request('/health')).json() as { backup?: Record<string, unknown> };
		assert.equal(body.backup?.status, 'failed');
		assert.equal(body.backup?.lastSuccessAt, null);
		assert.ok(!JSON.stringify(body).includes(root.replace(/\\/g, '\\\\')), 'health must not expose file paths');
		assert.ok(!JSON.stringify(body).includes(backupDir.split(/[\\/]/).pop()!));
	});

	test('reports ok after a successful backup', async () => {
		const { backupToAzureFiles } = await import('../db.js');
		const { createApp } = await import('../app.js');
		await insertUsers(1);
		backupToAzureFiles();
		const body = await (await createApp().request('/health')).json() as { backup?: Record<string, unknown> };
		assert.equal(body.backup?.status, 'ok');
		assert.equal(typeof body.backup?.lastSuccessAt, 'string');
	});
});
