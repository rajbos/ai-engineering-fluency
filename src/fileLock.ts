/**
 * Editor-neutral advisory file lock (a lease), shared by every host.
 *
 * The lock is a small JSON file created atomically with `wx` (O_EXCL / CREATE_NEW), so exactly one
 * contender wins the create. The holder is identified by an injected {@link LockOwner} (the VS Code
 * window's `vscode.env.sessionId`, the desktop app's per-process id, a test's fixed string), never
 * by a module-level global, so this file has no host dependency and several owners can coexist in
 * one process (which is how the tests race two "hosts").
 *
 * A lock that is held is broken (taken over) when any of these is true:
 *
 * - **Dead owner** — the recorded pid no longer exists, or, on Windows, it was recycled by a
 *   process that is clearly not one of our hosts (see {@link defaultIsOwnerAlive}).
 * - **Silent owner** — the heartbeat `timestamp` is older than `staleMs` (default 5 minutes): the
 *   process is frozen, suspended, or crashed in a way the pid check cannot see.
 * - **Stuck owner** — the holder declared a `stallMs` and its `progressAt` is older than that. The
 *   heartbeat alone only proves the process (its timer) is alive, not that the work the lock
 *   protects is progressing: a parse wedged on an await that never settles keeps renewing the
 *   timestamp forever. Holders that report progress via {@link renewFileLock}'s `progress` flag let
 *   peers tell "busy" from "hung".
 * - **Overlong hold** — the holder declared a `maxHoldMs` and `acquiredAt` is older than that: a
 *   hard backstop for work that cannot report fine-grained progress.
 * - **Corrupt** — the content cannot be parsed (e.g. the owner died between the atomic create and
 *   the write) and the file has not changed for {@link CORRUPT_LOCK_GRACE_MS}. Without breaking it
 *   every future acquire would fail forever. A *recently* modified unparseable file is instead a lock
 *   whose winner is between the create and the write, so it counts as held.
 *
 * The `sessionId` / `pid` / `timestamp` field names are kept from the original VS Code-only lock so
 * a newer host and an older extension build still understand each other's lock files; the extra
 * fields are optional and ignored by older readers.
 *
 * Renew and release are owner-only: they read the file first and do nothing unless it still names
 * this owner, so a holder that was taken over can never delete or overwrite its successor's lock.
 * (The read-then-write in renew is not atomic; the window is a few microseconds and the worst case
 * is one heartbeat re-stamping a lock that was broken in that instant, which the next contender's
 * staleness check resolves.) The renew write itself is atomic (temp file + rename), so a peer never
 * reads a half-written heartbeat and mistakes a live lock for a corrupt one.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { trustedExecutable } from './utils/trustedExecutable';

/** Who holds (or wants) a lock. */
export interface LockOwner {
	/** Unique per holder (per window / per process). Stored as `sessionId` in the file. */
	id: string;
	/** OS process id of the holder, used for the dead-owner check. */
	pid: number;
	/** Human-readable host label (e.g. `vscode-insiders`, `desktop`); diagnostics only. */
	host?: string;
}

/** On-disk lock content. Every field except `timestamp` is optional for backward compatibility. */
export interface LockRecord {
	sessionId?: unknown;
	pid?: unknown;
	/** Last heartbeat (ms since epoch). */
	timestamp: number;
	/** When the current holder acquired the lock. */
	acquiredAt?: number;
	/** Last time the holder reported progress on the protected work. */
	progressAt?: number;
	/** Holder-declared progress deadline; see the module doc comment. */
	stallMs?: number;
	/** Holder-declared hard cap on how long it may hold the lock. */
	maxHoldMs?: number;
	host?: string;
	/** Free-form, holder-defined extras (e.g. what it is publishing). Never interpreted here. */
	meta?: Record<string, unknown>;
}

export interface FileLockOptions {
	/** Heartbeat silence after which a lock is stale. Default 5 minutes. */
	staleMs?: number;
	/** Progress deadline to record when acquiring. Omitted = no stall detection for this lock. */
	stallMs?: number;
	/** Hard hold cap to record when acquiring. Omitted = no cap. */
	maxHoldMs?: number;
	/** Extra metadata to record when acquiring. */
	meta?: Record<string, unknown>;
	/** Clock, injectable for tests. */
	now?: () => number;
	/**
	 * Owner liveness check, injectable for tests. Defaults to {@link defaultIsOwnerAlive}. May be
	 * asynchronous: the default one is on Windows, so a contended lock never blocks the event loop.
	 */
	isOwnerAlive?: (pid: unknown) => boolean | Promise<boolean>;
	/** Diagnostic log sink. */
	log?: (message: string) => void;
	/** Sink for unexpected I/O errors while acquiring. Defaults to `log`. */
	warn?: (message: string) => void;
}

export const DEFAULT_LOCK_STALE_MS = 5 * 60 * 1000;

/** Why a held lock may be taken over, or `undefined` when it is live. */
export type LockBreakReason = 'corrupt' | 'dead-owner' | 'heartbeat-stale' | 'stalled' | 'max-hold-exceeded';

/** Parse lock content; `undefined` for anything that is not a usable record. */
export function parseLockRecord(content: string): LockRecord | undefined {
	try {
		const lock = JSON.parse(content);
		if (!lock || typeof lock !== 'object' || typeof lock.timestamp !== 'number') { return undefined; }
		return lock as LockRecord;
	} catch {
		return undefined;
	}
}

/** Read a lock file. `undefined` when missing; `null` when present but corrupt. */
export async function readFileLock(lockPath: string): Promise<LockRecord | null | undefined> {
	let content: string;
	try {
		content = await fs.promises.readFile(lockPath, 'utf-8');
	} catch {
		return undefined;
	}
	return parseLockRecord(content) ?? null;
}

/**
 * Decide whether a held lock can be broken. Pure apart from the liveness probe, so the takeover
 * rules can be tested directly.
 */
export async function evaluateLock(record: LockRecord | null, options: FileLockOptions = {}): Promise<LockBreakReason | undefined> {
	if (!record) { return 'corrupt'; }
	const isOwnerAlive = options.isOwnerAlive ?? defaultIsOwnerAlive;
	if (!(await isOwnerAlive(record.pid))) { return 'dead-owner'; }
	// Read the clock after the (possibly slow) liveness probe, so the staleness checks use "now".
	const now = (options.now ?? Date.now)();
	if (now - record.timestamp > (options.staleMs ?? DEFAULT_LOCK_STALE_MS)) { return 'heartbeat-stale'; }
	return evaluateHolderLimits(record, now);
}

/** The holder-declared progress deadline and hold cap; legacy records declare neither. */
function evaluateHolderLimits(record: LockRecord, now: number): LockBreakReason | undefined {
	const acquiredAt = typeof record.acquiredAt === 'number' ? record.acquiredAt : undefined;
	if (typeof record.stallMs === 'number') {
		const lastProgress = typeof record.progressAt === 'number' ? record.progressAt : (acquiredAt ?? record.timestamp);
		if (now - lastProgress > record.stallMs) { return 'stalled'; }
	}
	if (typeof record.maxHoldMs === 'number' && acquiredAt !== undefined && now - acquiredAt > record.maxHoldMs) {
		return 'max-hold-exceeded';
	}
	return undefined;
}

function buildRecord(owner: LockOwner, options: FileLockOptions): LockRecord {
	const now = (options.now ?? Date.now)();
	const record: LockRecord = { sessionId: owner.id, pid: owner.pid, timestamp: now, acquiredAt: now, progressAt: now };
	if (owner.host !== undefined) { record.host = owner.host; }
	if (options.stallMs !== undefined) { record.stallMs = options.stallMs; }
	if (options.maxHoldMs !== undefined) { record.maxHoldMs = options.maxHoldMs; }
	if (options.meta !== undefined) { record.meta = options.meta; }
	return record;
}

/** Outcome of a single acquire attempt; see {@link tryAcquireFileLock}. */
export type LockAttempt =
	/** This owner now holds the lock. */
	| 'acquired'
	/** A live holder has it (or another contender is breaking it right now): worth retrying. */
	| 'held'
	/** The lock cannot be taken at all (EACCES, ENOTDIR, EPERM, read-only disk, …): retrying won't help. */
	| 'unavailable';

type CreateResult = 'created' | 'exists' | 'failed';

/** Atomic create; reports an existing file apart from any other failure. */
async function createLockFile(lockPath: string, owner: LockOwner, options: FileLockOptions, onError: (err: unknown) => void): Promise<CreateResult> {
	try {
		await fs.promises.writeFile(lockPath, JSON.stringify(buildRecord(owner, options)), { flag: 'wx' });
		return 'created';
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') { return 'exists'; }
		onError(err);
		return 'failed';
	}
}

const BREAK_MESSAGES: Record<LockBreakReason, string> = {
	'corrupt': 'unparseable content',
	'dead-owner': 'owner process no longer running',
	'heartbeat-stale': 'heartbeat stale',
	'stalled': 'holder alive but made no progress',
	'max-hold-exceeded': 'holder exceeded its maximum hold time',
};

/**
 * Try to take the lock. Returns true when this owner now holds it, false when a live holder has it
 * or the file system refused. Use {@link tryAcquireFileLock} to tell those two apart.
 */
export async function acquireFileLock(lockPath: string, owner: LockOwner, options: FileLockOptions = {}): Promise<boolean> {
	return (await tryAcquireFileLock(lockPath, owner, options)) === 'acquired';
}

/**
 * Try to take the lock once. Breaks a dead, stale, stuck or corrupt lock and then competes for the
 * fresh create like any other contender, so two hosts breaking the same stale lock at once still
 * produce exactly one winner. Reports `'unavailable'` (after one warning) when the lock directory or
 * file cannot be created at all, so a caller that would otherwise poll can give up immediately.
 */
export async function tryAcquireFileLock(lockPath: string, owner: LockOwner, options: FileLockOptions = {}): Promise<LockAttempt> {
	const log = options.log ?? (() => { /* silent */ });
	const onError = (err: unknown) => {
		const message = err instanceof Error ? err.message : String(err);
		(options.warn ?? log)(`Unexpected error acquiring lock ${path.basename(lockPath)}: ${message}`);
	};
	try {
		await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
	} catch (err: unknown) {
		onError(err);
		return 'unavailable';
	}
	const created = await createLockFile(lockPath, owner, options, onError);
	if (created !== 'exists') { return created === 'created' ? 'acquired' : 'unavailable'; }
	const record = await readFileLock(lockPath);
	if (record === undefined) {
		// Released between our create attempt and the read: one more try, no loop.
		return toAttempt(await createLockFile(lockPath, owner, options, onError));
	}
	if (!(await judgeLock(lockPath, record, options))) { return 'held'; }
	return breakAndAcquire(lockPath, owner, options, log, onError);
}

function toAttempt(result: CreateResult): LockAttempt {
	if (result === 'created') { return 'acquired'; }
	return result === 'exists' ? 'held' : 'unavailable';
}

/**
 * How long unparseable lock content is presumed to be a write in progress. The `wx` create and the
 * write of the content are two steps, so a peer can read the new lock while it is still empty. The
 * gap is normally well under a millisecond; this is generous for a machine that is thrashing.
 */
const CORRUPT_LOCK_GRACE_MS = 30 * 1000;

/** {@link evaluateLock} for a lock file on disk, which is not corrupt while it may still be being written. */
async function judgeLock(lockPath: string, record: LockRecord | null, options: FileLockOptions): Promise<LockBreakReason | undefined> {
	const reason = await evaluateLock(record, options);
	if (reason !== 'corrupt') { return reason; }
	try {
		// Real clock, not `options.now`: it is compared against a file system timestamp. Absolute, so
		// an mtime in the future (clock change) cannot keep a corrupt lock alive indefinitely.
		const { mtimeMs } = await fs.promises.stat(lockPath);
		return Math.abs(Date.now() - mtimeMs) > CORRUPT_LOCK_GRACE_MS ? reason : undefined;
	} catch {
		return undefined; // Gone (released or broken meanwhile): nothing left to break.
	}
}

/** A break mutex older than this belongs to a contender that died mid-break. */
const BREAK_MUTEX_STALE_MS = 30 * 1000;

/**
 * Break a lock judged breakable and take it, under a short-lived `<lock>.break` mutex. Without the
 * mutex two contenders that both read the same stale record could each delete and recreate the
 * lock, the second deleting the first's brand-new lock, and both would report success. Under the
 * mutex the lock is re-read and re-judged, so a contender that arrives after another already broke
 * it sees the fresh lock and backs off.
 */
async function breakAndAcquire(
	lockPath: string, owner: LockOwner, options: FileLockOptions, log: (m: string) => void, onError: (err: unknown) => void,
): Promise<LockAttempt> {
	const mutexPath = `${lockPath}.break`;
	try {
		await fs.promises.writeFile(mutexPath, JSON.stringify({ sessionId: owner.id, pid: owner.pid, timestamp: (options.now ?? Date.now)() }), { flag: 'wx' });
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') { onError(err); return 'unavailable'; }
		// Another contender is breaking it right now (or died doing so: clear that for the next try).
		try {
			const stat = await fs.promises.stat(mutexPath);
			if (Date.now() - stat.mtimeMs > BREAK_MUTEX_STALE_MS) { await fs.promises.unlink(mutexPath); }
		} catch { /* gone already */ }
		return 'held';
	}
	try {
		const record = await readFileLock(lockPath);
		if (record !== undefined) {
			const reason = await judgeLock(lockPath, record, options);
			if (!reason) { return 'held'; }
			log(`Breaking lock ${path.basename(lockPath)} (${BREAK_MESSAGES[reason]}${record?.host ? `, held by ${record.host}` : ''})`);
			try { await fs.promises.unlink(lockPath); } catch { /* removed by its owner meanwhile */ }
		}
		return toAttempt(await createLockFile(lockPath, owner, options, onError));
	} finally {
		try { await fs.promises.unlink(mutexPath); } catch { /* already gone */ }
	}
}

/**
 * Heartbeat: re-stamp `timestamp`, and `progressAt` when `progress` is true. Only touches a lock
 * this owner still holds. Returns whether this owner still holds the lock afterwards.
 */
export async function renewFileLock(
	lockPath: string,
	owner: LockOwner,
	renew: { progress?: boolean } = {},
	options: Pick<FileLockOptions, 'now'> = {},
): Promise<boolean> {
	const record = await readFileLock(lockPath);
	if (!record || record.sessionId !== owner.id) { return false; }
	const now = (options.now ?? Date.now)();
	const next: LockRecord = { ...record, pid: owner.pid, timestamp: now };
	if (renew.progress) { next.progressAt = now; }
	if (await replaceFileAtomically(lockPath, JSON.stringify(next))) { return true; }
	// The write failed (e.g. a peer kept the file open through every retry). That costs one beat, not
	// the lock: report ownership from what is on disk, so the caller does not wrongly conclude it was
	// taken over.
	return (await readFileLock(lockPath))?.sessionId === owner.id;
}

/** Rename attempts before giving up; Windows refuses a replace while a reader has the target open. */
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 10;

/**
 * Replace `filePath` with `content` so a concurrent reader sees either the old or the new content,
 * never an empty or partial file: write a uniquely named sibling temp file, then rename it over the
 * target. An in-place `writeFile` truncates first, and a peer that read the lock in that instant
 * would judge it corrupt and break a live lock. On Windows the rename fails with EPERM/EBUSY/EACCES
 * while another process has the target open, so it is retried briefly. Returns false (and removes
 * the temp file) when the replace could not be done.
 */
async function replaceFileAtomically(filePath: string, content: string): Promise<boolean> {
	const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		await fs.promises.writeFile(tempPath, content, { flag: 'wx' });
		for (let attempt = 1; ; attempt++) {
			try {
				await fs.promises.rename(tempPath, filePath);
				return true;
			} catch (err: unknown) {
				const code = (err as NodeJS.ErrnoException)?.code;
				const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
				if (!transient || attempt >= RENAME_ATTEMPTS) { throw err; }
				await new Promise(resolve => setTimeout(resolve, RENAME_RETRY_MS));
			}
		}
	} catch {
		try { await fs.promises.unlink(tempPath); } catch { /* never created, or already renamed */ }
		return false;
	}
}

/** Delete the lock, but only when this owner holds it. */
export async function releaseFileLock(lockPath: string, owner: LockOwner): Promise<void> {
	const record = await readFileLock(lockPath);
	if (!record || record.sessionId !== owner.id) { return; }
	try { await fs.promises.unlink(lockPath); } catch { /* already gone */ }
}

/** Image names of processes that can hold our locks: VS Code forks, Electron, the desktop app. */
const HOST_IMAGE_PATTERN = /code|codium|electron|windsurf|cursor|kiro|antigravity|vibe|tray|fluency/;

/** Runs `tasklist` for one pid and resolves with its CSV output; rejects on any failure or timeout. */
export type TasklistRunner = (pid: number) => Promise<string>;

/** Host services behind {@link defaultIsOwnerAlive}, injectable so every branch is testable on any OS. */
export interface OwnerAliveDeps {
	platform?: NodeJS.Platform;
	/** `process.kill(pid, 0)`: throws ESRCH when the pid does not exist. */
	kill?: (pid: number, signal: number) => void;
	/** This process's pid, which always counts as alive. */
	selfPid?: number;
	runTasklist?: TasklistRunner;
	/**
	 * Remembered "this pid is one of our hosts" verdicts (pid → expiry, ms since epoch). Defaults to a
	 * module-wide map when the real `tasklist` runs; tests that inject a runner get none unless they
	 * pass one, so verdicts never leak between them.
	 */
	hostVerdicts?: Map<number, number>;
	/** Clock for {@link hostVerdicts}, injectable for tests. */
	now?: () => number;
}

/**
 * How long a confirmed "the holder is one of our hosts" verdict is reused. Starting `tasklist` blocks
 * the event loop even through the async API: on Windows the process creation itself runs on the
 * calling thread (measured ~300 ms per spawn on a busy machine), and a window waiting for the parse
 * lock checks the holder every few seconds. Reusing the verdict turns that into one spawn a minute.
 * The cost is bounded: if the holder dies and Windows hands its pid to an unrelated process within
 * this window, the lock is broken up to this much later than it could have been (the pid-gone check
 * still runs every time, and the heartbeat timeout is far longer anyway).
 */
export const HOST_VERDICT_TTL_MS = 60 * 1000;

const sharedHostVerdicts = new Map<number, number>();

/** How long the Windows image-name check may take before the owner is presumed alive. */
const TASKLIST_TIMEOUT_MS = 5000;

/**
 * Asynchronous on purpose: on the extension host a synchronous `tasklist` freezes every extension in
 * the window for as long as it runs (up to the timeout) whenever two windows contend for a lock.
 */
const defaultRunTasklist: TasklistRunner = pid => new Promise((resolve, reject) => {
	execFile(
		trustedExecutable('tasklist'),
		['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
		{ encoding: 'utf-8', timeout: TASKLIST_TIMEOUT_MS, windowsHide: true },
		(err, stdout) => { if (err) { reject(err); } else { resolve(stdout); } },
	);
});

/**
 * Default owner liveness probe. A pid that is gone is dead. A live pid is not enough on its own on
 * Windows, which recycles pids aggressively: after a reboot or crash a stale lock can look "owned"
 * by an unrelated new process. There, a live pid only counts when it is this process or its image
 * is one of our host processes. Any probe failure (including a `tasklist` timeout) assumes alive,
 * so a lock in genuine use is never broken by a flaky check (the heartbeat timeout still applies).
 */
export async function defaultIsOwnerAlive(pid: unknown, deps: OwnerAliveDeps = {}): Promise<boolean> {
	if (typeof pid !== 'number') { return true; }
	try {
		(deps.kill ?? process.kill)(pid, 0);
	} catch (killErr: unknown) {
		if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') { return false; }
		return true; // EPERM: exists, owned by another user
	}
	if ((deps.platform ?? process.platform) !== 'win32' || pid === (deps.selfPid ?? process.pid)) { return true; }
	return isWindowsHostOwner(pid, deps);
}

/** Windows: is the live `pid` one of our host processes? Reuses a recent "yes" (see {@link HOST_VERDICT_TTL_MS}). */
async function isWindowsHostOwner(pid: number, deps: OwnerAliveDeps): Promise<boolean> {
	const verdicts = deps.hostVerdicts ?? (deps.runTasklist ? undefined : sharedHostVerdicts);
	const now = (deps.now ?? Date.now)();
	if ((verdicts?.get(pid) ?? 0) > now) { return true; }
	const image = await windowsImageOf(pid, deps.runTasklist ?? defaultRunTasklist);
	if (image === undefined) { return true; } // probe failed: presume alive, and ask again next time
	const isHost = image !== null && HOST_IMAGE_PATTERN.test(image);
	if (verdicts) { rememberHostVerdict(verdicts, pid, isHost, now); }
	return isHost;
}

/** Record (or drop) a pid's verdict, pruning expired entries so the map stays small. */
function rememberHostVerdict(verdicts: Map<number, number>, pid: number, isHost: boolean, now: number): void {
	for (const [knownPid, expiresAt] of verdicts) { if (expiresAt <= now) { verdicts.delete(knownPid); } }
	if (isHost) { verdicts.set(pid, now + HOST_VERDICT_TTL_MS); } else { verdicts.delete(pid); }
}

/** Lower-cased image name of a running pid; `null` when no such task; `undefined` when the probe failed. */
async function windowsImageOf(pid: number, runTasklist: TasklistRunner): Promise<string | null | undefined> {
	let out: string;
	try {
		out = await runTasklist(pid);
	} catch {
		return undefined;
	}
	// No match → "INFO: No tasks are running which match the specified criteria."
	if (!out.startsWith('"')) { return null; }
	return (out.split('","')[0] ?? '').replace(/^"/, '').toLowerCase();
}
