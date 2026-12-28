/**
 * The parts of `sync` around the session walk: settings from the environment, the credential
 * lookup, the local state that throttles runs, and the upload itself. The file format and merge
 * rules are shared (src/usageSync.ts), as are the GitHub calls (src/usageSyncGithub.ts).
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	isUsageMonth,
	mergeUsageRows,
	monthOf,
	parseUsageSyncFile,
	serializeUsageSyncFile,
	sha256Hex,
	syncEnvironmentId,
	usageSyncMonths,
	usageSyncPath,
	USAGE_SYNC_VERSION,
	type UsageSyncEnvironment,
	type UsageSyncRow,
} from '../../src/usageSync';
import { assertPrivateRepository, listRepositoryFiles, parseSyncRepository, updateRepositoryFile, type UsageSyncGithubDeps } from '../../src/usageSyncGithub';
import { trustedExecutable } from '../../src/utils/trustedExecutable';
import { writeFileAtomic } from './cliCache';
import { getCacheDir } from './dataDir';
import { mkdirPrivateSync } from './privateFsSync';

export const SYNC_REPO_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_REPO';
export const SYNC_TOKEN_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_TOKEN';
export const SYNC_ENVIRONMENT_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT';
const SYNC_TITLES_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_TITLES';

export const SYNC_INTERVAL_MS = 15 * 60_000;
const CREDENTIAL_TIMEOUT_MS = 5_000;

/** The repository to sync to; undefined when sync is not set up. Throws on an unusable value. */
export function syncRepositoryFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env[SYNC_REPO_ENV]?.trim();
	if (!raw) { return undefined; }
	const repository = parseSyncRepository(raw);
	if (!repository) { throw new Error(`${SYNC_REPO_ENV} must be <owner>/<repository>`); }
	return repository;
}

/** The repository to sync to. Throws when sync is not set up. */
export function requireSyncRepository(env: NodeJS.ProcessEnv = process.env): string {
	const repository = syncRepositoryFromEnv(env);
	if (!repository) { throw new Error(`Sync is off. Set ${SYNC_REPO_ENV}=<owner>/<repository> to a private GitHub repository you own.`); }
	return repository;
}

/** Whether session titles are uploaded. A title can say what a prompt was about, so it can be turned off. */
export function syncTitlesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !['0', 'false', 'off', 'no'].includes((env[SYNC_TITLES_ENV] ?? '').trim().toLowerCase());
}

function environmentType(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string {
	if (env.CODESPACES === 'true') { return 'codespace'; }
	if (env.GITHUB_ACTIONS === 'true' || env.CI === 'true') { return 'ci'; }
	if (env.REMOTE_CONTAINERS === 'true' || env.DEVCONTAINER === 'true') { return 'devcontainer'; }
	if (env.KUBERNETES_SERVICE_HOST || env.container || exists('/.dockerenv') || exists('/run/.containerenv')) { return 'container'; }
	return env.WSL_DISTRO_NAME ? 'wsl' : 'local';
}

const INSTALLATION_ID = /^[0-9a-f]{32}$/;

function installationIdPath(): string { return path.join(getCacheDir(), 'usage-sync-id'); }

/** The random ID of this installation, or undefined when there is none yet or it is damaged. Changes nothing. */
export function storedInstallationId(filePath: string = installationIdPath()): string | undefined {
	try {
		const stored = fs.readFileSync(filePath, 'utf8').trim();
		return INSTALLATION_ID.test(stored) ? stored : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The random ID of this installation, created when there is none. Only call this while holding the
 * sync lock: two first runs could otherwise each create one and upload the same usage twice. Kept
 * apart from the sync state, which users delete to upload everything again.
 */
export function ensureInstallationId(filePath: string = installationIdPath()): string {
	const stored = storedInstallationId(filePath);
	if (stored) { return stored; }
	const created = randomBytes(16).toString('hex');
	mkdirPrivateSync(path.dirname(filePath));
	writeFileAtomic(filePath, created);
	return created;
}

/**
 * Where this is running: a name the user chose, else the codespace's or the host's. A chosen name
 * is the whole identity, so a rebuilt container continues under it. Hostnames are not unique (WSL
 * has the one of Windows), so there the type and the installation count too. By default an
 * installation without an ID gets one, which needs the sync lock.
 */
export function detectSyncEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	hostname: string = os.hostname(),
	exists: (file: string) => boolean = fs.existsSync,
	installationId: () => string = ensureInstallationId,
): UsageSyncEnvironment {
	const type = environmentType(env, exists);
	const unique = env[SYNC_ENVIRONMENT_ENV]?.trim() || (type === 'codespace' && env.CODESPACE_NAME?.trim());
	if (unique) { return { id: syncEnvironmentId(unique), name: unique, type }; }
	const name = hostname || type;
	return { id: syncEnvironmentId(name, `${type}\n${installationId()}`), name, type };
}

function usableToken(value: string | undefined): string | undefined {
	const token = value?.trim();
	return token && /^[\x21-\x7e]+$/.test(token) ? token : undefined;
}

export type RunGitCredential = (input: string, env: NodeJS.ProcessEnv) => string;

const runGitCredential: RunGitCredential = (input, env) => execFileSync(trustedExecutable('git'), ['credential', 'fill'], {
	input,
	env,
	// Not the current folder: a repository's own config could name another credential helper.
	cwd: os.homedir(),
	encoding: 'utf8',
	stdio: ['pipe', 'pipe', 'ignore'],
	timeout: CREDENTIAL_TIMEOUT_MS,
	windowsHide: true,
});

/**
 * The credential for the upload, read on every run and never stored: the sync token, else what
 * git would use for this repository. `GH_TOKEN` and `GITHUB_TOKEN` are not read on purpose.
 */
export function resolveSyncToken(repository: string, env: NodeJS.ProcessEnv = process.env, run: RunGitCredential = runGitCredential): string | undefined {
	// A token that was set but is malformed must not fall back to git's, which can often do much more.
	if (env[SYNC_TOKEN_ENV]?.trim()) { return usableToken(env[SYNC_TOKEN_ENV]); }
	// Every way git and its helpers can ask a question is off: this runs from hooks.
	const gitEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
	delete gitEnv.GIT_DIR;
	delete gitEnv.GIT_WORK_TREE;
	try {
		const output = run(`protocol=https\nhost=github.com\npath=${repository}.git\n\n`, gitEnv);
		return usableToken(/^password=(.*)$/m.exec(output)?.[1]);
	} catch {
		return undefined;
	}
}

export interface SyncState {
	repository: string;
	environmentId: string;
	/** When a run last started, whether it worked or not. */
	lastRunAt?: string;
	/** Hash per month of the local rows that were last uploaded. */
	uploaded: Record<string, string>;
	/** Per month, the sessions its file still holds although this machine no longer had them. */
	kept?: Record<string, string[]>;
}

export function syncStatePath(): string { return path.join(getCacheDir(), 'usage-sync.json'); }

/** The entries of a stored per-month record that are usable. Months become part of a request URL, so nothing else gets through. */
function monthEntries<T>(record: unknown, isValue: (value: unknown) => value is T): Record<string, T> {
	if (typeof record !== 'object' || record === null) { return {}; }
	return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, T] => isUsageMonth(entry[0]) && isValue(entry[1])));
}

const isString = (value: unknown): value is string => typeof value === 'string';
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

/** The state for this destination; a different repository or environment starts empty. */
export function readSyncState(repository: string, environmentId: string, filePath: string = syncStatePath()): SyncState {
	try {
		const state = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<SyncState> | null;
		if (state?.repository === repository && state.environmentId === environmentId) {
			return {
				repository, environmentId,
				...(isString(state.lastRunAt) ? { lastRunAt: state.lastRunAt } : {}),
				uploaded: monthEntries(state.uploaded, isString),
				kept: monthEntries(state.kept, isStringList),
			};
		}
	} catch { /* none yet, or unreadable: everything is compared with the repository again */ }
	return { repository, environmentId, uploaded: {} };
}

export function writeSyncState(state: SyncState, filePath: string = syncStatePath()): void {
	mkdirPrivateSync(path.dirname(filePath));
	writeFileAtomic(filePath, JSON.stringify(state));
}

/** Whether the last run was less than the interval ago. A time in the future (clock change) does not count. */
export function isSyncThrottled(state: SyncState, now: number = Date.now()): boolean {
	const age = now - Date.parse(state.lastRunAt ?? '');
	return age >= 0 && age < SYNC_INTERVAL_MS;
}

export interface SyncUploadOptions {
	repository: string;
	environment: UsageSyncEnvironment;
	/** Every row of this machine, all months. */
	rows: readonly UsageSyncRow[];
	state: SyncState;
	/** Called only when there is something to upload. */
	getToken: () => string | undefined;
	saveState: (state: SyncState) => void;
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
function changedMonths(rows: readonly UsageSyncRow[], localSessions: ReadonlySet<string>, { uploaded, kept }: SyncState): Array<[month: string, hash: string]> {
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
async function withStoredMonths(deps: UsageSyncGithubDeps, repository: string, environmentId: string, state: SyncState): Promise<SyncState> {
	if (Object.keys(state.uploaded).length > 0) { return state; }
	const folder = path.posix.dirname(usageSyncPath(environmentId, '0000-00'));
	const months = usageSyncMonths(await listRepositoryFiles(deps, repository, folder));
	return { ...state, uploaded: Object.fromEntries(months.map(month => [month, ''])) };
}

/** Upload the months that changed. The repository is checked to be private before the first write. */
export async function uploadUsage(options: SyncUploadOptions): Promise<SyncUploadResult> {
	const { repository, environment, rows } = options;
	const localSessions = new Set(rows.map(row => row.session));
	if (changedMonths(rows, localSessions, options.state).length === 0) { return { status: 'unchanged' }; }
	const token = options.getToken();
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
		options.saveState(state);
	}
	return months.length > 0 ? { status: 'synced', months } : { status: 'unchanged' };
}
