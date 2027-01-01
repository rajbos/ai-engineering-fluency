/**
 * Reading the private usage repository back (docs/specs/private-repo-sync.md): fetch what other
 * environments uploaded, and combine it with this machine's own usage without counting anything
 * twice. Host-neutral: the caller supplies the credential, the stored copy and the local rows.
 */
import { sessionCountsAsSession } from './sessionCounting';
import { TASK_CATEGORIES } from './taskClassification';
import { mergeUsageRows, monthOf, parseUsageSyncFile, usageSyncPath, isUsageMonth, type UsageSyncActivity, type UsageSyncEnvironment, type UsageSyncFile, type UsageSyncLines, type UsageSyncRow } from './usageSync';
import { listRepositoryTree, readRepositoryBlob, type UsageSyncGithubDeps } from './usageSyncGithub';
import { sanitizeForDisplay } from './utils/terminalSanitize';

/** The local copy of the repository's usage files, so only changed ones are fetched and it works offline. */
export interface SyncedUsageCopy {
	repository: string;
	/** ISO time of the last successful check with GitHub. */
	checkedAt?: string;
	/** By path in the repository. `sha` is the content hash GitHub lists. */
	files: Record<string, { sha: string; file: UsageSyncFile }>;
}

const USAGE_FILE = /^usage\/v1\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([^/]+)\.json$/;
const FETCH_CONCURRENCY = 4;

/** The environment and month a path stands for, or undefined when it is not a usage file. */
function parseUsagePath(path: string): { environmentId: string; month: string } | undefined {
	const [, environmentId, month] = USAGE_FILE.exec(path) ?? [];
	return environmentId && isUsageMonth(month) && usageSyncPath(environmentId, month) === path ? { environmentId, month } : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === 'string' ? sanitizeForDisplay(value) || undefined : undefined;
}

/** Parses one file. The folder says which environment it is, whatever the file itself claims. */
function parseStoredFile(path: string, content: string): UsageSyncFile {
	const place = parseUsagePath(path);
	const file = parseUsageSyncFile(content);
	if (!place || file.month !== place.month) { throw new Error('the stored usage file holds another month'); }
	const environment = file.environment as Partial<UsageSyncEnvironment> | undefined;
	return { ...file, environment: { id: place.environmentId, name: text(environment?.name) ?? place.environmentId, type: text(environment?.type) ?? 'unknown' } };
}

/** The stored copy for this repository; an empty one when there is none, it is damaged, or it is of another repository. */
export function parseSyncedUsageCopy(json: string | undefined, repository: string): SyncedUsageCopy {
	const empty: SyncedUsageCopy = { repository, files: {} };
	if (!json) { return empty; }
	try {
		const copy = JSON.parse(json) as Partial<SyncedUsageCopy> | null;
		if (copy?.repository !== repository || typeof copy.files !== 'object' || copy.files === null) { return empty; }
		const files: SyncedUsageCopy['files'] = {};
		for (const [path, entry] of Object.entries(copy.files)) {
			if (typeof entry?.sha !== 'string') { continue; }
			try { files[path] = { sha: entry.sha, file: parseStoredFile(path, JSON.stringify(entry.file)) }; } catch { /* fetched again */ }
		}
		return { repository, files, ...(typeof copy.checkedAt === 'string' ? { checkedAt: copy.checkedAt } : {}) };
	} catch {
		return empty;
	}
}

/**
 * Bring the copy up to date: one request for the list, plus one per file whose content changed.
 * A file this version cannot read (damaged, or from a newer client) keeps its last readable
 * content and is reported in `unreadable`. Throws when GitHub cannot be reached; the old copy
 * is then still good to use.
 */
export async function refreshSyncedUsage(deps: UsageSyncGithubDeps, copy: SyncedUsageCopy, now: Date = new Date()): Promise<{ copy: SyncedUsageCopy; fetched: number; unreadable: string[] }> {
	const listed = (await listRepositoryTree(deps, copy.repository)).filter(item => parseUsagePath(item.path));
	const files: SyncedUsageCopy['files'] = {};
	const unreadable: string[] = [];
	const changed = listed.filter(({ path, sha }) => {
		const known = Object.hasOwn(copy.files, path) ? copy.files[path] : undefined;
		if (known) { files[path] = known; }
		return known?.sha !== sha;
	});
	const queue = [...changed];
	await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, queue.length) }, async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const content = await readRepositoryBlob(deps, copy.repository, next.sha);
			try { files[next.path] = { sha: next.sha, file: parseStoredFile(next.path, content) }; } catch { unreadable.push(next.path); }
		}
	}));
	return { copy: { repository: copy.repository, checkedAt: now.toISOString(), files }, fetched: changed.length, unreadable: unreadable.sort() };
}

export interface LoadSyncedUsageOptions {
	/** What parseSyncedUsageCopy() returned for the copy on disk. */
	stored: SyncedUsageCopy;
	/** Called on every load; the credential goes to GitHub only and is not kept. */
	getToken: () => string | undefined | Promise<string | undefined>;
	/** Writes the new copy to disk; leave out to keep nothing. */
	save?: (json: string) => void | Promise<void>;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
	now?: Date;
}

export interface LoadedSyncedUsage {
	copy: SyncedUsageCopy;
	/** Usage files this version cannot read. */
	unreadable: string[];
	/** The new copy could not be written, so it will not be there offline. */
	saveFailed?: true;
	/** Why `copy` is still the stored one. */
	problem?: { kind: 'no-credential' } | { kind: 'failed'; error: Error };
}

/** The repository's usage: up to date when GitHub can be reached, else the stored copy and the reason. Never throws. */
export async function loadSyncedUsage({ stored, getToken, save, github, now }: LoadSyncedUsageOptions): Promise<LoadedSyncedUsage> {
	let refreshed: Awaited<ReturnType<typeof refreshSyncedUsage>>;
	try {
		const token = await getToken();
		if (!token) { return { copy: stored, unreadable: [], problem: { kind: 'no-credential' } }; }
		refreshed = await refreshSyncedUsage({ ...github, token }, stored, now);
	} catch (error) {
		return { copy: stored, unreadable: [], problem: { kind: 'failed', error: error instanceof Error ? error : new Error(String(error)) } };
	}
	const { copy, unreadable } = refreshed;
	try {
		await save?.(JSON.stringify(copy));
		return { copy, unreadable };
	} catch {
		return { copy, unreadable, saveFailed: true };
	}
}

export interface EnvironmentUsage {
	environment: UsageSyncEnvironment;
	rows: UsageSyncRow[];
	/** ISO time of its last upload that had something new; absent when it never uploaded. */
	uploadedAt?: string;
}

/** What each environment uploaded. */
export function storedUsage(copy: SyncedUsageCopy): EnvironmentUsage[] {
	const byId = new Map<string, EnvironmentUsage>();
	for (const { file } of Object.values(copy.files)) {
		const uploadedAt = typeof file.updatedAt === 'string' && !Number.isNaN(Date.parse(file.updatedAt)) ? file.updatedAt : undefined;
		const known = byId.get(file.environment.id);
		if (!known) { byId.set(file.environment.id, { environment: file.environment, rows: [...file.rows], ...(uploadedAt ? { uploadedAt } : {}) }); continue; }
		known.rows.push(...file.rows);
		// The name and type of the file that was written last.
		if (uploadedAt && uploadedAt > (known.uploadedAt ?? '')) { Object.assign(known, { environment: file.environment, uploadedAt }); }
	}
	return [...byId.values()];
}

/**
 * Everything known per environment, this machine first. This machine's part is what its files
 * would hold after a sync: its current sessions, plus stored ones whose logs are gone.
 */
export function usageByEnvironment(copy: SyncedUsageCopy, thisMachine: UsageSyncEnvironment, localRows: readonly UsageSyncRow[]): EnvironmentUsage[] {
	const uploaded = storedUsage(copy);
	const own = uploaded.find(({ environment }) => environment.id === thisMachine.id);
	const stored = own?.rows ?? [];
	const months = new Set([...stored, ...localRows].map(row => monthOf(row.day)));
	const rows = [...months].flatMap(month => mergeUsageRows(stored.filter(row => monthOf(row.day) === month), localRows, month));
	return [{ environment: thisMachine, rows, ...(own?.uploadedAt ? { uploadedAt: own.uploadedAt } : {}) }, ...uploaded.filter(usage => usage !== own)];
}

/** One session with all its days, from the one environment it is counted in. */
interface CombinedSession {
	environment: UsageSyncEnvironment;
	rows: UsageSyncRow[];
	tokens: number;
	interactions: number;
	costUsd: number;
}

function sum(rows: readonly UsageSyncRow[], pick: (row: UsageSyncRow) => number): number {
	return rows.reduce((total, row) => total + pick(row), 0);
}

/**
 * Each session from one environment: the one with the highest total, with all its days. A
 * container that mounts the host's logs reports the same sessions, possibly dated differently,
 * so comparing per day would count some twice. On a tie the first environment wins.
 */
export function combineSessions(environments: readonly EnvironmentUsage[]): Map<string, CombinedSession> {
	const sessions = new Map<string, CombinedSession>();
	for (const { environment, rows } of environments) {
		const own = new Map<string, UsageSyncRow[]>();
		for (const row of rows) {
			const list = own.get(row.session);
			if (list) { list.push(row); } else { own.set(row.session, [row]); }
		}
		for (const [id, sessionRows] of own) {
			const found: CombinedSession = {
				environment, rows: sessionRows,
				tokens: sum(sessionRows, row => row.tokens),
				interactions: sum(sessionRows, row => row.interactions),
				costUsd: sum(sessionRows, row => row.costUsd),
			};
			const kept = sessions.get(id);
			if (!kept || (found.tokens - kept.tokens || found.interactions - kept.interactions || found.costUsd - kept.costUsd) > 0) { sessions.set(id, found); }
		}
	}
	return sessions;
}

export interface SyncedUsageTotals {
	sessions: number;
	interactions: number;
	tokens: number;
	costUsd: number;
}

export interface SyncedUsageSession {
	environment: string;
	environmentId: string;
	thisMachine: boolean;
	/** The opaque ID the repository uses. */
	session: string;
	title?: string;
	editor: string;
	repository?: string;
	models: string[];
	/** ISO time, or only the day (`yyyy-mm-dd`) for a session uploaded without the time. */
	lastActivity: string;
	interactions: number;
	/** In the period, sub-agents included. */
	tokens: number;
	costUsd: number;
	/** Sub-agent transcripts whose usage is included. */
	subAgents: number;
}

/** What the sessions did. A session's lines and tool calls are not dated: they count on its last day, as in the Chart. */
export interface SyncedUsageActivity {
	/** Absent when no session had them measured. */
	lines?: UsageSyncLines;
	toolCalls: number;
}

export interface SyncedUsageReport {
	/** First day of the period, `yyyy-mm-dd`. */
	since: string;
	total: SyncedUsageTotals & SyncedUsageActivity;
	environments: Array<SyncedUsageTotals & SyncedUsageActivity & { id: string; name: string; type: string; thisMachine: boolean; uploadedAt?: string }>;
	/** Highest cost first. Usage without a known repository has no `repository`. */
	repositories: Array<SyncedUsageTotals & { repository?: string; environments: string[] }>;
	/** Tokens per kind of task, most first. Sessions uploaded without it have no `task`. */
	tasks: Array<{ task?: string; tokens: number; costUsd: number }>;
	/** Most called first. */
	tools: Array<{ tool: string; calls: number; environments: string[] }>;
	/** Most recent first. */
	sessions: SyncedUsageSession[];
}

const noUsage = (): SyncedUsageTotals => ({ sessions: 0, interactions: 0, tokens: 0, costUsd: 0 });

function add(totals: SyncedUsageTotals, usage: SyncedUsageTotals): void {
	totals.sessions += usage.sessions;
	totals.interactions += usage.interactions;
	totals.tokens += usage.tokens;
	totals.costUsd += usage.costUsd;
}

/** A session's usage in the period and what is known about it, from all its rows. */
interface PeriodSession {
	id: string;
	environment: UsageSyncEnvironment;
	usage: SyncedUsageTotals;
	models: string[];
	editor: string;
	lastDay: string;
	title?: string;
	lastActivity?: string;
	parent?: string;
	repository?: string;
	activity: UsageSyncActivity;
}

function sessionInPeriod(id: string, { environment, rows }: CombinedSession, since: string): PeriodSession | undefined {
	const inPeriod = rows.filter(row => row.day >= since);
	if (inPeriod.length === 0) { return undefined; }
	const usage: SyncedUsageTotals = { sessions: 0, interactions: sum(inPeriod, row => row.interactions), tokens: sum(inPeriod, row => row.tokens), costUsd: sum(inPeriod, row => row.costUsd) };
	// Looked up in every row: the details are on the session's last day only.
	const [title, lastActivity, parent, repository] = (['title', 'lastActivity', 'parent', 'repository'] as const).map(key => rows.find(row => row[key])?.[key]);
	const [tasks, lines, tools] = [rows.find(row => row.tasks)?.tasks, rows.find(row => row.lines)?.lines, rows.find(row => row.tools)?.tools];
	usage.sessions = !parent && sessionCountsAsSession(usage) ? 1 : 0;
	return {
		id, environment, usage, title, lastActivity, parent, repository, activity: { tasks, lines, tools },
		models: [...new Set(inPeriod.flatMap(row => Object.keys(row.models)))],
		editor: inPeriod[0].editor,
		lastDay: inPeriod.reduce((last, row) => (row.day > last ? row.day : last), ''),
	};
}

function toListedSession({ id, environment, usage, title, repository, ...session }: PeriodSession, thisMachineId: string | undefined): SyncedUsageSession {
	return {
		environment: environment.name, environmentId: environment.id, thisMachine: environment.id === thisMachineId,
		session: id, ...(title ? { title } : {}), editor: session.editor, ...(repository ? { repository } : {}), models: session.models,
		lastActivity: session.lastActivity ?? session.lastDay,
		interactions: usage.interactions, tokens: usage.tokens, costUsd: usage.costUsd, subAgents: 0,
	};
}

/** The sessions to list, each with the usage of its sub-agents. */
function listSessions(sessions: readonly PeriodSession[], thisMachineId: string | undefined): SyncedUsageSession[] {
	const listed = new Map(sessions.filter(session => session.usage.sessions > 0).map(session => [session.id, toListedSession(session, thisMachineId)]));
	for (const { parent, usage, models } of sessions) {
		const session = parent ? listed.get(parent) : undefined;
		// Without its parent in the period, a sub-agent's usage is only in the totals.
		if (!session) { continue; }
		session.tokens += usage.tokens;
		session.costUsd += usage.costUsd;
		session.subAgents++;
		session.models = [...new Set([...session.models, ...models])];
	}
	return [...listed.values()].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity) || a.session.localeCompare(b.session));
}

function totalsPerRepository(sessions: readonly PeriodSession[]): SyncedUsageReport['repositories'] {
	const byRepository = new Map<string, { totals: SyncedUsageTotals; environments: Set<string> }>();
	for (const { repository = '', environment, usage } of sessions) {
		const entry = byRepository.get(repository) ?? { totals: noUsage(), environments: new Set<string>() };
		byRepository.set(repository, entry);
		add(entry.totals, usage);
		entry.environments.add(environment.name);
	}
	return [...byRepository]
		.map(([repository, { totals, environments }]) => ({ ...(repository ? { repository } : {}), ...totals, environments: [...environments].sort() }))
		.sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);
}

function activityTotals(sessions: readonly PeriodSession[]): SyncedUsageActivity {
	const measured = sessions.flatMap(({ activity }) => activity.lines ?? []);
	return {
		...(measured.length > 0 ? { lines: {
			added: measured.reduce((total, lines) => total + lines.added, 0),
			removed: measured.reduce((total, lines) => total + lines.removed, 0),
		} } : {}),
		toolCalls: sessions.reduce((total, { activity }) => total + Object.values(activity.tools ?? {}).reduce((a, b) => a + b, 0), 0),
	};
}

const KNOWN_TASKS: ReadonlySet<string> = new Set(TASK_CATEGORIES);

/** A session's usage is divided over its kinds of task by their shares. */
function usagePerTask(sessions: readonly PeriodSession[]): SyncedUsageReport['tasks'] {
	const byTask = new Map<string, { tokens: number; costUsd: number }>();
	for (const { activity, usage } of sessions) {
		const shares = Object.entries(activity.tasks ?? {}).filter(([task, share]) => KNOWN_TASKS.has(task) && share > 0);
		// Rounded when uploaded, so they can be slightly off 1.
		const all = shares.reduce((total, [, share]) => total + share, 0);
		for (const [task, share] of all > 0 ? shares : [['', 1] as const]) {
			const entry = byTask.get(task) ?? { tokens: 0, costUsd: 0 };
			byTask.set(task, entry);
			entry.tokens += usage.tokens * share / (all || 1);
			entry.costUsd += usage.costUsd * share / (all || 1);
		}
	}
	return [...byTask]
		.map(([task, { tokens, costUsd }]) => ({ ...(task ? { task } : {}), tokens: Math.round(tokens), costUsd }))
		.filter(({ tokens, costUsd }) => tokens > 0 || costUsd > 0)
		.sort((a, b) => b.tokens - a.tokens);
}

function callsPerTool(sessions: readonly PeriodSession[]): SyncedUsageReport['tools'] {
	const byTool = new Map<string, { calls: number; environments: Set<string> }>();
	for (const { activity, environment } of sessions) {
		for (const [name, calls] of Object.entries(activity.tools ?? {})) {
			// Another client wrote it.
			const tool = sanitizeForDisplay(name);
			if (!tool || calls <= 0) { continue; }
			const entry = byTool.get(tool) ?? { calls: 0, environments: new Set<string>() };
			byTool.set(tool, entry);
			entry.calls += calls;
			entry.environments.add(environment.name);
		}
	}
	return [...byTool]
		.map(([tool, { calls, environments }]) => ({ tool, calls, environments: [...environments].sort() }))
		.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
}

/** The combined view from `since` on. `environments` is what usageByEnvironment() returns: this machine first. */
export function buildSyncedUsageReport(environments: readonly EnvironmentUsage[], since: string): SyncedUsageReport {
	const thisMachineId = environments[0]?.environment.id;
	const sessions = [...combineSessions(environments)].flatMap(([id, session]) => sessionInPeriod(id, session, since) ?? []);
	const totals = (part: readonly PeriodSession[]): SyncedUsageTotals & SyncedUsageActivity => {
		const result = noUsage();
		for (const { usage } of part) { add(result, usage); }
		return { ...result, ...activityTotals(part) };
	};
	return {
		since,
		total: totals(sessions),
		environments: environments.map(({ environment, uploadedAt }) => ({
			...environment, thisMachine: environment.id === thisMachineId, ...(uploadedAt ? { uploadedAt } : {}), ...totals(sessions.filter(session => session.environment.id === environment.id)),
		})),
		repositories: totalsPerRepository(sessions),
		tasks: usagePerTask(sessions),
		tools: callsPerTool(sessions),
		sessions: listSessions(sessions, thisMachineId),
	};
}
