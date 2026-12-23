/**
 * Collects the AI Credit gap ledger once a day while VS Code runs, so the Billing tab's ledger
 * keeps filling without a scheduled task running the CLI. A quota reading cannot be taken after
 * the fact, so a day without one is lost; GitHub activity can be read later, so each run reaches
 * back to the day of the last reading and picks up the days the editor was closed.
 *
 * The run itself is the CLI's (`collectCreditLedger` in src/creditLedgerCollect.ts), under the
 * same lock file, so the CLI and several VS Code windows never overwrite each other's run.
 * Setting `aiEngineeringFluency.creditLedger.dailyCollection`: `auto` (default) collects only
 * once a ledger exists, i.e. after the CLI was run once; `on` also starts one; `off` never runs.
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import { getDataDirPath } from '../../../src/dataDir';
import { getGitHubAuthProviderId } from '../githubApiConfig';
import { sessionDailyCopilotCredits, type SessionCreditSource } from '../../../src/creditLedger';
import {
	collectCreditLedger,
	creditLedgerPath,
	dailyCollectionSinceDay,
	isDailyCollectionDue,
	loadCreditLedgerFile,
	saveCreditLedgerFile,
	withCreditLedgerLock,
} from '../../../src/creditLedgerCollect';
import type { GithubDeps } from '../../../src/creditLedgerGithub';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { trustedExecutable } from '../../../src/utils/trustedExecutable';

export type DailyCollectionMode = 'auto' | 'on' | 'off';

export const DAILY_COLLECTION_SETTING = 'aiEngineeringFluency.creditLedger.dailyCollection';

export function parseDailyCollectionMode(value: unknown): DailyCollectionMode {
	return value === 'on' || value === 'off' ? value : 'auto';
}

/** What one check needs; injected so it is tested without VS Code, a token or the network. */
export interface DailyCollectionDeps {
	filePath: string;
	mode: DailyCollectionMode;
	now: () => Date;
	/** Token for the quota reading (the VS Code GitHub sign-in is enough). */
	quotaToken: () => Promise<string | undefined>;
	/** Token that can read the user's repositories and Actions runs; undefined skips the activity. */
	activityToken: () => Promise<string | undefined>;
	localCredits: (sinceDay: string) => Promise<Record<string, number>>;
	log: (message: string) => void;
	fetchFn?: GithubDeps['fetchFn'];
}

export type DailyCollectionOutcome = 'off' | 'no-ledger' | 'not-due' | 'unreadable' | 'no-token' | 'busy' | 'collected';

async function ledgerExists(filePath: string): Promise<boolean> {
	return fs.promises.access(filePath).then(() => true, () => false);
}

/** Collects the ledger when today has no quota reading yet; says what it did. */
export async function collectLedgerIfDue(deps: DailyCollectionDeps): Promise<DailyCollectionOutcome> {
	if (deps.mode === 'off') { return 'off'; }
	if (deps.mode === 'auto' && !(await ledgerExists(deps.filePath))) { return 'no-ledger'; }
	const today = toLocalDayKey(deps.now());
	try {
		if (!isDailyCollectionDue(await loadCreditLedgerFile(deps.filePath), today)) { return 'not-due'; }
	} catch (error) {
		deps.log(`Credit ledger: ${(error as Error).message}`);
		return 'unreadable';
	}
	const quotaToken = await deps.quotaToken();
	if (!quotaToken) { return 'no-token'; }
	const activityToken = await deps.activityToken();
	const run = await withCreditLedgerLock(deps.filePath, async () => {
		// Re-read under the lock: another window or the CLI may have just collected.
		const ledger = await loadCreditLedgerFile(deps.filePath);
		if (!isDailyCollectionDue(ledger, today)) { return 'not-due' as const; }
		const sinceDay = dailyCollectionSinceDay(ledger, today);
		const github = (token: string): GithubDeps => ({ token, ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}) });
		const warnings = await collectCreditLedger(ledger, {
			quota: github(quotaToken),
			...(activityToken ? { activity: github(activityToken) } : {}),
			localCredits: deps.localCredits,
		}, deps.now(), sinceDay);
		await saveCreditLedgerFile(deps.filePath, ledger);
		deps.log(`Credit ledger: collected ${sinceDay} to ${today}${warnings.length > 0 ? ` with ${warnings.length} warning(s)` : ''}`);
		for (const warning of warnings) { deps.log(`Credit ledger: ⚠ ${warning}`); }
		return 'collected' as const;
	});
	return run.locked ? run.value : 'busy';
}

/** AI Credits per day from the extension's session cache, from `sinceDay` on (exact billing only). */
export function localCreditsFromCache(sessions: Iterable<SessionCreditSource>, sinceDay: string): Record<string, number> {
	const days: Record<string, number> = {};
	for (const session of sessions) {
		for (const [day, credits] of Object.entries(sessionDailyCopilotCredits(session))) {
			if (day >= sinceDay) { days[day] = (days[day] ?? 0) + credits; }
		}
	}
	return days;
}

/** The GitHub CLI's github.com token, if it is installed and signed in. Never blocks the host. */
function githubCliToken(): Promise<string | undefined> {
	return new Promise(resolve => {
		childProcess.execFile(trustedExecutable('gh'), ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', timeout: 5000, windowsHide: true },
			(error, stdout) => resolve(error ? undefined : String(stdout ?? '').trim() || undefined));
	});
}

export interface CreditLedgerCollectorHost {
	log(message: string): void;
	/** The signed-in GitHub session's token; undefined when signed out. */
	githubSessionToken(): string | undefined;
	cachedSessions(): Iterable<SessionCreditSource>;
}

/** First check this long after startup, so it never competes with the startup scan. */
const FIRST_CHECK_MS = 2 * 60 * 1000;
/** Then this often: one run a day, at about the time VS Code is first open that day. */
const CHECK_EVERY_MS = 3 * 60 * 60 * 1000;

export class CreditLedgerCollector implements vscode.Disposable {
	private timers: NodeJS.Timeout[] = [];
	private running = false;

	constructor(private readonly host: CreditLedgerCollectorHost) {}

	start(): void {
		this.timers.push(setTimeout(() => void this.check(), FIRST_CHECK_MS));
		this.timers.push(setInterval(() => void this.check(), CHECK_EVERY_MS));
	}

	/**
	 * Repository access: the GitHub CLI's token, which can read private repositories and their
	 * Actions runs; else the VS Code sign-in, which reaches public ones only. The extension asks
	 * VS Code for one scope everywhere (`read:user`), so it never asks for `repo` here.
	 */
	private async activityToken(quotaToken: string | undefined): Promise<string | undefined> {
		return (await githubCliToken()) ?? quotaToken;
	}

	/** The ledger is github.com's quota: a GitHub Enterprise sign-in is another account. */
	private githubComToken(): string | undefined {
		return getGitHubAuthProviderId() === 'github' ? this.host.githubSessionToken() : undefined;
	}

	async check(): Promise<DailyCollectionOutcome | undefined> {
		if (this.running) { return undefined; }
		this.running = true;
		try {
			return await collectLedgerIfDue({
				filePath: creditLedgerPath(getDataDirPath(os.homedir())),
				mode: parseDailyCollectionMode(vscode.workspace.getConfiguration().get(DAILY_COLLECTION_SETTING)),
				now: () => new Date(),
				quotaToken: async () => this.githubComToken(),
				activityToken: () => this.activityToken(this.githubComToken()),
				localCredits: async sinceDay => localCreditsFromCache(this.host.cachedSessions(), sinceDay),
				log: message => this.host.log(message),
			});
		} catch (error) {
			this.host.log(`Credit ledger: collection failed: ${(error as Error).message}`);
			return undefined;
		} finally {
			this.running = false;
		}
	}

	dispose(): void {
		for (const timer of this.timers) { clearTimeout(timer); }
		this.timers = [];
	}
}
