/**
 * Cross-instance file lock management for backend sync.
 * Prevents concurrent syncs across multiple VS Code windows.
 *
 * Built on the shared lock in `src/fileLock.ts`, so creating, judging (stale, dead owner, corrupt
 * or still being written) and breaking the lock follow the same rules as every other lock.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { BACKEND_SYNC_MIN_INTERVAL_MS } from '../constants';
import { readFileLock, releaseFileLock, tryAcquireFileLock, type LockOwner, type LockRecord } from '../../../../src/fileLock';

/**
 * Manages an exclusive file-based lock so only one VS Code window
 * can run a backend sync at a time.
 */
export class SyncLock {
	/** Stale threshold for the sync lock file (matches the sync timer interval). */
	static readonly STALE_MS = BACKEND_SYNC_MIN_INTERVAL_MS;

	constructor(
		private readonly context: vscode.ExtensionContext | undefined,
		private readonly log: (msg: string) => void,
		private readonly warn: (msg: string) => void,
	) {}

	/**
	 * Try to acquire an exclusive file lock so only one VS Code window
	 * can run a backend sync at a time.
	 *
	 * `lockName` selects the lock file (see {@link SyncLock.lockPath}); callers pass one name per
	 * sync target endpoint, so independent targets never share a file. If the existing lock was written by
	 * an instance configured against a *different* server URL, the lock does not apply — both
	 * instances are syncing to independent endpoints and should not block each other.
	 */
	async acquire(lockName?: string, serverUrl?: string): Promise<boolean> {
		const ctx = this.context;
		if (!ctx) { return true; } // No context → allow (tests)
		const lockPath = SyncLock.lockPath(ctx, lockName);
		const attempt = await tryAcquireFileLock(lockPath, SyncLock.owner(), {
			staleMs: SyncLock.STALE_MS,
			meta: serverUrl !== undefined ? { serverUrl } : undefined,
			log: (m) => this.log(`Sync lock: ${m}`),
			warn: (m) => this.warn(`Sync lock: ${m}`),
		});
		if (attempt !== 'held') { return attempt === 'acquired'; }
		// Different server URL → the lock does not apply to this instance.
		const lockServerUrl = SyncLock.serverUrlOf(await readFileLock(lockPath));
		if (serverUrl && lockServerUrl && lockServerUrl !== serverUrl) {
			this.log(`Sync lock: lock is held for a different server (${lockServerUrl}), proceeding for ${serverUrl}`);
			return true;
		}
		return false;
	}

	/**
	 * Lock file for a lock name: `backend_sync.lock` by default, else `backend_sync_<name>.lock`.
	 * Keyed by the target being written to — never by the legacy `backend.backend` selector,
	 * which says nothing about which targets a window syncs.
	 */
	private static lockPath(ctx: vscode.ExtensionContext, lockName?: string): string {
		const safeName = (lockName ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '');
		const suffix = safeName ? `_${safeName}` : '';
		return path.join(ctx.globalStorageUri.fsPath, `backend_sync${suffix}.lock`);
	}

	private static owner(): LockOwner {
		return { id: vscode.env.sessionId, pid: process.pid };
	}

	/** Recorded server URL: in `meta` since the shared lock, at the top level from older builds. */
	private static serverUrlOf(lock: LockRecord | null | undefined): string | undefined {
		const raw = lock as (LockRecord & { serverUrl?: unknown }) | null | undefined;
		const value = raw?.meta?.serverUrl ?? raw?.serverUrl;
		return typeof value === 'string' ? value : undefined;
	}

	/**
	 * Whether a live (non-stale, parseable) lock at `lockName` is held by *another* window and
	 * `covers` its recorded server URL. Read-only: never creates, breaks or rewrites the file.
	 */
	async isHeldByAnotherWindow(lockName: string | undefined, covers: (lockServerUrl: string | undefined) => boolean): Promise<boolean> {
		const ctx = this.context;
		if (!ctx) { return false; }
		const lock = await readFileLock(SyncLock.lockPath(ctx, lockName));
		if (!lock || lock.sessionId === vscode.env.sessionId) { return false; } // missing, corrupt or ours
		if (Date.now() - lock.timestamp > SyncLock.STALE_MS) { return false; }
		return covers(SyncLock.serverUrlOf(lock));
	}

	/**
	 * Release the sync lock, but only if we own it.
	 */
	async release(lockName?: string): Promise<void> {
		const ctx = this.context;
		if (!ctx) { return; }
		await releaseFileLock(SyncLock.lockPath(ctx, lockName), SyncLock.owner());
	}
}
