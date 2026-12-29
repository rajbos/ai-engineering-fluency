/**
 * Uploads this machine's usage to the user's private repository in the background, like the CLI's
 * `sync` (src/usageSyncUpload.ts has the shared work). Design: docs/specs/private-repo-sync.md.
 *
 * Off until the user turns on `aiEngineeringFluency.usageSync.upload`; the repository setting alone
 * only reads. It runs after a refresh in the window that led it, the only one that is sure to have
 * read every changed session. It never brings up a sign-in prompt, and the token is not stored or logged.
 */
import * as os from 'os';
import * as vscode from 'vscode';
import { getDataDirPath } from '../../../src/dataDir';
import { parseSyncRepository, type UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { runUsageSync, SYNC_INTERVAL_MS, syncTitlesEnabled, type UsageSyncRunResult } from '../../../src/usageSyncUpload';
import { localUsageRows, type LocalUsageHost } from './localUsageRows';
import { getSyncedUsageToken, usageSyncSetting } from './usageSyncAccess';

export interface UsageUploaderHost extends LocalUsageHost {
	/** Set when the user disconnected GitHub here. */
	readonly github: { readonly _githubSignedOutByUser: boolean };
	isSampleDataModeActive(): boolean;
	log(message: string): void;
}

/** The uploader's outside effects, injectable so tests drive it without VS Code or the network. */
export interface UsageUploaderDeps {
	enabled(): boolean;
	repositorySetting(): string;
	titles(): boolean;
	/** A GitHub token with the `repo` scope, found without a prompt. */
	getToken(): Promise<string | undefined>;
	/** Name of this editor in the shared state. */
	editor: string;
	homeDir: string;
	hostname: string;
	env: NodeJS.ProcessEnv;
	exists?: (file: string) => Promise<boolean>;
	now?: () => Date;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
}

export function createDefaultUsageUploaderDeps(): UsageUploaderDeps {
	return {
		enabled: () => usageSyncSetting('upload', false),
		repositorySetting: () => usageSyncSetting('repository', ''),
		titles: () => usageSyncSetting('uploadTitles', true) && syncTitlesEnabled(),
		getToken: () => getSyncedUsageToken(false),
		editor: vscode.env.uriScheme || 'vscode',
		homeDir: os.homedir(),
		hostname: os.hostname(),
		env: process.env,
	};
}

export class UsageUploader {
	private readonly deps: UsageUploaderDeps;
	private running = false;
	/** The shared state does not record a failure, so that the CLI need not wait; this window still does. */
	private retryAt = 0;
	/** Why the last upload from this window failed, for the Environments tab. */
	lastError: string | undefined;

	constructor(private readonly host: UsageUploaderHost, deps?: UsageUploaderDeps) {
		this.deps = deps ?? createDefaultUsageUploaderDeps();
	}

	private now(): number { return (this.deps.now?.() ?? new Date()).getTime(); }

	private repository(): string | undefined {
		if (!this.deps.enabled() || this.host.isSampleDataModeActive() || this.host.github._githubSignedOutByUser) { return undefined; }
		return parseSyncRepository(this.deps.repositorySetting());
	}

	/** Upload the sessions of a finished refresh. Never throws. Returns what happened, or undefined when it is off or can't run. */
	async upload(files: readonly string[]): Promise<UsageSyncRunResult['status'] | 'failed' | undefined> {
		const repository = this.repository();
		if (!repository || this.running || this.now() < this.retryAt) { return undefined; }
		this.running = true;
		try {
			const { deps } = this;
			// Before the run is recorded: without access the CLI must not have to wait for this one.
			const token = await deps.getToken();
			if (!token) { return 'no-credential'; }
			const result = await runUsageSync({
				host: deps.editor,
				repository,
				dataDir: getDataDirPath(deps.homeDir),
				env: deps.env,
				hostname: deps.hostname,
				exists: deps.exists,
				titles: deps.titles(),
				collectRows: async titles => ({ rows: await localUsageRows(this.host, { homeDir: deps.homeDir, files, titles }) }),
				// Read again here: the user can turn this off while the sessions are collected.
				getToken: () => (this.repository() === repository ? token : undefined),
				github: deps.github,
				now: deps.now,
			});
			if (result.status === 'synced') { this.host.log(`Usage upload: ${result.months.length} month(s) updated`); }
			if (result.status === 'synced' || result.status === 'unchanged') { this.lastError = undefined; }
			return result.status;
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : 'unknown error';
			this.retryAt = this.now() + SYNC_INTERVAL_MS;
			// Not the message: it can hold the repository's name, and this log ends up in issues.
			this.host.log(`Usage upload: failed (${error instanceof Error ? error.name : 'unknown error'})`);
			return 'failed';
		} finally {
			this.running = false;
		}
	}
}
