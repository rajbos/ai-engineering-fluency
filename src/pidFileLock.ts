/**
 * A lock file that holds only the process ID of its owner. The CLI's statusline refresh and the
 * usage sync use it. Released CLI versions read this format, so it can't become the JSON record of
 * src/fileLock.ts: they would take over such a lock while its owner is still working.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A lock is abandoned once its owner process has exited. This upper bound only guards against a
 * reused PID; a full first-time scan of a large session history can take many minutes.
 */
export const PID_LOCK_MAX_AGE_MS = 60 * 60_000;
/** A lock without a readable PID is still being written, unless it is older than this. */
const UNREADABLE_LOCK_GRACE_MS = 5_000;

/** True when a process with this PID is running. EPERM means it exists but belongs to someone else. */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

interface LockSnapshot {
	content: string;
	mtimeMs: number;
}

async function readLock(lockPath: string): Promise<LockSnapshot | undefined> {
	let file: fs.promises.FileHandle | undefined;
	try {
		file = await fs.promises.open(lockPath, 'r');
		const { mtimeMs } = await file.stat();
		return { content: await file.readFile('utf8'), mtimeMs };
	} catch {
		return undefined;
	} finally {
		await file?.close();
	}
}

function isAbandoned(lock: LockSnapshot, maxAgeMs: number, now: number, isAlive: (pid: number) => boolean): boolean {
	const ageMs = now - lock.mtimeMs;
	if (ageMs > maxAgeMs) { return true; }
	const pid = Number.parseInt(lock.content, 10);
	if (!Number.isInteger(pid) || pid <= 0) { return ageMs > UNREADABLE_LOCK_GRACE_MS; }
	return !isAlive(pid);
}

/**
 * Remove an abandoned lock so that exactly one caller can take it over. The lock is first
 * renamed to a unique name (only one rename of the same file succeeds), and the renamed file
 * is checked to still be the lock judged abandoned; if a fresh lock was renamed by mistake it
 * is put back with link(), which fails rather than overwrite a lock created in the meantime.
 */
async function removeAbandoned(lockPath: string, judged: LockSnapshot): Promise<boolean> {
	const claimed = `${lockPath}.${randomBytes(6).toString('hex')}.stale`;
	try {
		await fs.promises.rename(lockPath, claimed);
	} catch {
		return false;
	}
	const renamed = await readLock(claimed);
	const same = renamed?.content === judged.content && renamed.mtimeMs === judged.mtimeMs;
	if (!same) { await fs.promises.link(claimed, lockPath).catch(() => { /* a newer lock exists; leave it */ }); }
	await fs.promises.rm(claimed, { force: true });
	return same;
}

export interface PidLockOptions {
	maxAgeMs?: number;
	now?: number;
	isAlive?: (pid: number) => boolean;
	ownerPid?: number;
}

/**
 * Atomically create the lock, recording ownerPid in it. Returns false when another live process
 * holds it. Abandoned locks (owner process gone, or older than maxAgeMs) are taken over.
 */
export async function tryAcquirePidLock(lockPath: string, options: PidLockOptions = {}): Promise<boolean> {
	try {
		await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
	} catch {
		return false;
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await fs.promises.writeFile(lockPath, String(options.ownerPid ?? process.pid), { flag: 'wx' });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { return false; }
		}
		const lock = await readLock(lockPath);
		if (lock && !isAbandoned(lock, options.maxAgeMs ?? PID_LOCK_MAX_AGE_MS, options.now ?? Date.now(), options.isAlive ?? isProcessAlive)) { return false; }
		if (lock && !await removeAbandoned(lockPath, lock)) { return false; }
	}
	return false;
}

/** Remove the lock if it is still owned by ownerPid. Never throws: a leftover lock is taken over once its owner is gone. */
export async function releasePidLock(lockPath: string, ownerPid: number = process.pid): Promise<void> {
	try {
		if ((await fs.promises.readFile(lockPath, 'utf8')).trim() !== String(ownerPid)) { return; }
		await fs.promises.rm(lockPath, { force: true });
	} catch { /* gone already, or taken over later */ }
}
