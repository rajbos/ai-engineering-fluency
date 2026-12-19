/**
 * Claude Code "projects": a Claude desktop app session that starts other sessions.
 *
 * In the Code tab of the Claude desktop app a session can start linked **side sessions**. The
 * starting session keeps coordinating them (it is told when each one finishes) and often lives
 * for days; each side session is an ordinary Claude Code session with its own transcript. The app
 * records the link in its per-session metadata, not in the transcripts:
 *
 *   <config>/claude-code-sessions/<account>/<machine>/local_<id>.json
 *     { sessionId: "local_<id>", cliSessionId: "<uuid>", title, createdAt, lastActivityAt,
 *       isArchived, cwd, spawnedFrom?: { sessionId: "local_<parent id>", ... } }
 *
 * `cliSessionId` names the transcript (`~/.claude/projects/<cwd with non-alphanumerics as '-'>/<uuid>.jsonl`).
 * A session that started at least one side session is treated as a project **coordinator**, every
 * session it (or one of its side sessions) started as a **child** of that root coordinator — the
 * same shape as a GitHub Copilot app Project (`copilotProjects.ts`), so the hosts slice these
 * sessions per period and link the latest child with the same shared helpers. Sessions that
 * neither started nor were started by another session are not part of any project and stay
 * exactly as they were.
 *
 * Scheduled tasks are not projects: every scheduled run is its own session, read by
 * `scheduledTaskSources.ts`.
 *
 * Read-only, best effort: anything missing or unparseable is skipped.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLAUDE_DESKTOP_SESSION_DIR_NAMES, claudeDesktopConfigDirs } from './claudedesktop';
import { extractCopilotCliSessionId } from './copilotCliOtel';
import { resolveClaudeConfigDir } from './workspaceHelpers';
import type { AnalysedProjectSession } from './copilotProjectInsights';
import type { CopilotProjectChild, CopilotProjectMembership, CopilotProjectRecord } from './types';
import { mapLimited } from './utils/mapLimited';

/** Fallback display name for a coordinator session the app has not titled yet. */
export const UNTITLED_CLAUDE_PROJECT_NAME = 'Claude Code project';

/** The fields of one Claude desktop session-metadata file this module reads. */
export interface ClaudeDesktopSessionRecord {
	/** The app's own id (`local_<uuid>`), which `spawnedFrom.sessionId` refers to. */
	sessionId: string;
	/**
	 * Transcript UUIDs of the session, primary first: `lastAssistantCliSessionId` (the transcript the
	 * latest reply went to), then `cliSessionId` when it differs. Every id maps to the membership.
	 */
	cliSessionIds: string[];
	title: string | null;
	/** ISO timestamps. */
	createdAt: string | null;
	lastActivity: string | null;
	archived: boolean;
	cwd: string | null;
	/** `spawnedFrom.sessionId`: the session that started this one as a side session. */
	parentSessionId: string | null;
}

/** Claude Code projects: memberships by transcript UUID and one record per coordinator. */
export interface ClaudeCodeProjects {
	memberships: Map<string, CopilotProjectMembership>;
	/** Coordinators with their children newest first; the token fields are 0 (the app keeps none). */
	records: CopilotProjectRecord[];
	/** Transcript path of each project session (coordinator and children) by UUID, where the record names its working folder. */
	childFiles: Map<string, string>;
}

/** Where Claude Code keeps its transcripts: `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
function defaultClaudeHome(): string {
	return resolveClaudeConfigDir(process.env) ?? path.join(os.homedir(), '.claude');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function isoFrom(value: unknown): string | null {
	if ((typeof value !== 'number' || !(value > 0)) && typeof value !== 'string') { return null; }
	// A finite number can still lie outside the Date range, where toISOString() throws.
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** One session-metadata file's text as a record, or null when it is not one. */
export function parseClaudeDesktopSessionRecord(text: string): ClaudeDesktopSessionRecord | null {
	let raw: Record<string, unknown>;
	try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return null; }
	if (!raw || typeof raw !== 'object') { return null; }
	const sessionId = str(raw.sessionId);
	if (!sessionId) { return null; }
	const cliSessionIds = [...new Set([str(raw.lastAssistantCliSessionId), str(raw.cliSessionId)]
		.filter((id): id is string => !!id && UUID_RE.test(id))
		.map(id => id.toLowerCase()))];
	const spawnedFrom = raw.spawnedFrom as Record<string, unknown> | null | undefined;
	return {
		sessionId,
		cliSessionIds,
		title: str(raw.title)?.trim() || null,
		createdAt: isoFrom(raw.createdAt),
		lastActivity: isoFrom(raw.lastActivityAt) ?? isoFrom(raw.createdAt),
		archived: raw.isArchived === true,
		cwd: str(raw.cwd),
		parentSessionId: spawnedFrom && typeof spawnedFrom === 'object' ? str(spawnedFrom.sessionId) : null,
	};
}

/** The topmost known ancestor of a session (itself when it has no known parent), or null in a parent cycle. */
function rootOf(id: string, byId: ReadonlyMap<string, ClaudeDesktopSessionRecord>): string | null {
	let current = id;
	const seen = new Set<string>([current]);
	for (;;) {
		const parent = byId.get(current)?.parentSessionId;
		// A parent whose metadata is gone (deleted session) ends the chain: the project is unknown above it.
		if (!parent || !byId.has(parent)) { return current; }
		if (seen.has(parent)) { return null; }
		seen.add(parent);
		current = parent;
	}
}

function compareNewestFirst(a: { lastActivity: string | null }, b: { lastActivity: string | null }): number {
	return (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '');
}

/**
 * Where Claude Code keeps a session's transcript: `<claude home>/projects/<cwd>/<uuid>.jsonl`, the
 * folder name being the working folder with every character outside `[A-Za-z0-9]` replaced by `-`.
 */
export function claudeCodeTranscriptPath(cwd: string, cliSessionId: string, claudeHome: string = defaultClaudeHome()): string {
	return path.join(claudeHome, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${cliSessionId}.jsonl`);
}

/** Each root session id with the sessions below it (side sessions, and theirs). */
function childrenByRootId(records: readonly ClaudeDesktopSessionRecord[], byId: ReadonlyMap<string, ClaudeDesktopSessionRecord>): Map<string, ClaudeDesktopSessionRecord[]> {
	const childrenByRoot = new Map<string, ClaudeDesktopSessionRecord[]>();
	for (const record of records) {
		if (!record.parentSessionId || !byId.has(record.parentSessionId)) { continue; }
		const root = rootOf(record.sessionId, byId);
		if (!root || root === record.sessionId) { continue; } // a parent cycle: no root to hang it under
		childrenByRoot.set(root, [...(childrenByRoot.get(root) ?? []), record]);
	}
	return childrenByRoot;
}

/** Add one project (a root session and the sessions below it) to `result`. */
function addProject(result: ClaudeCodeProjects, root: ClaudeDesktopSessionRecord, children: readonly ClaudeDesktopSessionRecord[], claudeHome: string): void {
	const coordinatorUuid = root.cliSessionIds[0];
	if (!coordinatorUuid) { return; } // no transcript to slice or link to
	const name = root.title || UNTITLED_CLAUDE_PROJECT_NAME;
	const member = (role: CopilotProjectMembership['role']): CopilotProjectMembership => ({ role, projectSessionId: coordinatorUuid, projectName: name, source: 'claude-code' });
	for (const uuid of root.cliSessionIds) { result.memberships.set(uuid, member('coordinator')); }
	if (root.cwd) { result.childFiles.set(coordinatorUuid, claudeCodeTranscriptPath(root.cwd, coordinatorUuid, claudeHome)); }
	const projectChildren: CopilotProjectChild[] = [];
	for (const child of [...children].sort(compareNewestFirst)) {
		const childUuid = child.cliSessionIds[0];
		if (!childUuid) { continue; }
		for (const uuid of child.cliSessionIds.filter(id => !result.memberships.has(id))) { result.memberships.set(uuid, member('child')); }
		projectChildren.push({ sessionId: childUuid, title: child.title, sessionType: null, createdAt: child.createdAt, lastActivity: child.lastActivity, archived: child.archived });
		if (child.cwd) { result.childFiles.set(childUuid, claudeCodeTranscriptPath(child.cwd, childUuid, claudeHome)); }
	}
	result.records.push({
		sessionId: coordinatorUuid,
		name,
		createdAt: root.createdAt,
		lastActivity: root.lastActivity ?? projectChildren[0]?.lastActivity ?? null,
		archived: root.archived,
		running: false,
		onboardingState: null,
		inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0,
		handoffs: 0,
		activeSubscriptions: 0,
		children: projectChildren,
	});
}

/**
 * Projects from session-metadata records: each session that started side sessions becomes a
 * coordinator, and every session below it a child of that root. Pure, for tests.
 */
export function buildClaudeCodeProjects(
	records: readonly ClaudeDesktopSessionRecord[],
	claudeHome: string = defaultClaudeHome(),
): ClaudeCodeProjects {
	const byId = new Map(records.map(r => [r.sessionId, r] as const));
	const result: ClaudeCodeProjects = { memberships: new Map(), records: [], childFiles: new Map() };
	for (const [rootId, children] of childrenByRootId(records, byId)) {
		addProject(result, byId.get(rootId)!, children, claudeHome);
	}
	result.records.sort(compareNewestFirst);
	return result;
}

async function subdirs(dir: string): Promise<string[]> {
	try {
		return (await fs.promises.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
	} catch {
		return [];
	}
}

/** Every `<account>/<machine>` folder of the desktop app's session metadata. */
async function sessionMetadataFolders(configDirs: readonly string[]): Promise<string[]> {
	const folders: string[] = [];
	for (const configDir of configDirs) {
		for (const name of CLAUDE_DESKTOP_SESSION_DIR_NAMES) {
			for (const account of await subdirs(path.join(configDir, name))) {
				folders.push(...await subdirs(account));
			}
		}
	}
	return folders;
}

/** Each `local_<id>.json` in a folder, by the session id it holds (the file is named after it). */
async function sessionMetadataFiles(folder: string): Promise<[string, string][]> {
	try {
		return (await fs.promises.readdir(folder))
			.filter(n => n.startsWith('local_') && n.endsWith('.json'))
			.map(n => [n.slice(0, -'.json'.length), path.join(folder, n)]);
	} catch {
		return [];
	}
}

const readTextOrNull = async (file: string): Promise<string | null> => {
	try { return await fs.promises.readFile(file, 'utf8'); } catch { return null; }
};

/** Every session-metadata record in a parent/child link under the given Claude desktop config dirs. */
export async function readClaudeDesktopSessionRecords(configDirs: readonly string[] = claudeDesktopConfigDirs()): Promise<ClaudeDesktopSessionRecord[]> {
	const files = new Map<string, string>();
	for (const folder of await sessionMetadataFolders(configDirs)) {
		// Folders come newest location first: the first copy of a session wins over a legacy one.
		for (const [id, file] of await sessionMetadataFiles(folder)) { if (!files.has(id)) { files.set(id, file); } }
	}
	const texts = await mapLimited([...files.values()], 16, readTextOrNull);
	// Only side sessions carry "spawnedFrom": everything else is skipped before parsing.
	const records = texts
		.filter((t): t is string => !!t && t.includes('"spawnedFrom"'))
		.map(parseClaudeDesktopSessionRecord)
		.filter((r): r is ClaudeDesktopSessionRecord => r !== null);
	// Their parents are read by file name; a parent that is itself a side session is already in.
	const have = new Set(records.map(r => r.sessionId));
	const parentFiles = [...new Set(records.map(r => r.parentSessionId))]
		.filter((id): id is string => !!id && !have.has(id) && files.has(id))
		.map(id => files.get(id)!);
	for (const text of await mapLimited(parentFiles, 16, readTextOrNull)) {
		const record = text ? parseClaudeDesktopSessionRecord(text) : null;
		if (record && !have.has(record.sessionId)) { records.push(record); have.add(record.sessionId); }
	}
	return records;
}

/** Claude Code projects on this machine; empty when the desktop app is not installed. */
export async function loadClaudeCodeProjects(
	configDirs: readonly string[] = claudeDesktopConfigDirs(),
	claudeHome: string = defaultClaudeHome(),
): Promise<ClaudeCodeProjects> {
	try {
		return buildClaudeCodeProjects(await readClaudeDesktopSessionRecords(configDirs), claudeHome);
	} catch {
		return { memberships: new Map(), records: [], childFiles: new Map() };
	}
}

/**
 * The transcript UUID of a top-level Claude Code session file
 * (`.../projects/<folder>/<uuid>.jsonl`), or null. Sub-agent transcripts nested under
 * `<uuid>/subagents/` belong to their session and are not sessions of a project themselves.
 */
export function extractClaudeCodeSessionId(sessionFile: string): string | null {
	const parts = sessionFile.split(/[\\/]/);
	// The `projects/<folder>/<uuid>.jsonl` shape alone excludes nested `<uuid>/subagents/` transcripts.
	if (parts.length < 3) { return null; }
	if (parts[parts.length - 3] !== 'projects') { return null; }
	const base = parts[parts.length - 1];
	if (!base.toLowerCase().endsWith('.jsonl')) { return null; }
	const uuid = base.slice(0, -'.jsonl'.length);
	return UUID_RE.test(uuid) ? uuid.toLowerCase() : null;
}

/** The id a session file is known by in project memberships: Copilot CLI or Claude Code UUID. */
export function projectSessionUuid(sessionFile: string): string | null {
	return extractCopilotCliSessionId(sessionFile) ?? extractClaudeCodeSessionId(sessionFile);
}

/**
 * Children's transcripts for the Latest link, limited to those that exist and were not analysed
 * (analysed ones link through `sessionsById`). Mirrors `resolveLatestChildFiles` for Copilot.
 */
export async function resolveClaudeLatestChildFiles(
	projects: Pick<ClaudeCodeProjects, 'records' | 'childFiles'>,
	sessionsById: ReadonlyMap<string, AnalysedProjectSession>,
): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	await Promise.all(projects.records.map(async record => {
		const child = record.children[0];
		if (!child || sessionsById.has(child.sessionId)) { return; }
		const file = projects.childFiles.get(child.sessionId);
		if (!file) { return; }
		try {
			await fs.promises.access(file);
			files.set(child.sessionId, file);
		} catch { /* transcript gone */ }
	}));
	return files;
}

/**
 * Cached access for hosts that refresh often: the app keeps one small metadata file per session,
 * so the projects are read at most once per `ttlMs`.
 */
export class ClaudeCodeProjectsAccess {
	private cached?: { at: number; value: Promise<ClaudeCodeProjects> };

	constructor(
		private readonly getConfigDirs: () => readonly string[] = claudeDesktopConfigDirs,
		private readonly ttlMs = 60_000,
		private readonly claudeHome: string = defaultClaudeHome(),
	) {}

	get(now: number = Date.now()): Promise<ClaudeCodeProjects> {
		if (!this.cached || now - this.cached.at > this.ttlMs) {
			this.cached = { at: now, value: loadClaudeCodeProjects(this.getConfigDirs(), this.claudeHome) };
		}
		return this.cached.value;
	}
}
