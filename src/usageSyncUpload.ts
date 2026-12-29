/**
 * Uploading this machine's usage to the user's private repository (docs/specs/private-repo-sync.md),
 * shared by the CLI's `sync` command and the VS Code extension. Both use the installation ID, state
 * and lock in the data directory, so together they are one environment and never upload at once.
 *
 * Each host remembers what it uploaded itself (`SyncState`). Two hosts can parse an old session a
 * little differently, for example after an update of one of them. Compared with each other's
 * uploads, they would then keep rewriting the same months, with a commit each time.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { releasePidLock, tryAcquirePidLock } from './pidFileLock';
import {
	isUsageMonth,
	mergeUsageRows,
	monthOf,
	parseUsageSyncFile,
	serializeUsageSyncFile,
	sha256Hex,
	usageSyncMonths,
	usageSyncPath,
	USAGE_SYNC_VERSION,
	type UsageSyncEnvironment,
	type UsageSyncRow,
} from './usageSync';
import { detectSyncEnvironment, INSTALLATION_ID_FILE, parseInstallationId, SYNC_ENVIRONMENT_ENV, SYNC_STATE_FILE } from './usageSyncEnvironment';
import { assertPrivateRepository, listRepositoryFiles, listRepositoryTree, readRepositoryBlob, updateRepositoryFile, type UsageSyncGithubDeps } from './usageSyncGithub';
import { replacePrivateFile } from './utils/privateFs';

export const SYNC_INTERVAL_MS = 15 * 60_000;
const SYNC_LOCK_FILE = 'usage-sync.lock';
const LOCK_POLL_MS = 250;
const SYNC_TITLES_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_TITLES';

/** Whether session titles are uploaded. A title can say what a prompt was about, so it can be turned off. */
export function syncTitlesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !['0', 'false', 'off', 'no'].includes((env[SYNC_TITLES_ENV] ?? '').trim().toLowerCase());
}

/** The random ID of this installation, or undefined when there is none yet or it is damaged. Changes nothing. */
export async function storedInstallationId(dataDir: string): Promise<string | undefined> {
	try {
		return parseInstallationId(await fs.promises.readFile(path.join(dataDir, INSTALLATION_ID_FILE), 'utf8'));
	} catch {
		return undefined;
	}
}

/**
 * The random ID of this installation, created when there is none. Only call this while holding the
 * sync lock: two first runs could otherwise each create one and upload the same usage twice. Kept
 * apart from the sync state, which users delete to upload everything again.
 */
export async function ensureInstallationId(dataDir: string): Promise<string> {
	const stored = await storedInstallationId(dataDir);
	if (stored) { return stored; }
	const created = randomBytes(16).toString('hex');
	await replacePrivateFile(path.join(dataDir, INSTALLATION_ID_FILE), created);
	return created;
}

/** What one host uploaded. */
export interface UploadedUsage {
	/** Hash per month of the local rows that were last uploaded. */
	uploaded: Record<string, string>;
	/** Per month, the sessions its file still holds although this machine no longer had them. */
	kept?: Record<string, string[]>;
	/** Set when this host leaves titles out. The others then do too. */
	titles?: false;
}

/** The state file. Its own upload fields are the CLI's, as released CLI versions wrote them. */
export interface SyncState extends UploadedUsage {
	repository: string;
	environmentId: string;
	/** The whole environment; older CLI versions stored only its ID. */
	environment?: UsageSyncEnvironment;
	/** When a run last started, whether it worked or not. */
	lastRunAt?: string;
	/** What every other host uploaded, by its name. VS Code editions have a cache each, and so an entry each. */
	hosts?: Record<string, UploadedUsage>;
}

/** The entries of a stored per-month record that are usable. Months become part of a request URL, so nothing else gets through. */
function monthEntries<T>(record: unknown, isValue: (value: unknown) => value is T): Record<string, T> {
	if (typeof record !== 'object' || record === null) { return {}; }
	return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, T] => isUsageMonth(entry[0]) && isValue(entry[1])));
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function parseUploaded(value: Partial<UploadedUsage>): UploadedUsage {
	return {
		uploaded: monthEntries(value.uploaded, isString),
		kept: monthEntries(value.kept, isStringList),
		...(value.titles === false ? { titles: false as const } : {}),
	};
}

function parseEnvironment(value: Partial<UsageSyncEnvironment> | undefined, id: string): UsageSyncEnvironment | undefined {
	return value?.id === id && isString(value.name) && isString(value.type) ? { id, name: value.name, type: value.type } : undefined;
}

/** The state of the last run to this repository, whichever environment it was for. */
async function readLastSyncState(dataDir: string, repository: string): Promise<SyncState | undefined> {
	try {
		const state = JSON.parse(await fs.promises.readFile(path.join(dataDir, SYNC_STATE_FILE), 'utf8')) as Partial<SyncState> | null;
		if (state?.repository !== repository || !isString(state.environmentId)) { return undefined; }
		const environment = parseEnvironment(state.environment, state.environmentId);
		return {
			repository,
			environmentId: state.environmentId,
			...(environment ? { environment } : {}),
			...(isString(state.lastRunAt) ? { lastRunAt: state.lastRunAt } : {}),
			...parseUploaded(state),
			...(state.hosts ? { hosts: Object.fromEntries(Object.entries(state.hosts).map(([host, usage]) => [host, parseUploaded(usage)])) } : {}),
		};
	} catch {
		return undefined; // none yet, or unreadable: everything is compared with the repository again
	}
}

/** The state for this destination; a different repository or environment starts empty. */
export async function readSyncState(dataDir: string, repository: string, environmentId: string): Promise<SyncState> {
	const last = await readLastSyncState(dataDir, repository);
	return last?.environmentId === environmentId ? last : { repository, environmentId, uploaded: {} };
}

export async function writeSyncState(dataDir: string, state: SyncState): Promise<void> {
	await replacePrivateFile(path.join(dataDir, SYNC_STATE_FILE), JSON.stringify(state));
}

/** Whether the last run was less than the interval ago. A time in the future (clock change) does not count. */
export function isSyncThrottled(state: SyncState, now: number = Date.now()): boolean {
	const age = now - Date.parse(state.lastRunAt ?? '');
	return age >= 0 && age < SYNC_INTERVAL_MS;
}

type GetToken = () => string | undefined | Promise<string | undefined>;

export interface SyncUploadOptions<State extends UploadedUsage> {
	repository: string;
	environment: UsageSyncEnvironment;
	/** Every row of this machine, all months. */
	rows: readonly UsageSyncRow[];
	state: State;
	/** Called only when there is something to upload. */
	getToken: GetToken;
	saveState: (state: State) => void | Promise<void>;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
	now?: () => Date;
}

export type SyncUploadResult = { status: 'unchanged' } | { status: 'no-credential' } | { status: 'synced'; months: string[] };

const NO_ROWS_HASH = sha256Hex('[]');

/**
 * Months whose file may need an update, newest first so an interrupted run has the latest: the
 * local rows differ from the last upload, or a session that was only kept in the file is back on
 * this machine (possibly with its usage dated in another month, which the rows alone don't show).
 */
function changedMonths(rows: readonly UsageSyncRow[], localSessions: ReadonlySet<string>, { uploaded, kept }: UploadedUsage): Array<[month: string, hash: string]> {
	const byMonth = new Map<string, UsageSyncRow[]>(Object.keys(uploaded).map(month => [month, []]));
	for (const row of rows) {
		const month = monthOf(row.day);
		const monthRows = byMonth.get(month);
		if (monthRows) { monthRows.push(row); } else { byMonth.set(month, [row]); }
	}
	return [...byMonth]
		.map(([month, monthRows]): [string, string] => [month, monthRows.length > 0 ? sha256Hex(JSON.stringify(monthRows)) : NO_ROWS_HASH])
		.filter(([month, hash]) => uploaded[month] !== hash || !kept?.[month] || kept[month].some(session => localSessions.has(session)))
		.sort(([a], [b]) => b.localeCompare(a));
}

/**
 * Without local state (a rebuilt container that kept its transcripts), a stored month can hold a
 * session that is now dated in another one, and no local row points at it. So every month that
 * has a file is looked at once.
 */
async function withStoredMonths<State extends UploadedUsage>(deps: UsageSyncGithubDeps, repository: string, environmentId: string, state: State): Promise<State> {
	if (Object.keys(state.uploaded).length > 0) { return state; }
	const folder = path.posix.dirname(usageSyncPath(environmentId, '0000-00'));
	const months = usageSyncMonths(await listRepositoryFiles(deps, repository, folder));
	return { ...state, uploaded: Object.fromEntries(months.map(month => [month, ''])) };
}

/** Upload the months that changed. The repository is checked to be private before the first write. */
export async function uploadUsage<State extends UploadedUsage>(options: SyncUploadOptions<State>): Promise<SyncUploadResult> {
	const { repository, environment, rows } = options;
	const localSessions = new Set(rows.map(row => row.session));
	if (changedMonths(rows, localSessions, options.state).length === 0) { return { status: 'unchanged' }; }
	const token = await options.getToken();
	if (!token) { return { status: 'no-credential' }; }
	const deps: UsageSyncGithubDeps = { ...options.github, token };
	await assertPrivateRepository(deps, repository);

	const months: string[] = [];
	let state = await withStoredMonths(deps, repository, environment.id, options.state);
	for (const [month, hash] of changedMonths(rows, localSessions, state)) {
		let keptSessions: string[] = [];
		const written = await updateRepositoryFile(deps, repository, usageSyncPath(environment.id, month), `usage: ${environment.id} ${month}`, storedText => {
			const stored = storedText === undefined ? undefined : parseUsageSyncFile(storedText);
			if (stored && stored.month !== month) { throw new Error(`the stored usage file for ${month} holds another month`); }
			const merged = mergeUsageRows(stored?.rows ?? [], rows, month);
			keptSessions = [...new Set(merged.map(row => row.session).filter(session => !localSessions.has(session)))];
			if (JSON.stringify(merged) === JSON.stringify(stored?.rows ?? [])) { return undefined; }
			return serializeUsageSyncFile({ version: USAGE_SYNC_VERSION, environment, month, updatedAt: (options.now?.() ?? new Date()).toISOString(), rows: merged });
		});
		if (written) { months.push(month); }
		// Saved per month, so a run that is cut short continues where it stopped.
		state = { ...state, uploaded: { ...state.uploaded, [month]: hash }, kept: { ...state.kept, [month]: keptSessions } };
		await options.saveState(state);
	}
	return months.length > 0 ? { status: 'synced', months } : { status: 'unchanged' };
}

export interface UsageSyncRun {
	/** `cli`, or the name of the editor. */
	host: string;
	repository: string;
	/** Where the installation ID, state and lock are: `~/.ai-engineering-fluency`. */
	dataDir: string;
	env: NodeJS.ProcessEnv;
	hostname: string;
	exists?: (file: string) => Promise<boolean>;
	/** Run even if the last one was less than 15 minutes ago. */
	force?: boolean;
	/** How long to wait for a run that is busy. */
	lockWaitMs?: number;
	/** Whether this host's settings allow titles. */
	titles: boolean;
	collectRows: (withTitles: boolean) => Promise<{ rows: UsageSyncRow[]; unreadable?: number }>;
	getToken: GetToken;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
	now?: () => Date;
}

export type UsageSyncRunResult = (SyncUploadResult | { status: 'throttled' } | { status: 'busy' }) & { environment?: UsageSyncEnvironment; unreadable?: number };

const fileExists = (file: string): Promise<boolean> => fs.promises.access(file).then(() => true, () => false);

async function acquireLock(lockPath: string, waitMs: number): Promise<boolean> {
	const deadline = Date.now() + waitMs;
	while (!await tryAcquirePidLock(lockPath)) {
		if (Date.now() >= deadline) { return false; }
		await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
	}
	return true;
}

/** An environment as its own files in the repository describe it. */
async function uploadedEnvironment(run: UsageSyncRun, environmentId: string): Promise<UsageSyncEnvironment | undefined> {
	const token = await run.getToken();
	if (!token) { throw new Error('no GitHub credential'); }
	const deps: UsageSyncGithubDeps = { ...run.github, token };
	const folder = `${path.posix.dirname(usageSyncPath(environmentId, '0000-00'))}/`;
	const file = (await listRepositoryTree(deps, run.repository)).filter(item => item.path.startsWith(folder)).pop();
	return file ? parseEnvironment(parseUsageSyncFile(await readRepositoryBlob(deps, run.repository, file.sha)).environment, environmentId) : undefined;
}

/**
 * The environment to upload as. VS Code can miss a name that is only set in a shell profile. It
 * then continues under the one of the last sync from here, or one machine would become two. The
 * type must match, because a container can have the data directory of its host mounted.
 */
async function environmentOfRun(run: UsageSyncRun, detected: UsageSyncEnvironment, last: SyncState | undefined): Promise<UsageSyncEnvironment> {
	if (run.host === 'cli' || !last || last.environmentId === detected.id || run.env[SYNC_ENVIRONMENT_ENV]?.trim()) { return detected; }
	const known = last.environment ?? await uploadedEnvironment(run, last.environmentId);
	return known?.type === detected.type ? known : detected;
}

/** Sync once: skipped while another run is busy, or when the last one of either host was less than 15 minutes ago. */
export async function runUsageSync(run: UsageSyncRun): Promise<UsageSyncRunResult> {
	const lockPath = path.join(run.dataDir, SYNC_LOCK_FILE);
	if (!await acquireLock(lockPath, run.lockWaitMs ?? 0)) { return { status: 'busy' }; }
	try {
		return await runLocked(run);
	} finally {
		await releasePidLock(lockPath);
	}
}

async function runLocked(run: UsageSyncRun): Promise<UsageSyncRunResult> {
	const { dataDir, repository, github, getToken } = run;
	const now = run.now ?? (() => new Date());
	// Both under the lock: a first run creates the environment's ID, and a run that just
	// finished may have changed the state.
	const detected = await detectSyncEnvironment({ env: run.env, hostname: run.hostname, exists: run.exists ?? fileExists, installationId: () => ensureInstallationId(dataDir) });
	const environment = await environmentOfRun(run, detected, await readLastSyncState(dataDir, repository));
	const previous = await readSyncState(dataDir, repository, environment.id);
	if (!run.force && isSyncThrottled(previous, now().getTime())) { return { status: 'throttled' }; }

	const isCli = run.host === 'cli';
	const { [run.host]: hostEntry, ...otherHosts } = previous.hosts ?? {};
	const own = isCli ? previous : hostEntry;
	const others = [...Object.values(otherHosts), ...(isCli ? [] : [previous])];
	const initial: UploadedUsage = { uploaded: own?.uploaded ?? {}, kept: own?.kept, titles: run.titles ? undefined : false };
	let state: SyncState = { ...previous, environment, lastRunAt: now().toISOString() };
	const save = async (usage: UploadedUsage): Promise<void> => {
		state = isCli ? { ...state, ...usage } : { ...state, hosts: { ...state.hosts, [run.host]: usage } };
		await writeSyncState(dataDir, state);
	};
	// Saved before the work, so a failing sync is not retried on every statusline refresh.
	await save(initial);
	try {
		const { rows, unreadable } = await run.collectRows(run.titles && others.every(host => host.titles !== false));
		const result = await uploadUsage({ repository, environment, rows, state: initial, getToken, saveState: save, github, now });
		return { ...result, environment, unreadable };
	} catch (error) {
		// The CLI may have a credential that works, so a failure here must not make it wait.
		if (!isCli) { await writeSyncState(dataDir, { ...state, lastRunAt: previous.lastRunAt }); }
		throw error;
	}
}
