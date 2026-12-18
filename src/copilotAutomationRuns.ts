/**
 * Copilot automation runs (GitHub Copilot app "Automations").
 *
 * The Copilot app keeps its automations in `~/.copilot/data.db`: the `workflows`
 * table holds each automation (name, prompt, interval) and `workflow_runs` one
 * row per run, linked to the Copilot CLI session that ran it (`session_id`, the
 * same UUID as `session-state/<uuid>/` or `session-store.db#<uuid>`).
 *
 * The repeated-task report uses this to tell a run of an automation apart from
 * a prompt the user typed by hand: a scheduled run is already automated, so it
 * is reported as a scheduled task rather than suggested as one.
 */
/// <reference types="sql.js" />
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SqlJsFileDbCacheBase, type SqlDatabase } from './utils/sqlJsDbCache';
import { openSqlJsDatabase } from './utils/sqliteSchemaGuard';
import { readDbBufferWithWalFingerprint } from './utils/sqliteWal';
import { extractCopilotCliSessionId } from './copilotCliOtel';
import { readGitOriginUrl } from './darkFactorySignals';
import { repoDisplayName } from './repeatedTasks';
import { RECENT_RUN_LIMIT } from './scheduledTasks';
import { queryCopilotProjectMemberships, queryCopilotProjects } from './copilotProjects';
import type { CopilotProjectMembership, CopilotProjectRecord, ScheduledTaskDefinition, ScheduledTaskRun } from './types';

/** Absolute path to the Copilot app's ~/.copilot/data.db. */
export function getCopilotAppDataDbPath(): string {
	return path.join(os.homedir(), '.copilot', 'data.db');
}

const AUTOMATION_RUNS_SQL = `
	SELECT r.session_id, w.name
	FROM workflow_runs r
	JOIN workflows w ON w.id = r.task_id
	WHERE r.session_id IS NOT NULL`;

/**
 * Map of session UUID → automation name for every automation run that has a
 * session. Empty when the tables are missing (older app versions) or the query
 * fails: this is optional enrichment, never an error.
 */
export function queryCopilotAutomationRuns(db: SqlDatabase): Map<string, string> {
	const runs = new Map<string, string>();
	try {
		const result = db.exec(AUTOMATION_RUNS_SQL);
		for (const [sessionId, name] of result.length > 0 ? result[0].values : []) {
			if (typeof sessionId === 'string' && sessionId && typeof name === 'string') {
				runs.set(sessionId, name.trim() || 'Copilot automation');
			}
		}
	} catch { /* schema without automations — no runs */ }
	// Session automations are left out on purpose: every run reuses one session, which the user
	// can also type into, so its activity is not a run. Their runs come from session_automations.
	return runs;
}

/**
 * The automation a session file is a run of, or null. Only Copilot CLI session
 * paths (`session-state/<uuid>/events.jsonl`, `session-store.db#<uuid>`) can be runs.
 */
export function automationRunName(sessionFile: string, runs: ReadonlyMap<string, string>): string | null {
	if (runs.size === 0) { return null; }
	const sessionId = extractCopilotCliSessionId(sessionFile);
	return sessionId ? runs.get(sessionId) ?? null : null;
}

// ---------------------------------------------------------------------------
// Automation inventory (for health: last run, success rate, staleness)
// ---------------------------------------------------------------------------

const AUTOMATIONS_SQL = `
	SELECT w.id, w.name, w.interval, w.cron_expression, w.schedule_hour, w.schedule_minute,
	       w.enabled, w.created_at, w.last_run_at, w.next_run_at,
	       p.main_repo_path, p.github_owner, p.github_repo
	FROM workflows w
	LEFT JOIN projects p ON p.id = w.project_id`;

/** Finished runs only: pending and running runs have no outcome yet. */
const FINISHED_RUNS_SQL = `
	SELECT task_id, started_at, status, session_id
	FROM workflow_runs
	WHERE status IN ('completed', 'failed')
	ORDER BY started_at DESC`;

type Row = Record<string, unknown>;

function rows(db: SqlDatabase, sql: string): Row[] {
	const result = db.exec(sql);
	if (result.length === 0) { return []; }
	const { columns, values } = result[0];
	return values.map(v => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const pad = (n: unknown) => String(typeof n === 'number' ? n : 0).padStart(2, '0');

/** Readable schedule: the cron expression when set, else the app's interval. */
export function describeCopilotSchedule(row: Row): string | null {
	const cron = str(row.cron_expression);
	if (cron) { return cron; }
	const interval = str(row.interval);
	if (interval === 'daily' || interval === 'weekly') { return `${interval} at ${pad(row.schedule_hour)}:${pad(row.schedule_minute)}`; }
	return interval;
}

/**
 * Every Copilot automation with its project folder, `owner/repo`, schedule and
 * finished runs. `resolveRepository` maps a folder without GitHub metadata to
 * `owner/repo` (the host reads the git remote). Empty on any schema mismatch.
 */
export function queryCopilotAutomations(
	db: SqlDatabase,
	resolveRepository: (folder: string) => string | null = () => null,
): ScheduledTaskDefinition[] {
	try {
		const runsByTask = new Map<string, ScheduledTaskRun[]>();
		for (const r of rows(db, FINISHED_RUNS_SQL)) {
			const taskId = str(r.task_id);
			const at = str(r.started_at);
			if (!taskId || !at) { continue; }
			const list = runsByTask.get(taskId) ?? [];
			const sessionId = str(r.session_id);
			list.push({ at, ok: r.status === 'completed', ...(sessionId ? { sessionId } : {}) });
			runsByTask.set(taskId, list);
		}
		return [...rows(db, AUTOMATIONS_SQL).flatMap((r): ScheduledTaskDefinition[] => {
			const id = str(r.id);
			if (!id) { return []; }
			const runs = runsByTask.get(id) ?? [];
			const folder = str(r.main_repo_path);
			const owner = str(r.github_owner);
			const repo = str(r.github_repo);
			return [{
				name: str(r.name)?.trim() || 'Copilot automation',
				platform: 'copilot',
				schedule: describeCopilotSchedule(r),
				enabled: r.enabled === 1 || r.enabled === true,
				manual: r.interval === 'manual' && !str(r.cron_expression),
				folder,
				repository: owner && repo ? `${owner}/${repo}` : folder ? resolveRepository(folder) : null,
				createdAt: str(r.created_at),
				lastRunAt: str(r.last_run_at) ?? runs[0]?.at ?? null,
				nextRunAt: str(r.next_run_at),
				totalRuns: runs.length,
				failedRuns: runs.filter(run => !run.ok).length,
				recentRuns: runs.slice(0, RECENT_RUN_LIMIT),
			}];
		}), ...querySessionAutomations(db)];
	} catch {
		return querySessionAutomations(db);
	}
}

// ---------------------------------------------------------------------------
// Session automations (the Copilot app's current automations)
// ---------------------------------------------------------------------------

/**
 * The Copilot app's newer automations (`session_automations`) are scheduled prompts that run,
 * every time, inside one long-lived session (`session_id`), usually owned by a project coordinator
 * (`owner_session_id`). The app keeps only the latest run (`session_automation_runs.run_json`).
 */
const SESSION_AUTOMATIONS_SQL = `
	SELECT a.id, a.session_id, a.owner_session_id, a.name, a.prompt, a.interval, a.every_minutes, a.schedule_hour,
	       a.schedule_minute, a.cron_expression, a.last_run_at, a.next_run_at, a.updated_at, a.paused_at
	FROM session_automations a`;

/** The latest run per automation; an optional table, read apart so the inventory never depends on it. */
const SESSION_AUTOMATION_RUNS_SQL = `SELECT automation_id, run_json FROM session_automation_runs`;

/** Titles of the project coordinators that own automations; optional too. */
const AUTOMATION_OWNER_PROJECTS_SQL = `
	SELECT pp.session_id, s.title
	FROM persistent_projects pp
	LEFT JOIN sessions s ON s.id = pp.session_id`;

/** id → value from an optional two-column query; empty when the table is missing. */
function optionalLookup(db: SqlDatabase, sql: string): Map<string, unknown> {
	const lookup = new Map<string, unknown>();
	try {
		const result = db.exec(sql);
		for (const [key, value] of result.length > 0 ? result[0].values : []) {
			if (typeof key === 'string') { lookup.set(key, value); }
		}
	} catch { /* table missing on this app version */ }
	return lookup;
}

const AUTOMATION_NAME_MAX_CHARS = 60;

/** Readable schedule of a session automation. */
export function describeSessionAutomationSchedule(row: Row): string | null {
	if (row.interval === 'minutes' && typeof row.every_minutes === 'number') { return `every ${row.every_minutes} minutes`; }
	if (row.interval === 'once') { return 'once'; }
	return describeCopilotSchedule(row);
}

function parseLatestRun(raw: unknown): { run: ScheduledTaskRun | null; result: string | null } {
	try {
		const run = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : null;
		const at = str(run?.startedAt);
		const finished = run?.status === 'succeeded' || run?.status === 'failed';
		return {
			run: at && finished ? { at, ok: run!.status === 'succeeded' } : null,
			result: str(run?.result)?.trim() || null,
		};
	} catch {
		return { run: null, result: null };
	}
}

/** An automation's own name, else the start of its prompt. */
function sessionAutomationName(r: Row): string {
	const prompt = str(r.prompt)?.trim() ?? '';
	const fromPrompt = prompt.length > AUTOMATION_NAME_MAX_CHARS ? `${prompt.slice(0, AUTOMATION_NAME_MAX_CHARS - 1)}…` : prompt;
	return str(r.name)?.trim() || fromPrompt || 'Copilot automation';
}

/** One `session_automations` row as a scheduled task running in `sessionId`. */
function toSessionAutomation(r: Row, sessionId: string): ScheduledTaskDefinition {
	const { run, result } = parseLatestRun(r.run_json);
	const recentRuns: ScheduledTaskRun[] = run ? [{ ...run, sessionId, sharedSession: true }] : [];
	return {
		id: str(r.id)!,
		name: sessionAutomationName(r),
		platform: 'copilot',
		schedule: describeSessionAutomationSchedule(r),
		enabled: str(r.paused_at) === null,
		oneOff: r.interval === 'once',
		folder: null,
		repository: null,
		createdAt: null,
		lastRunAt: str(r.last_run_at) ?? run?.at ?? null,
		nextRunAt: str(r.next_run_at),
		totalRuns: recentRuns.length,
		failedRuns: recentRuns.filter(x => !x.ok).length,
		recentRuns,
		sessionId,
		project: r.owner_is_project === 1 ? (str(r.owner_title)?.trim() || null) : null,
		lastResult: result,
	};
}

/** Every session automation as a scheduled task; empty when the app version has none. */
export function querySessionAutomations(db: SqlDatabase): ScheduledTaskDefinition[] {
	let found: Row[];
	try { found = rows(db, SESSION_AUTOMATIONS_SQL); } catch { return []; }
	const runs = optionalLookup(db, SESSION_AUTOMATION_RUNS_SQL);
	const projects = optionalLookup(db, AUTOMATION_OWNER_PROJECTS_SQL);
	return found.map((r): Row => {
		const id = str(r.id);
		const owner = str(r.owner_session_id);
		const isProject = owner !== null && projects.has(owner);
		return { ...r, run_json: id ? runs.get(id) : undefined, owner_is_project: isProject ? 1 : 0, owner_title: isProject ? projects.get(owner) : null };
	}).flatMap((r): ScheduledTaskDefinition[] => {
		const sessionId = str(r.session_id);
		return str(r.id) && sessionId ? [toSessionAutomation(r, sessionId)] : [];
	});
}

/** `owner/repo` from a folder's git origin remote, or null. */
export function repositoryFromFolder(folder: string): string | null {
	try {
		const origin = readGitOriginUrl(folder);
		return origin ? repoDisplayName(origin) : null;
	} catch {
		return null;
	}
}

/** Reads automations and their runs from data.db for hosts without their own data.db access (the CLI). */
export class CopilotAutomationRunsAccess extends SqlJsFileDbCacheBase {
	/** The last WAL-merged snapshot and the db+WAL fingerprint it reflects (`null` key: not settled). */
	private _snapshot: { db: SqlDatabase; key: string | null } | null = null;
	/** The load in flight, shared by concurrent callers so one cannot close the database another is about to query. */
	private _snapshotLoad: Promise<SqlDatabase | null> | null = null;

	constructor(private readonly dbPath: string = getCopilotAppDataDbPath()) {
		super();
	}

	/**
	 * data.db with its pending WAL frames merged in. The Copilot app keeps the file open in WAL mode,
	 * so a plain read can miss committed rows (a new project, its children), which would put a
	 * project's whole life back under Today. Re-read only when the db or WAL changed.
	 */
	protected override getDb(dbPath: string): Promise<SqlDatabase | null> {
		this._snapshotLoad ??= this.loadSnapshot(dbPath).finally(() => { this._snapshotLoad = null; });
		return this._snapshotLoad;
	}

	private async loadSnapshot(dbPath: string): Promise<SqlDatabase | null> {
		try {
			const [db, wal] = await Promise.all([fs.promises.stat(dbPath), fs.promises.stat(`${dbPath}-wal`).catch(() => null)]);
			const key = `${db.mtimeMs}:${db.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
			if (this._snapshot && this._snapshot.key === key) { return this._snapshot.db; }
			const read = await readDbBufferWithWalFingerprint(dbPath);
			const fresh = openSqlJsDatabase(await this.initSqlJs(), read.buffer);
			if (this._snapshot) { this.closeDb(this._snapshot.db); }
			// A WAL-blind read is used once but never kept as current.
			this._snapshot = { db: fresh, key: read.walIncluded ? `${read.dbMtimeMs}:${read.dbSize}:${read.walMtimeMs}:${read.walSize}` : null };
			return fresh;
		} catch {
			return null;
		}
	}

	override dispose(): void {
		if (this._snapshot) { this.closeDb(this._snapshot.db); }
		this._snapshot = null;
		super.dispose();
	}

	async getAutomationRuns(): Promise<Map<string, string>> {
		try {
			const db = await this.getDb(this.dbPath);
			return db ? queryCopilotAutomationRuns(db) : new Map();
		} catch {
			return new Map();
		}
	}

	async getAutomations(): Promise<ScheduledTaskDefinition[]> {
		try {
			const db = await this.getDb(this.dbPath);
			return db ? queryCopilotAutomations(db, repositoryFromFolder) : [];
		} catch {
			return [];
		}
	}

	/** Session UUID → its place in a Copilot app Project (see `copilotProjects.ts`). */
	async getProjectMemberships(): Promise<Map<string, CopilotProjectMembership>> {
		try {
			const db = await this.getDb(this.dbPath);
			return db ? queryCopilotProjectMemberships(db) : new Map();
		} catch {
			return new Map();
		}
	}

	/** Every Copilot app Project with its data.db totals and children. */
	async getProjects(): Promise<CopilotProjectRecord[]> {
		try {
			const db = await this.getDb(this.dbPath);
			return db ? queryCopilotProjects(db) : [];
		} catch {
			return [];
		}
	}
}
