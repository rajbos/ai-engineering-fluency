/**
 * Decides which worktrees count as "old" for the bulk cleanup on the Worktrees tab: not touched for
 * a number of days and no agent session open in them. It only reads; `worktreeService.ts` runs git
 * and deletes.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getCopilotCliSessionStateDir } from '../../src/adapters/copilotCliAdapter';
import { isProcessAlive } from '../../src/pidFileLock';
import { stripWindowsLongPathPrefix } from '../../src/workspaceGrouping';
import { normalizePathForDedup, resolveClaudeConfigDir } from '../../src/workspaceHelpers';

/** The ages the Worktrees tab offers. The host accepts no other value from the webview. */
export const OLD_WORKTREE_DAYS: readonly number[] = [7, 14, 30, 90];

const DAY_MS = 24 * 60 * 60 * 1000;
/** Session folders read at the same time; a machine can have thousands. */
const READ_CONCURRENCY = 32;

/** The requested age in days, or undefined when it is not one the tab offers. */
export function parseOldWorktreeDays(value: unknown): number | undefined {
	return typeof value === 'number' && OLD_WORKTREE_DAYS.includes(value) ? value : undefined;
}

/** Anything last used before this moment is older than `days`. */
export function oldWorktreeCutoff(days: number, now: number = Date.now()): number {
	return now - days * DAY_MS;
}

/** An agent session that is open now, or that was used after the cutoff. */
export interface WorktreeSessionActivity {
	cwd: string;
	open: boolean;
	lastActiveMs: number;
}

/** Where the sessions are read from; tests pass their own folders. */
export interface SessionActivitySources {
	claudeDir: string;
	copilotSessionStateDir: string;
	isAlive(pid: number): boolean;
}

export function defaultSessionActivitySources(): SessionActivitySources {
	return {
		claudeDir: resolveClaudeConfigDir(process.env) ?? path.join(os.homedir(), '.claude'),
		copilotSessionStateDir: getCopilotCliSessionStateDir(),
		isAlive: isProcessAlive,
	};
}

/** Whether `candidate` is `parent` or lies below it. */
export function isSameOrInside(candidate: string, parent: string): boolean {
	const normalize = (p: string) => normalizePathForDedup(stripWindowsLongPathPrefix(p)).replace(/\/+$/, '');
	const child = normalize(candidate);
	const base = normalize(parent);
	return child === base || child.startsWith(`${base}/`);
}

async function listDirectory(dir: string): Promise<string[]> {
	try { return await fs.promises.readdir(dir); } catch { return []; }
}

async function modifiedMs(file: string): Promise<number> {
	try { return (await fs.promises.stat(file)).mtimeMs; } catch { return 0; }
}

async function forEachConcurrently<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) { await fn(items[next++]); }
	};
	await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
}

/** Claude Code writes `sessions/<pid>.json` for each running session and leaves it behind after a crash. */
async function openClaudeSessions(sources: SessionActivitySources): Promise<WorktreeSessionActivity[]> {
	const dir = path.join(sources.claudeDir, 'sessions');
	const found: WorktreeSessionActivity[] = [];
	await forEachConcurrently((await listDirectory(dir)).filter(name => name.endsWith('.json')), async (name) => {
		try {
			const record = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8')) as { pid?: unknown; cwd?: unknown } | null;
			if (typeof record?.pid === 'number' && typeof record.cwd === 'string' && record.cwd && sources.isAlive(record.pid)) {
				found.push({ cwd: record.cwd, open: true, lastActiveMs: Date.now() });
			}
		} catch { /* a record that is being written or removed */ }
	});
	return found;
}

/** The `cwd:` line of a Copilot session's workspace.yaml. */
async function copilotSessionCwd(sessionDir: string): Promise<string | undefined> {
	try {
		const text = await fs.promises.readFile(path.join(sessionDir, 'workspace.yaml'), 'utf8');
		return /^cwd:[ \t]*(.+?)[ \t]*$/m.exec(text)?.[1].replace(/^(['"])(.*)\1$/, '$2');
	} catch { return undefined; }
}

/** Copilot sessions (CLI and app): `inuse.<pid>.lock` marks one that a process has open. */
async function copilotSessions(sources: SessionActivitySources, cutoffMs: number): Promise<WorktreeSessionActivity[]> {
	const found: WorktreeSessionActivity[] = [];
	await forEachConcurrently(await listDirectory(sources.copilotSessionStateDir), async (id) => {
		const dir = path.join(sources.copilotSessionStateDir, id);
		const open = (await listDirectory(dir)).some((name) => {
			const pid = /^inuse\.(\d+)\.lock$/.exec(name)?.[1];
			return pid !== undefined && sources.isAlive(Number(pid));
		});
		const lastActiveMs = await modifiedMs(path.join(dir, 'events.jsonl'));
		if (!open && lastActiveMs < cutoffMs) { return; }
		const cwd = await copilotSessionCwd(dir);
		if (cwd) { found.push({ cwd, open, lastActiveMs }); }
	});
	return found;
}

/** Every session that is open now or was used after the cutoff. */
export async function collectSessionActivity(cutoffMs: number, sources: SessionActivitySources = defaultSessionActivitySources()): Promise<WorktreeSessionActivity[]> {
	return (await Promise.all([openClaudeSessions(sources), copilotSessions(sources, cutoffMs)])).flat();
}

/** When Claude Code last wrote a transcript for a session started in this folder; 0 when it never did. */
export async function claudeTranscriptActivityMs(folder: string, sources: SessionActivitySources = defaultSessionActivitySources()): Promise<number> {
	const dir = path.join(sources.claudeDir, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
	const times = await Promise.all((await listDirectory(dir)).filter(name => name.endsWith('.jsonl')).map(name => modifiedMs(path.join(dir, name))));
	return Math.max(0, ...times);
}

/** How sessions keep a worktree out of the cleanup: one is open in it, one used it recently, or neither. */
export function sessionUseOfWorktree(worktreePath: string, sessions: readonly WorktreeSessionActivity[], cutoffMs: number): 'open' | 'recent' | undefined {
	const inside = sessions.filter(s => isSameOrInside(s.cwd, worktreePath));
	if (inside.some(s => s.open)) { return 'open'; }
	return inside.some(s => s.lastActiveMs >= cutoffMs) ? 'recent' : undefined;
}

/** The changed and untracked paths in `git status --porcelain=v2 -z` output, relative to the worktree. */
export function parseStatusPaths(output: string): string[] {
	const paths: string[] = [];
	const entries = output.split('\0');
	// Space-separated fields before the path, per entry type.
	const fieldsBeforePath: Record<string, number> = { '1': 8, '2': 9, 'u': 10, '?': 1 };
	for (let i = 0; i < entries.length; i++) {
		const type = entries[i][0];
		const fields = fieldsBeforePath[type];
		if (fields === undefined) { continue; }
		paths.push(entries[i].split(' ').slice(fields).join(' '));
		if (type === '2') { i++; } // a rename is followed by its original path
	}
	return paths;
}

/** One entry of `git worktree list --porcelain`. */
export interface RegisteredWorktree {
	path: string;
	/** The lock reason ('' when none was given); undefined when it is not locked. */
	lockReason?: string;
}

export function parseWorktreeList(output: string): RegisteredWorktree[] {
	const result: RegisteredWorktree[] = [];
	for (const line of output.split(/\r?\n/)) {
		if (line.startsWith('worktree ')) { result.push({ path: line.slice('worktree '.length) }); }
		else if (/^locked( |$)/.test(line) && result.length > 0) { result[result.length - 1].lockReason = line.slice('locked '.length); }
	}
	return result;
}

/**
 * Whether a lock was left behind by a Claude agent that no longer runs. Claude locks an agent's
 * worktree with "claude agent <name> (pid <n>)", and the lock stays when the process dies. Any other
 * lock was set by someone on purpose and is respected.
 */
export function isAbandonedAgentLock(text: string, isAlive: (pid: number) => boolean = isProcessAlive): boolean {
	const pid = /\bclaude agent \S+ \(pid (\d+)\b/.exec(text)?.[1];
	return pid !== undefined && !isAlive(Number(pid));
}
