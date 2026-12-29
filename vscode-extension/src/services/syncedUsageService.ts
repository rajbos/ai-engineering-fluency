/**
 * The Diagnostics "Environments" tab's host side: this machine's usage together with what the
 * CLI's `sync` command uploaded from other machines and containers to the user's private GitHub
 * repository. Reads only; nothing is uploaded. Design: docs/specs/private-repo-sync.md.
 *
 * Until `aiEngineeringFluency.usageSync.repository` is set the tab only offers the setup
 * (syncedUsageSetup.ts), and GitHub is not asked before the user clicks. After that it is asked only while
 * the tab is open. The credential is VS Code's own GitHub session with the `repo` scope, found
 * silently; VS Code's consent prompt appears only after a click. It is never stored, logged or
 * posted. Fetching, combining and counting are the CLI's shared code (src/usageSyncReport.ts).
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getDataDirPath } from '../../../src/dataDir';
import { extensionEntryNumbers } from '../../../src/extensionSessionCache';
import { getTimeWindowStartDayKey } from '../../../src/timeWindows';
import type { SessionFileCache } from '../../../src/types';
import { dedupeUsageRows, type UsageSyncEnvironment, type UsageSyncRow } from '../../../src/usageSync';
import { CONTAINER_MARKER_FILES, describeSyncEnvironment, INSTALLATION_ID_FILE, lastSyncedEnvironmentId, matchThisMachine, parseInstallationId, SYNC_STATE_FILE } from '../../../src/usageSyncEnvironment';
import { parseSyncRepository, type UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { buildSyncedUsageReport, loadSyncedUsage, parseSyncedUsageCopy, usageByEnvironment, type LoadedSyncedUsage, type SyncedUsageCopy } from '../../../src/usageSyncReport';
import { buildSessionUsageRows, hasUsageToSync } from '../../../src/usageSyncRows';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { dedupeByNormalizedKeyKeepGreatest } from '../../../src/utils/pathUtils';
import type { PanelSlots } from '../panels/panelSlots';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';
import type { SyncedUsageTab, SyncedUsageView } from '../syncedUsageView';
import { readUserLevelSetting } from '../userLevelSettings';
import { yieldToEventLoop } from '../utils/promises';
import { chooseSyncRepository, createDefaultSyncedUsageSetupDeps, type SyncedUsageSetupDeps } from './syncedUsageSetup';

/** The same scopes as the Copilot Dreaming checks, so one approval covers both. */
export const SYNCED_USAGE_SCOPES = ['read:user', 'repo'];
const COPY_FILE = 'usage-sync-remote.json';
/** Sessions converted between two pauses, so a large cache does not hold up the extension host. */
const SESSIONS_PER_SLICE = 100;

/** What {@link SyncedUsageService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface SyncedUsageServiceHost {
	readonly panels: Pick<PanelSlots, 'diagnostics'>;
	/** Set when the user disconnected GitHub here. */
	readonly github: { readonly _githubSignedOutByUser: boolean };
	readonly cacheManager: { readonly cache: ReadonlyMap<string, SessionFileCache> };
	readonly context: { readonly globalStorageUri: vscode.Uri };
	/** Whether this machine's sessions are still being read. */
	readonly statsLoading: { readonly active: boolean; whenSettled(): Promise<void> };
	getEditorTypeFromPath(filePath: string): string;
	isSampleDataModeActive(): boolean;
	log(message: string): void;
}

/** The service's outside effects, injectable so tests drive it without VS Code or the network. */
export interface SyncedUsageDeps {
	/** The setting as the user typed it. */
	repositorySetting(): string;
	/** A GitHub token with the `repo` scope: silently, or with VS Code's prompt when `prompt`. */
	getToken(prompt: boolean): Promise<string | undefined>;
	/** The file's text, or undefined when it cannot be read. */
	readText(file: string): Promise<string | undefined>;
	writePrivate(file: string, text: string): Promise<void>;
	exists(file: string): Promise<boolean>;
	env: NodeJS.ProcessEnv;
	hostname: string;
	homeDir: string;
	now(): Date;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
	post(view: SyncedUsageView): void;
	setup: SyncedUsageSetupDeps;
}

/** Replaces the file in one step, so another window never reads half of it. */
async function writePrivate(file: string, text: string): Promise<void> {
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
	try {
		await fs.promises.writeFile(temporary, text, { mode: 0o600 });
		await fs.promises.rename(temporary, file);
	} catch (error) {
		await fs.promises.rm(temporary, { force: true });
		throw error;
	}
}

export function createDefaultSyncedUsageDeps(host: SyncedUsageServiceHost): SyncedUsageDeps {
	return {
		repositorySetting: () => String(readUserLevelSetting<unknown>(vscode.workspace.getConfiguration('aiEngineeringFluency'), 'usageSync.repository', '') ?? ''),
		getToken: async prompt => {
			const silent = await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, SYNCED_USAGE_SCOPES, { silent: true });
			if (silent || !prompt) { return silent?.accessToken; }
			// createIfNone rejects when the user declines the consent dialog: treat that as no session.
			try { return (await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, SYNCED_USAGE_SCOPES, { createIfNone: true })).accessToken; } catch { return undefined; }
		},
		readText: file => fs.promises.readFile(file, 'utf8').catch(() => undefined),
		writePrivate,
		exists: file => fs.promises.access(file).then(() => true, () => false),
		env: process.env,
		hostname: os.hostname(),
		homeDir: os.homedir(),
		now: () => new Date(),
		post: view => { void host.panels.diagnostics?.webview.postMessage({ command: 'syncedUsage', view }); },
		setup: createDefaultSyncedUsageSetupDeps(),
	};
}

/** Whether any of the session's usage can fall on or after `since`. */
function reachesPeriod(entry: SessionFileCache, since: string): boolean {
	return toLocalDayKey(new Date(entry.mtime)) >= since || Object.keys(entry.dailyRollups ?? {}).some(day => day >= since);
}

/** This machine's rows since `since`, as the CLI would upload them, from the sessions already parsed. */
export async function localUsageRows(host: Pick<SyncedUsageServiceHost, 'cacheManager' | 'getEditorTypeFromPath'>, since: string, homeDir: string): Promise<UsageSyncRow[]> {
	const rows: UsageSyncRow[] = [];
	const sessions = dedupeByNormalizedKeyKeepGreatest(host.cacheManager.cache, entry => entry.mtime)
		.filter(([, entry]) => !entry.detailsOnly && reachesPeriod(entry, since));
	for (const [index, [file, entry]] of sessions.entries()) {
		if (index > 0 && index % SESSIONS_PER_SLICE === 0) { await yieldToEventLoop(); }
		const session = { ...extensionEntryNumbers(entry, new Date(entry.mtime)), file, editorSource: host.getEditorTypeFromPath(file), syncDetails: entry.lastInteraction ? { lastActivity: entry.lastInteraction } : {} };
		// Titles are left out: this machine's sessions are only counted here, not listed.
		if (hasUsageToSync(session)) { rows.push(...buildSessionUsageRows(session, entry.repository, homeDir, false)); }
	}
	return dedupeUsageRows(rows);
}

export class SyncedUsageService {
	private readonly deps: SyncedUsageDeps;
	/** The newest load; an older one that is still running posts nothing more. */
	private latest = 0;

	constructor(private readonly host: SyncedUsageServiceHost, deps?: SyncedUsageDeps) {
		this.deps = deps ?? createDefaultSyncedUsageDeps(host);
	}

	/** What the tab shows: the setup until a repository is set. No tab with sample data, which must not be mixed with the user's own. */
	tab(): SyncedUsageTab | undefined {
		if (this.host.isSampleDataModeActive()) { return undefined; }
		return this.deps.repositorySetting().trim() === '' ? 'setup' : 'usage';
	}

	/** Let the user choose the repository. Only called for a click: it can bring up VS Code's sign-in prompt. */
	async setUp(): Promise<void> {
		if (!this.tab()) { return; }
		const repository = await chooseSyncRepository({
			...this.deps.setup,
			signedOut: this.host.github._githubSignedOutByUser,
			getToken: () => this.deps.getToken(true),
			github: this.deps.github,
			log: message => this.host.log(message),
		});
		// A new value renders the view again (extension.ts); the same one changes no setting.
		if (repository && repository === this.deps.repositorySetting().trim()) { await this.load(); }
	}

	/**
	 * Post the last known usage at once, then the current one. `prompt` is set only by a click and
	 * lets VS Code ask for access to the user's repositories.
	 */
	async load(prompt = false): Promise<void> {
		if (this.tab() !== 'usage') { return; }
		const load = ++this.latest;
		const post = (view: SyncedUsageView): void => { if (load === this.latest) { this.deps.post(view); } };
		const repository = parseSyncRepository(this.deps.repositorySetting().trim());
		if (!repository) { post({ problem: 'invalid-repository' }); return; }
		try {
			const scanning = this.host.statsLoading.active;
			await this.loadFrom(repository, prompt, post);
			// The numbers of this machine were incomplete: show them again once they are not.
			if (scanning) { void this.host.statsLoading.whenSettled().then(() => (load === this.latest ? this.load() : undefined)); }
		} catch (error) {
			// Not the message: it can hold the repository's name, and this log ends up in issues.
			this.host.log(`Synced usage: could not be shown (${error instanceof Error ? error.name : 'unknown error'})`);
			post({ problem: 'failed' });
		}
	}

	private async loadFrom(repository: string, prompt: boolean, post: (view: SyncedUsageView) => void): Promise<void> {
		const { deps } = this;
		const copyPath = path.join(this.host.context.globalStorageUri.fsPath, COPY_FILE);
		const since = getTimeWindowStartDayKey('last30', deps.now());
		const stored = parseSyncedUsageCopy(await deps.readText(copyPath), repository);
		const [detected, lastSynced, rows] = await Promise.all([this.detectEnvironment(), this.lastSyncedId(repository), localUsageRows(this.host, since, deps.homeDir)]);
		const viewOf = (copy: SyncedUsageCopy): SyncedUsageView => ({
			...(this.host.statsLoading.active ? { scanning: true as const } : {}),
			...(copy.checkedAt ? { checkedAt: copy.checkedAt, report: this.reportOf(copy, matchThisMachine(copy, detected, lastSynced), rows, since) } : {}),
		});
		post({ ...viewOf(stored), refreshing: true });

		if (this.host.github._githubSignedOutByUser) { post({ ...viewOf(stored), problem: 'signed-out' }); return; }
		const loaded = await loadSyncedUsage({
			stored,
			getToken: () => deps.getToken(prompt),
			save: json => deps.writePrivate(copyPath, json),
			github: deps.github,
			now: deps.now(),
		});
		post({ ...viewOf(loaded.copy), ...this.describeOutcome(loaded) });
	}

	private describeOutcome({ problem, unreadable, saveFailed }: LoadedSyncedUsage): SyncedUsageView {
		if (problem?.kind === 'no-credential') { return { problem: 'no-access' }; }
		if (problem) { return { problem: 'failed', detail: problem.error.message }; }
		return { ...(unreadable.length > 0 ? { unreadable: unreadable.length } : {}), ...(saveFailed ? { saveFailed } : {}) };
	}

	private reportOf(copy: SyncedUsageCopy, thisMachine: UsageSyncEnvironment, rows: UsageSyncRow[], since: string): SyncedUsageView['report'] {
		const { total, environments, sessions } = buildSyncedUsageReport(usageByEnvironment(copy, thisMachine, rows), since);
		return { since, total, environments, sessions: sessions.filter(session => !session.thisMachine) };
	}

	/** Read without creating anything: only `sync` gives an installation its ID. */
	private async detectEnvironment(): Promise<UsageSyncEnvironment> {
		const { env, hostname, homeDir } = this.deps;
		const [id, ...markers] = await Promise.all([
			this.deps.readText(path.join(getDataDirPath(homeDir), INSTALLATION_ID_FILE)),
			...CONTAINER_MARKER_FILES.map(file => this.deps.exists(file)),
		]);
		return describeSyncEnvironment({ env, hostname, hasContainerMarker: () => markers.includes(true), installationId: () => parseInstallationId(id ?? '') ?? '' });
	}

	private async lastSyncedId(repository: string): Promise<string | undefined> {
		return lastSyncedEnvironmentId(await this.deps.readText(path.join(getDataDirPath(this.deps.homeDir), SYNC_STATE_FILE)), repository);
	}
}
