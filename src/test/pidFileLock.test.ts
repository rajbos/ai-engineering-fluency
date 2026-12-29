import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { PID_LOCK_MAX_AGE_MS, releasePidLock, tryAcquirePidLock } from '../pidFileLock';

const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'pid-lock-'));

test('tryAcquirePidLock allows a single holder until released', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		assert.equal(await tryAcquirePidLock(lockPath), true);
		assert.equal(fs.readFileSync(lockPath, 'utf-8'), String(process.pid));
		assert.equal(await tryAcquirePidLock(lockPath), false);
		await releasePidLock(lockPath);
		assert.equal(await tryAcquirePidLock(lockPath), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('tryAcquirePidLock keeps a lock whose owner is running, however long it takes', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		fs.writeFileSync(lockPath, '12345');

		const acquired = await tryAcquirePidLock(lockPath, { now: Date.now(), isAlive: () => true });
		assert.equal(acquired, false);
		assert.equal(fs.readFileSync(lockPath, 'utf-8'), '12345');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('tryAcquirePidLock takes over a lock whose owner has exited', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		fs.writeFileSync(lockPath, '12345');

		assert.equal(await tryAcquirePidLock(lockPath, { isAlive: () => false }), true);
		assert.equal(fs.readFileSync(lockPath, 'utf-8'), String(process.pid));
		assert.deepEqual(fs.readdirSync(dir), ['refresh.lock'], 'no renamed lock files are left behind');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('tryAcquirePidLock takes over a lock older than the maximum age even if its PID is in use', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		fs.writeFileSync(lockPath, '12345');
		const mtime = fs.statSync(lockPath).mtimeMs;

		assert.equal(await tryAcquirePidLock(lockPath, { now: mtime + PID_LOCK_MAX_AGE_MS + 1000, isAlive: () => true }), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('only one of several callers takes over the same abandoned lock', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		fs.writeFileSync(lockPath, '12345');
		const deadOnly = (pid: number) => pid !== 12345;

		const results = await Promise.all([101, 102, 103].map(ownerPid => tryAcquirePidLock(lockPath, { isAlive: deadOnly, ownerPid })));
		assert.equal(results.filter(Boolean).length, 1);
		assert.equal(fs.readFileSync(lockPath, 'utf-8'), String(101 + results.indexOf(true)));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('releasePidLock leaves a lock owned by another process', async () => {
	const dir = tempDir();
	try {
		const lockPath = path.join(dir, 'refresh.lock');
		fs.writeFileSync(lockPath, '12345');
		await releasePidLock(lockPath);
		assert.equal(fs.existsSync(lockPath), true);
		await releasePidLock(lockPath, 12345);
		assert.equal(fs.existsSync(lockPath), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
