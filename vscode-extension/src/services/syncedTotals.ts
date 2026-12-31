/**
 * The sessions of the user's other environments, for the totals in the status bar, Details and Chart.
 * Design: docs/specs/private-repo-sync.md.
 *
 * Reads the copy of the private usage repository that the Environments tab shows, and keeps it current
 * in the window that led a refresh. It never brings up a sign-in prompt, and the token is not stored
 * or logged. Sessions this machine has are never taken from the repository, so an upload is not
 * counted twice. The other way round, nothing here reaches an upload: those read the session files.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../../src/types';
import { syncSessionId } from '../../../src/usageSync';
import { parseSyncRepository, type UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { loadSyncedUsage, parseSyncedUsageCopy, type SyncedUsageCopy } from '../../../src/usageSyncReport';
import { syncedSessionsElsewhere, type SyncedSession } from '../../../src/usageSyncTotals';
import { SYNC_INTERVAL_MS } from '../../../src/usageSyncUpload';
import { replacePrivateFile } from '../../../src/utils/privateFs';
import type { UsageHistoryStore } from '../usageHistoryStore';
import { getSyncedUsageToken, syncedUsageCopyPath, usageSyncSetting } from './usageSyncAccess';

/** What {@link SyncedTotals} needs from the extension; `CopilotTokenTracker` provides it. */
export interface SyncedTotalsHost {
	readonly cacheManager: { readonly cache: ReadonlyMap<string, SessionFileCache>; readonly usageHistory: Pick<UsageHistoryStore, 'toAggregateInputs'> };
	readonly context: { readonly globalStorageUri: vscode.Uri };
	/** Set when the user disconnected GitHub here. */
	readonly github: { readonly _githubSignedOutByUser: boolean };
	readonly refresher: { updateTokenStats(silent?: boolean): Promise<unknown> };
	isSampleDataModeActive(): boolean;
	log(message: string): void;
}

/** The outside effects, injectable so tests drive it without VS Code or the network. */
export interface SyncedTotalsDeps {
	enabled(): boolean;
	repositorySetting(): string;
	/** A GitHub token with the `repo` scope, found without a prompt. */
	getToken(): Promise<string | undefined>;
	/** When the file was last changed, or undefined when there is none. */
	modifiedAt(file: string): Promise<number | undefined>;
	readText(file: string): Promise<string | undefined>;
	writePrivate(file: string, text: string): Promise<void>;
	homeDir: string;
	now(): Date;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
}

export function createDefaultSyncedTotalsDeps(): SyncedTotalsDeps {
	return {
		enabled: () => usageSyncSetting('includeInTotals', true),
		repositorySetting: () => usageSyncSetting('repository', ''),
		getToken: () => getSyncedUsageToken(false),
		modifiedAt: file => fs.promises.stat(file).then(stat => stat.mtimeMs, () => undefined),
		readText: file => fs.promises.readFile(file, 'utf8').catch(() => undefined),
		writePrivate: replacePrivateFile,
		homeDir: os.homedir(),
		now: () => new Date(),
	};
}

export class SyncedTotals {
	private readonly deps: SyncedTotalsDeps;
	private loaded: { repository: string; modifiedAt: number; copy: SyncedUsageCopy } | undefined;
	/** Session IDs are hashes of paths, and the same thousands of paths come by on every refresh. */
	private readonly ids = new Map<string, string>();
	/** The files of the last totals; an outdated cache entry can be gone before they are added up again. */
	private counted: readonly string[] = [];
	private refreshing = false;
	/** When this window may ask GitHub for this repository again, also after a failure or without access. */
	private next: { repository: string; at: number } | undefined;

	constructor(private readonly host: SyncedTotalsHost, deps?: SyncedTotalsDeps) {
		this.deps = deps ?? createDefaultSyncedTotalsDeps();
	}

	/** The repository to count, or undefined when it is off, not set up, or the numbers on show are sample data. */
	private repository(): string | undefined {
		if (this.host.isSampleDataModeActive() || !this.deps.enabled()) { return undefined; }
		return parseSyncRepository(this.deps.repositorySetting().trim());
	}

	private copyPath(): string { return syncedUsageCopyPath(this.host.context.globalStorageUri); }

	/** Read the copy when it changed; every window has its own memory of the one file. Never throws. */
	async load(): Promise<void> {
		const repository = this.repository();
		if (!repository) { this.loaded = undefined; return; }
		try {
			const modifiedAt = await this.deps.modifiedAt(this.copyPath());
			if (modifiedAt === undefined) { this.loaded = undefined; return; }
			if (this.loaded?.repository === repository && this.loaded.modifiedAt === modifiedAt) { return; }
			this.loaded = { repository, modifiedAt, copy: parseSyncedUsageCopy(await this.deps.readText(this.copyPath()), repository) };
		} catch (error) {
			this.logFailure('read', error);
		}
	}

	/** The sessions to add to this machine's. `files` are the ones a new total has counted itself. */
	sessions(files?: readonly string[]): SyncedSession[] {
		if (files) { this.counted = files; }
		if (!this.loaded || this.loaded.repository !== this.repository()) { return []; }
		return syncedSessionsElsewhere(this.loaded.copy, this.localSessions());
	}

	private localSessions(): Set<string> {
		const { cache, usageHistory } = this.host.cacheManager;
		const local = new Set(this.counted.map(file => this.idOf(file)));
		// An entry with only the details of a session has no numbers, so it does not count here yet.
		for (const [file, entry] of cache) { if (!entry.detailsOnly) { local.add(this.idOf(file)); } }
		for (const { sessionFile } of usageHistory.toAggregateInputs([], () => '', 0)) { if (sessionFile) { local.add(this.idOf(sessionFile)); } }
		return local;
	}

	private idOf(file: string): string {
		let id = this.ids.get(file);
		if (!id) { id = syncSessionId(file, this.deps.homeDir); this.ids.set(file, id); }
		return id;
	}

	/**
	 * Ask GitHub for new uploads, at most every 15 minutes for all windows together. The next refresh
	 * counts them; only the first copy is worth one of its own. Never throws.
	 */
	async refresh(): Promise<void> {
		const repository = this.repository();
		if (!repository || this.refreshing || this.host.github._githubSignedOutByUser) { return; }
		if (this.next?.repository === repository && this.deps.now().getTime() < this.next.at) { return; }
		this.refreshing = true;
		try {
			if (await this.fetchedFirstCopy(repository)) { await this.host.refresher.updateTokenStats(true); }
		} catch (error) {
			this.logFailure('checked with GitHub', error);
		} finally {
			this.refreshing = false;
		}
	}

	/** Fetch what changed, unless a window just did. Returns whether there was no copy before. */
	private async fetchedFirstCopy(repository: string): Promise<boolean> {
		await this.load();
		const now = this.deps.now();
		const stored = this.loaded?.repository === repository ? this.loaded.copy : parseSyncedUsageCopy(undefined, repository);
		const age = stored.checkedAt ? now.getTime() - Date.parse(stored.checkedAt) : Infinity;
		if (age >= 0 && age < SYNC_INTERVAL_MS) { return false; }
		this.next = { repository, at: now.getTime() + SYNC_INTERVAL_MS };
		const { problem, saveFailed } = await loadSyncedUsage({
			stored, now, github: this.deps.github,
			getToken: () => this.deps.getToken(),
			save: json => this.deps.writePrivate(this.copyPath(), json),
		});
		if (problem?.kind === 'failed') { this.logFailure('checked with GitHub', problem.error); }
		return !problem && !stored.checkedAt && !saveFailed;
	}

	/** Not the message: it can hold the repository's name, and this log ends up in issues. */
	private logFailure(what: string, error: unknown): void {
		this.host.log(`Synced totals: could not be ${what} (${error instanceof Error ? error.name : 'unknown error'})`);
	}
}
