/**
 * GitHub Copilot app Projects, read from `~/.copilot/data.db`.
 *
 * A Project is one long-running **coordinator** session (`persistent_projects.session_id`,
 * `sessions.session_type = 'agent'`) that hands work to **child** sessions, recorded in
 * `persistent_project_assignments` (coordinator → child session or child workspace). The same
 * child can be assigned many times, so children are always de-duplicated.
 *
 * The coordinator lives for weeks: the same `events.jsonl` keeps growing every day the user
 * talks to it. Anything that buckets a whole session by its last-activity day therefore counts
 * the project's entire lifetime into "today". Hosts use {@link queryCopilotProjectMemberships}
 * to recognise these sessions and show only the slice of them inside the selected period
 * (`sessionWindowSlice.ts`); every other session is left exactly as it was.
 *
 * Optional enrichment: every query returns an empty result when the tables are missing
 * (older app versions) or the schema differs.
 */
/// <reference types="sql.js" />
import type { SqlDatabase } from './utils/sqlJsDbCache';
import { NANO_AIU_TO_DOLLARS } from './tokenEstimation';
import type { CopilotProjectChild, CopilotProjectMembership, CopilotProjectRecord } from './types';

type Row = Record<string, unknown>;

function rows(db: SqlDatabase, sql: string, params: (string | number)[] = []): Row[] {
	const result = db.exec(sql, params);
	if (result.length === 0) { return []; }
	const { columns, values } = result[0];
	return values.map(v => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** Columns every child query returns: the pair plus the child's session row. */
const CHILD_COLUMNS = `s.title, s.session_type, s.created_at, s.updated_at, s.archived_at`;

/** Children a coordinator assigned work to (`persistent_project_assignments`). */
const PROJECT_ASSIGNMENT_CHILDREN_SQL = `
	SELECT a.coordinator_session_id AS coordinator, COALESCE(a.child_session_id, cw.session_id) AS child, ${CHILD_COLUMNS},
	       cw.name AS workspace_name
	FROM persistent_project_assignments a
	JOIN persistent_projects pp ON pp.session_id = a.coordinator_session_id
	LEFT JOIN workspaces cw ON cw.id = a.child_workspace_id
	LEFT JOIN sessions s ON s.id = COALESCE(a.child_session_id, cw.session_id)
	WHERE COALESCE(a.child_session_id, cw.session_id) IS NOT NULL
	  AND COALESCE(a.child_session_id, cw.session_id) != a.coordinator_session_id`;

/** Children whose workspace names its coordinator (`workspaces.coordinating_creator_session_id`). */
const PROJECT_WORKSPACE_CHILDREN_SQL = `
	SELECT w.coordinating_creator_session_id AS coordinator, w.session_id AS child, ${CHILD_COLUMNS},
	       w.name AS workspace_name
	FROM workspaces w
	JOIN persistent_projects pp ON pp.session_id = w.coordinating_creator_session_id
	LEFT JOIN sessions s ON s.id = w.session_id
	WHERE w.session_id IS NOT NULL AND w.session_id != w.coordinating_creator_session_id`;

/** Sessions a project's scheduled automations run in: each automation reuses one session for every run. */
const PROJECT_AUTOMATION_CHILDREN_SQL = `
	SELECT a.owner_session_id AS coordinator, a.session_id AS child, s.title, s.session_type, s.created_at, s.updated_at, s.archived_at,
	       NULL AS workspace_name
	FROM session_automations a
	JOIN persistent_projects pp ON pp.session_id = a.owner_session_id
	LEFT JOIN sessions s ON s.id = a.session_id
	WHERE a.session_id IS NOT NULL AND a.session_id != a.owner_session_id`;

/**
 * (coordinator, child) id pairs, one query per source. Membership reads only these ids, so an
 * optional metadata column (title, session type, workspace name) missing on some app version
 * cannot drop children from the map and switch their period slicing off.
 */
const PROJECT_CHILD_ID_PAIRS_SQL = [
	`SELECT a.coordinator_session_id AS coordinator, COALESCE(a.child_session_id, cw.session_id) AS child
	 FROM persistent_project_assignments a
	 LEFT JOIN workspaces cw ON cw.id = a.child_workspace_id`,
	`SELECT w.coordinating_creator_session_id AS coordinator, w.session_id AS child FROM workspaces w`,
	`SELECT a.owner_session_id AS coordinator, a.session_id AS child FROM session_automations a`,
];

/** Only what membership needs, so a renamed optional column cannot switch project slicing off. */
const PROJECT_NAMES_SQL = `
	SELECT pp.session_id, s.title
	FROM persistent_projects pp
	LEFT JOIN sessions s ON s.id = pp.session_id`;

const PROJECTS_SQL = `
	SELECT pp.session_id, pp.onboarding_state, s.title, s.created_at, s.updated_at, s.archived_at,
	       s.total_input_tokens, s.total_output_tokens, s.total_cached_tokens, s.total_reasoning_tokens,
	       s.total_nano_aiu, s.context_current_tokens, s.context_input_token_limit, s.is_running
	FROM persistent_projects pp
	JOIN sessions s ON s.id = pp.session_id`;

/**
 * `sessions.total_agent_merge_nano_aiu`: the Agent Merge share of a session's cost. Queried apart
 * from {@link PROJECTS_SQL} because the column is optional (absent on older app versions).
 */
const SESSION_MERGE_NANO_AIU_SQL = `SELECT id, total_nano_aiu, total_agent_merge_nano_aiu FROM sessions`;

const PROJECT_HANDOFFS_SQL = `
	SELECT coordinator_session_id, COUNT(*) AS handoffs
	FROM persistent_project_results GROUP BY coordinator_session_id`;

const PROJECT_SUBSCRIPTIONS_SQL = `
	SELECT owner_session_id, COUNT(*) AS subscriptions
	FROM persistent_project_subscriptions WHERE enabled = 1 GROUP BY owner_session_id`;

/** Fallback display name for a project whose coordinator has no title yet. */
export const UNTITLED_PROJECT_NAME = 'Copilot project';

/** Children per coordinator, newest activity first. Empty on any schema mismatch. */
export function queryCopilotProjectChildren(db: SqlDatabase): Map<string, CopilotProjectChild[]> {
	const byCoordinator = new Map<string, CopilotProjectChild[]>();
	// Queried apart: an app version without session automations still lists assigned children.
	// Each source is queried apart: a column or table one app version lacks must not drop the others.
	for (const sql of [PROJECT_ASSIGNMENT_CHILDREN_SQL, PROJECT_WORKSPACE_CHILDREN_SQL, PROJECT_AUTOMATION_CHILDREN_SQL]) {
		addProjectChildren(db, sql, byCoordinator);
	}
	for (const list of byCoordinator.values()) { list.sort(compareNewestFirst); }
	return byCoordinator;
}

function addProjectChildren(db: SqlDatabase, sql: string, byCoordinator: Map<string, CopilotProjectChild[]>): void {
	try {
		for (const r of rows(db, sql)) {
			const coordinator = str(r.coordinator);
			const sessionId = str(r.child);
			if (!coordinator || !sessionId) { continue; }
			const list = byCoordinator.get(coordinator) ?? [];
			if (list.some(c => c.sessionId === sessionId)) { continue; }
			list.push({
				sessionId,
				title: str(r.workspace_name) ?? str(r.title),
				sessionType: str(r.session_type),
				createdAt: str(r.created_at),
				lastActivity: str(r.updated_at),
				archived: str(r.archived_at) !== null,
			});
			byCoordinator.set(coordinator, list);
		}
	} catch { /* older data.db without these tables */ }
}

function compareNewestFirst(a: { lastActivity: string | null }, b: { lastActivity: string | null }): number {
	if (a.lastActivity === b.lastActivity) { return 0; }
	if (!a.lastActivity) { return 1; }
	if (!b.lastActivity) { return -1; }
	return b.lastActivity.localeCompare(a.lastActivity);
}

/**
 * Session UUID → its place in a Project: `coordinator` for the project session itself,
 * `child` for a session the project handed work to. Sessions outside any Project are absent.
 */
/** Every (coordinator, child) id pair across the child sources that exist on this app version. */
function queryChildIdPairs(db: SqlDatabase): [string, string][] {
	const pairs: [string, string][] = [];
	for (const sql of PROJECT_CHILD_ID_PAIRS_SQL) {
		let found: Row[];
		try { found = rows(db, sql); } catch { continue; /* this source is missing on this app version */ }
		for (const r of found) {
			const coordinator = str(r.coordinator);
			const child = str(r.child);
			if (coordinator && child && child !== coordinator) { pairs.push([coordinator, child]); }
		}
	}
	return pairs;
}

export function queryCopilotProjectMemberships(db: SqlDatabase): Map<string, CopilotProjectMembership> {
	const memberships = new Map<string, CopilotProjectMembership>();
	let projects: Row[];
	try { projects = rows(db, PROJECT_NAMES_SQL); } catch { return memberships; }
	const names = new Map<string, string>();
	for (const p of projects) {
		const id = str(p.session_id);
		if (!id) { continue; }
		const name = str(p.title)?.trim() || UNTITLED_PROJECT_NAME;
		names.set(id, name);
		memberships.set(id, { role: 'coordinator', projectSessionId: id, projectName: name });
	}
	for (const [coordinator, child] of queryChildIdPairs(db)) {
		// Only children of a known project; the first project wins, and a coordinator stays one.
		if (!names.has(coordinator) || memberships.has(child)) { continue; }
		memberships.set(child, { role: 'child', projectSessionId: coordinator, projectName: names.get(coordinator)! });
	}
	return memberships;
}

function countsBySession(db: SqlDatabase, sql: string, column: string): Map<string, number> {
	const counts = new Map<string, number>();
	try {
		for (const r of rows(db, sql)) {
			const id = str(Object.values(r)[0]);
			if (id) { counts.set(id, num(r[column])); }
		}
	} catch { /* table missing on this app version */ }
	return counts;
}

/**
 * Agent Merge nano-AIU per session id, only where it is consistent with the session total.
 * The app counts merge cost inside `total_nano_aiu`, so it is a breakdown of the total and is
 * never added to it. A row whose merge exceeds its total (or has no total) contradicts that, so
 * it is dropped rather than guessed at. Empty when the column or table is missing.
 */
export function queryAgentMergeNanoAiu(db: SqlDatabase): Map<string, number> {
	const merge = new Map<string, number>();
	try {
		for (const r of rows(db, SESSION_MERGE_NANO_AIU_SQL)) {
			const id = str(r.id);
			const part = num(r.total_agent_merge_nano_aiu);
			if (id && part > 0 && part <= num(r.total_nano_aiu)) { merge.set(id, part); }
		}
	} catch { /* older data.db without the column */ }
	return merge;
}

/**
 * Every Copilot app Project with the totals the app itself keeps for the coordinator session
 * (tokens, exact cost from nano-AIU, current context fill) and its children, newest first.
 */
export function queryCopilotProjects(db: SqlDatabase): CopilotProjectRecord[] {
	let projects: Row[];
	try { projects = rows(db, PROJECTS_SQL); } catch { return []; }
	const children = queryCopilotProjectChildren(db);
	const handoffs = countsBySession(db, PROJECT_HANDOFFS_SQL, 'handoffs');
	const subscriptions = countsBySession(db, PROJECT_SUBSCRIPTIONS_SQL, 'subscriptions');
	const agentMerge = queryAgentMergeNanoAiu(db);
	return projects.flatMap((p): CopilotProjectRecord[] => {
		const sessionId = str(p.session_id);
		if (!sessionId) { return []; }
		const nanoAiu = num(p.total_nano_aiu);
		const mergeNanoAiu = agentMerge.get(sessionId) ?? 0;
		return [{
			sessionId,
			name: str(p.title)?.trim() || UNTITLED_PROJECT_NAME,
			createdAt: str(p.created_at),
			lastActivity: str(p.updated_at),
			archived: str(p.archived_at) !== null,
			running: p.is_running === 1,
			onboardingState: str(p.onboarding_state),
			inputTokens: num(p.total_input_tokens),
			outputTokens: num(p.total_output_tokens),
			cachedTokens: num(p.total_cached_tokens),
			reasoningTokens: num(p.total_reasoning_tokens),
			...(nanoAiu > 0 ? { exactCostUsd: nanoAiu * NANO_AIU_TO_DOLLARS } : {}),
			...(mergeNanoAiu > 0 ? { agentMergeCostUsd: mergeNanoAiu * NANO_AIU_TO_DOLLARS } : {}),
			...(num(p.context_current_tokens) > 0 ? { contextCurrentTokens: num(p.context_current_tokens) } : {}),
			...(num(p.context_input_token_limit) > 0 ? { contextWindowLimit: num(p.context_input_token_limit) } : {}),
			handoffs: handoffs.get(sessionId) ?? 0,
			activeSubscriptions: subscriptions.get(sessionId) ?? 0,
			children: children.get(sessionId) ?? [],
		}];
	}).sort(compareNewestFirst);
}
