/**
 * The Diagnostics "Environments" tab's host side: this machine's usage together with what the
 * other machines and containers uploaded to the user's private GitHub repository. Reads only; the
 * upload is usageUploader.ts, with a setting of its own. Design: docs/specs/private-repo-sync.md.
 *
 * Until `aiEngineeringFluency.usageSync.repository` is set the tab only offers the setup
 * (syncedUsageSetup.ts), and GitHub is not asked before the user clicks. After that this service asks it
 * only while the tab is open; syncedTotals.ts does for the totals. The credential is VS Code's own GitHub session with the `repo` scope, found
 * silently; VS Code's consent prompt appears only after a click. It is never stored, logged or
 * posted. Fetching, combining and counting are the CLI's shared code (src/usageSyncReport.ts).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getDataDirPath } from '../../../src/dataDir';
import { getTimeWindowStartDayKey } from '../../../src/timeWindows';
import type { UsageSyncEnvironment, UsageSyncRow } from '../../../src/usageSync';
import { detectSyncEnvironment, INSTALLATION_ID_FILE, lastSyncedEnvironmentId, matchThisMachine, parseInstallationId, SYNC_STATE_FILE } from '../../../src/usageSyncEnvironment';
import { parseSyncRepository, type UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { buildSyncedUsageReport, loadSyncedUsage, parseSyncedUsageCopy, usageByEnvironment, type LoadedSyncedUsage, type SyncedUsageCopy } from '../../../src/usageSyncReport';
import { syncTitlesEnabled } from '../../../src/usageSyncUpload';
import { replacePrivateFile } from '../../../src/utils/privateFs';
import type { PanelSlots } from '../panels/panelSlots';
import type { SyncedUsageTab, SyncedUsageView } from '../syncedUsageView';
import { localUsageRows, type LocalUsageHost } from './localUsageRows';
import { chooseSyncRepository, createDefaultSyncedUsageSetupDeps, type SyncedUsageSetupDeps } from './syncedUsageSetup';
import { getSyncedUsageToken, syncedUsageCopyPath, usageSyncSetting } from './usageSyncAccess';

/** What {@link SyncedUsageService} needs from the extension; `CopilotTokenTracker` provides it. */
export interface SyncedUsageServiceHost extends LocalUsageHost {
	readonly panels: Pick<PanelSlots, 'diagnostics'>;
	/** Set when the user disconnected GitHub here. */
	readonly github: { readonly _githubSignedOutByUser: boolean };
	readonly usageUploader: { readonly lastError: string | undefined };
	readonly context: { readonly globalStorageUri: vscode.Uri };
	/** Whether this machine's sessions are still being read. */
	readonly statsLoading: { readonly active: boolean; whenSettled(): Promise<void> };
	isSampleDataModeActive(): boolean;
	log(message: string): void;
}

/** The settings the tab has a button for. */
export type SyncedUsageSwitch = 'upload' | 'includeInTotals';

/** The service's outside effects, injectable so tests drive it without VS Code or the network. */
export interface SyncedUsageDeps {
	/** The setting as the user typed it. */
	repositorySetting(): string;
	uploadSetting(): { enabled: boolean; titles: boolean };
	/** Whether the usage of other environments counts in this extension's totals. */
	totalsSetting(): boolean;
	/** Turn the upload, or counting in the totals, on or off at user level. */
	saveSetting(name: SyncedUsageSwitch, enabled: boolean): Promise<void>;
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

export function createDefaultSyncedUsageDeps(host: SyncedUsageServiceHost): SyncedUsageDeps {
	return {
		repositorySetting: () => usageSyncSetting('repository', ''),
		uploadSetting: () => ({ enabled: usageSyncSetting('upload', false), titles: usageSyncSetting('uploadTitles', true) && syncTitlesEnabled() }),
		totalsSetting: () => usageSyncSetting('includeInTotals', true),
		saveSetting: async (name, enabled) => { await vscode.workspace.getConfiguration('aiEngineeringFluency').update(`usageSync.${name}`, enabled, vscode.ConfigurationTarget.Global); },
		getToken: getSyncedUsageToken,
		readText: file => fs.promises.readFile(file, 'utf8').catch(() => undefined),
		writePrivate: replacePrivateFile,
		exists: file => fs.promises.access(file).then(() => true, () => false),
		env: process.env,
		hostname: os.hostname(),
		homeDir: os.homedir(),
		now: () => new Date(),
		post: view => { void host.panels.diagnostics?.webview.postMessage({ command: 'syncedUsage', view }); },
		setup: createDefaultSyncedUsageSetupDeps(),
	};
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
		const post = (view: SyncedUsageView): void => { if (load === this.latest) { this.deps.post({ ...view, ...(repository ? { repository } : {}), upload: this.uploadStatus(), totals: this.totalsStatus() }); } };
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

	/** Why the last click on a button that changes a setting could not be saved; cleared by the next one. */
	private saveError: { name: SyncedUsageSwitch; text: string } | undefined;

	private saveErrorOf(name: SyncedUsageSwitch): string | undefined {
		return this.saveError?.name === name ? this.saveError.text : undefined;
	}

	private totalsStatus(): SyncedUsageView['totals'] {
		const error = this.saveErrorOf('includeInTotals');
		return { included: this.deps.totalsSetting(), ...(error ? { error } : {}) };
	}

	private uploadStatus(): SyncedUsageView['upload'] {
		const { enabled, titles } = this.deps.uploadSetting();
		const { lastError } = this.host.usageUploader;
		const error = this.saveErrorOf('upload') ?? (enabled ? lastError : undefined);
		return { enabled, titles, ...(error ? { error } : {}) };
	}

	/** Turn the upload of this machine's usage, or counting other environments in the totals, on or off. Only called for a click. */
	async setSwitch(name: SyncedUsageSwitch, enabled: boolean): Promise<void> {
		if (this.tab() !== 'usage') { return; }
		this.saveError = undefined;
		try {
			await this.deps.saveSetting(name, enabled);
		} catch (error) {
			// VS Code refuses a setting its loaded manifest does not list, e.g. after the extension updated without a reload.
			this.host.log(`Synced usage: could not save the ${name} setting (${error instanceof Error ? error.name : 'unknown error'})`);
			this.saveError = { name, text: 'the setting could not be saved. Reload the VS Code window so it loads the installed version of this extension, then try again.' };
		}
		await this.load();
	}

	private async loadFrom(repository: string, prompt: boolean, post: (view: SyncedUsageView) => void): Promise<void> {
		const { deps } = this;
		const copyPath = syncedUsageCopyPath(this.host.context.globalStorageUri);
		const since = getTimeWindowStartDayKey('last30', deps.now());
		const stored = parseSyncedUsageCopy(await deps.readText(copyPath), repository);
		const [detected, lastSynced, rows] = await Promise.all([this.detectEnvironment(), this.lastSyncedId(repository), localUsageRows(this.host, { homeDir: deps.homeDir, since, titles: false })]);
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
		const { total, environments, repositories, sessions } = buildSyncedUsageReport(usageByEnvironment(copy, thisMachine, rows), since);
		return { since, total, environments, repositories, sessions: sessions.filter(session => !session.thisMachine) };
	}

	/** Read without creating anything: only an upload gives an installation its ID. */
	private async detectEnvironment(): Promise<UsageSyncEnvironment> {
		const { env, hostname, homeDir, readText, exists } = this.deps;
		return detectSyncEnvironment({ env, hostname, exists, installationId: async () => parseInstallationId(await readText(path.join(getDataDirPath(homeDir), INSTALLATION_ID_FILE)) ?? '') ?? '' });
	}

	private async lastSyncedId(repository: string): Promise<string | undefined> {
		return lastSyncedEnvironmentId(await this.deps.readText(path.join(getDataDirPath(this.deps.homeDir), SYNC_STATE_FILE)), repository);
	}
}
