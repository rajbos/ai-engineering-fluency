/**
 * Mistral Vibe desktop "coordinator" sessions, read from the unified session store's meta.json.
 *
 * The Vibe desktop app lets one session start other sessions (its `start_session` tool). The
 * starting session records them in `started_session_ids`; each started session points back with
 * `started_by_session_id` (and `spawned_by_session_id`). A coordinator is used for days or weeks
 * while its children come and go — the same shape as a GitHub Copilot app Project
 * (`copilotProjects.ts`), so hosts treat it the same way: the coordinator and its children are
 * marked as project members and counted per period from their per-day activity
 * (`sessionWindowSlice.ts`); every other Vibe session is left exactly as it was.
 *
 * `parent_session_id` / `child_sessions` (sub-sessions and continuations) are a different link and
 * are not read here. Vibe has scheduled loops (`scheduled-loops.json`), but no loop has been seen
 * in local data yet, so they are not mapped to automations.
 *
 * Editor-neutral: the pure builder takes already-parsed meta.json objects.
 */
import { extractCopilotCliSessionId } from './copilotCliOtel';
import type { CopilotProjectChild, CopilotProjectMembership, CopilotProjectRecord } from './types';
import { isUnsafeObjectKey } from './utils/protoGuard';

/** Fallback display name for a coordinator session without a title. */
export const UNTITLED_VIBE_PROJECT_NAME = 'Vibe project';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session UUID of a unified-store Vibe session file (`.../logs/session/unified/<uuid>/meta.json`),
 * or null for any other path (legacy `session_*` directories cannot start sessions).
 */
export function extractVibeUnifiedSessionId(sessionFile: string): string | null {
	const normalized = sessionFile.replace(/\\/g, '/');
	const match = /\/logs\/session\/unified\/([^/]+)\/meta\.json$/i.exec(normalized);
	return match && UUID_RE.test(match[1]) ? match[1] : null;
}

/** One parsed unified-store meta.json and the file it came from. */
export interface VibeSessionMetaFile {
	file: string;
	meta: unknown;
}

/** The start links of one session, as its meta.json records them. */
export interface VibeSessionStartLinks {
	sessionId: string;
	/**
	 * The session that started this one (`started_by_session_id`, else `spawned_by_session_id`).
	 * Absent when the session's explicit sub-session parent (`parent_session_id`) is another session:
	 * that parent wins over a start link.
	 */
	startedBy?: string;
	/** The explicit sub-session parent (`parent_session_id`), when set. */
	parent?: string;
	/** Sessions this one started (`started_session_ids`). */
	started: string[];
}

const safeId = (v: unknown): string | undefined => (typeof v === 'string' && v && !isUnsafeObjectKey(v) ? v : undefined);
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The session's starter, unless its explicit sub-session parent is another session (that parent wins). */
function startLinkOf(m: Record<string, unknown>, sessionId: string, parent: string | undefined): string | undefined {
	const startLink = safeId(m.started_by_session_id) ?? safeId(m.spawned_by_session_id);
	if (!startLink || startLink === sessionId) { return undefined; }
	return !parent || parent === startLink ? startLink : undefined;
}

/** A meta.json's start links; the id falls back to the session directory name. Null when it has no id. */
export function vibeStartLinks(meta: unknown, file?: string): VibeSessionStartLinks | null {
	const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
	const sessionId = safeId(m.session_id) ?? (file ? extractVibeUnifiedSessionId(file) ?? undefined : undefined);
	if (!sessionId) { return null; }
	const parent = safeId(m.parent_session_id);
	const startedBy = startLinkOf(m, sessionId, parent);
	const started = Array.isArray(m.started_session_ids)
		? [...new Set(m.started_session_ids.map(safeId).filter((id): id is string => !!id && id !== sessionId))]
		: [];
	return { sessionId, ...(startedBy ? { startedBy } : {}), ...(parent && parent !== sessionId ? { parent } : {}), started };
}

/** Whether a meta.json marks its session as a coordinator or a started child (cheap per-file test). */
export function isVibeProjectSession(meta: unknown): boolean {
	const links = vibeStartLinks(meta);
	return !!links && (links.started.length > 0 || links.startedBy !== undefined);
}

/** Coordinator memberships, project records and children, from every unified-store meta.json. */
export interface VibeProjectSources {
	memberships: Map<string, CopilotProjectMembership>;
	records: CopilotProjectRecord[];
}

interface ParsedVibeSession {
	file: string;
	links: VibeSessionStartLinks;
	meta: Record<string, unknown>;
}

/**
 * Sort comparator for ISO timestamps, newest first, by parsed time (string order is wrong across
 * UTC offsets); absent or invalid dates go last.
 */
export function compareTimestampsNewestFirst(a: string | null | undefined, b: string | null | undefined): number {
	const ta = a ? Date.parse(a) : NaN;
	const tb = b ? Date.parse(b) : NaN;
	if (Number.isNaN(ta) && Number.isNaN(tb)) { return 0; }
	if (Number.isNaN(ta)) { return 1; }
	if (Number.isNaN(tb)) { return -1; }
	return tb - ta;
}

function compareNewestFirst(a: { lastActivity: string | null }, b: { lastActivity: string | null }): number {
	return compareTimestampsNewestFirst(a.lastActivity, b.lastActivity);
}

function childOf(session: ParsedVibeSession): CopilotProjectChild {
	return {
		sessionId: session.links.sessionId,
		title: optStr(session.meta.title),
		sessionType: null,
		createdAt: optStr(session.meta.start_time),
		lastActivity: optStr(session.meta.end_time),
		archived: optStr(session.meta.archived_at) !== null,
		sessionFile: session.file,
	};
}

/** Children per coordinator id: what the coordinator lists plus every session naming it as its starter. */
function childIdsByCoordinator(sessions: Map<string, ParsedVibeSession>): Map<string, Set<string>> {
	const byCoordinator = new Map<string, Set<string>>();
	const add = (coordinator: string, child: string) => {
		if (coordinator === child) { return; }
		const set = byCoordinator.get(coordinator) ?? new Set<string>();
		set.add(child);
		byCoordinator.set(coordinator, set);
	};
	for (const s of sessions.values()) {
		for (const child of s.links.started) {
			// A listed session that is explicitly another session's sub-session belongs to that parent.
			const parent = sessions.get(child)?.links.parent;
			if (!parent || parent === s.links.sessionId) { add(s.links.sessionId, child); }
		}
		if (s.links.startedBy) { add(s.links.startedBy, s.links.sessionId); }
	}
	return byCoordinator;
}

function projectRecord(coordinator: ParsedVibeSession, childIds: Set<string>, sessions: Map<string, ParsedVibeSession>): CopilotProjectRecord {
	const children = [...childIds].flatMap(id => {
		const child = sessions.get(id);
		// A child whose session was deleted is still a child the coordinator started.
		return [child ? childOf(child) : { sessionId: id, title: null, sessionType: null, createdAt: null, lastActivity: null, archived: false }];
	}).sort(compareNewestFirst);
	const contextTokens = coordinator.meta.context_tokens;
	return {
		sessionId: coordinator.links.sessionId,
		name: optStr(coordinator.meta.title)?.trim() || UNTITLED_VIBE_PROJECT_NAME,
		createdAt: optStr(coordinator.meta.start_time),
		lastActivity: optStr(coordinator.meta.end_time),
		archived: optStr(coordinator.meta.archived_at) !== null,
		running: false,
		onboardingState: null,
		// Vibe keeps no lifetime totals in meta.json: hosts use the analysed session logs.
		inputTokens: 0,
		outputTokens: 0,
		cachedTokens: 0,
		reasoningTokens: 0,
		...(typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0 ? { contextCurrentTokens: contextTokens } : {}),
		handoffs: 0,
		activeSubscriptions: 0,
		children,
		source: 'mistralvibe',
	};
}

/**
 * Vibe coordinator projects from parsed unified-store meta.json files. A coordinator is a session
 * that lists started sessions or that another session names as its starter; only coordinators whose
 * own meta.json is present become projects (children of a deleted coordinator stay ordinary sessions).
 * A coordinator that was itself started by another coordinator stays a coordinator.
 */
export function buildVibeProjectSources(metaFiles: readonly VibeSessionMetaFile[]): VibeProjectSources {
	const sessions = new Map<string, ParsedVibeSession>();
	for (const { file, meta } of metaFiles) {
		const links = vibeStartLinks(meta, file);
		if (!links || sessions.has(links.sessionId)) { continue; }
		sessions.set(links.sessionId, { file, links, meta: (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown> });
	}
	const memberships = new Map<string, CopilotProjectMembership>();
	const records: CopilotProjectRecord[] = [];
	const byCoordinator = childIdsByCoordinator(sessions);
	for (const [coordinatorId, childIds] of byCoordinator) {
		const coordinator = sessions.get(coordinatorId);
		if (!coordinator) { continue; }
		const record = projectRecord(coordinator, childIds, sessions);
		records.push(record);
		memberships.set(coordinatorId, { role: 'coordinator', projectSessionId: coordinatorId, projectName: record.name, source: 'mistralvibe' });
	}
	for (const record of records) {
		for (const child of record.children) {
			if (memberships.has(child.sessionId)) { continue; }
			memberships.set(child.sessionId, { role: 'child', projectSessionId: record.sessionId, projectName: record.name, source: 'mistralvibe' });
		}
	}
	records.sort(compareNewestFirst);
	return { memberships, records };
}

/**
 * The session id a project membership map is keyed by, for any session file that can belong to a
 * project: a Copilot CLI session UUID, or a Vibe unified-store session UUID. Null otherwise.
 */
export function projectSessionIdFromFile(sessionFile: string): string | null {
	return extractCopilotCliSessionId(sessionFile) ?? extractVibeUnifiedSessionId(sessionFile);
}
