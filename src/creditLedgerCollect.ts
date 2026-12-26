/**
 * One collection run of the AI Credit gap ledger, shared by the CLI's `credit-ledger` command and
 * the VS Code extension's daily collector: take a quota reading, read the window's GitHub
 * activity, set it beside the local credits the host supplies, and merge it all into the ledger.
 * Also the ledger file's load/save and the lock that keeps two writers (the CLI and one or more
 * extension hosts) from overwriting each other's run.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
	CREDIT_LEDGER_FILE,
	addSnapshot,
	emptyCreditLedger,
	keepStoredCredits,
	mergeCollectedActivity,
	parseCreditLedger,
	type AiScanRecord,
	type CollectedActivity,
	type CreditLedger,
	type RepoDayActivity,
} from './creditLedger';
import {
	buildRepoDays,
	fetchAiScanUsage,
	fetchAuthoredPrs,
	fetchQuotaSnapshot,
	fetchRepoAgentCredits,
	fetchRepoAiRuns,
	fetchViewerLogin,
	type AgentCredit,
	type AiRun,
	type GithubDeps,
} from './creditLedgerGithub';

/** What the host gives one collection run. */
export interface CollectLedgerDeps {
	/** For the quota reading. */
	quota: GithubDeps;
	/** For PRs, AI runs and agent-session credits; absent when the host has no token that can read them. */
	activity?: GithubDeps;
	/** Local AI Credits per local day from `sinceDay`; absent keeps the stored local credits. */
	localCredits?: (sinceDay: string) => Promise<Record<string, number>>;
	/** Progress lines for a terminal; `done` clears the last one. */
	progress?: { show(message: string): void; done(): void };
	/** Repositories to collect besides those the user opened PRs in. */
	extraRepos?: string[];
	/** Workflow files to count as AI runs in every repository. */
	extraWorkflows?: string[];
}

interface GithubCollection {
	repos: Record<string, Record<string, RepoDayActivity>>;
	aiScans: AiScanRecord[];
	warnings: string[];
}

/** Exact credits of the repository's agent sessions (code review above all); null, with a warning, when they cannot be read. */
async function readAgentCredits(deps: GithubDeps, repo: string, sinceDay: string, warnings: string[]): Promise<AgentCredit[] | null> {
	try {
		return await fetchRepoAgentCredits(deps, repo, sinceDay);
	} catch (error) {
		warnings.push(`${repo}: agent session credits: ${(error as Error).message} (kept the stored credits)`);
		return null;
	}
}

/** The usage block of each finished AI scan run not read before; a run without one becomes a warning. */
async function readScanUsage(deps: GithubDeps, repo: string, runs: AiRun[], warnings: string[]): Promise<AiScanRecord[]> {
	const scans: AiScanRecord[] = [];
	for (const run of runs) {
		try {
			const scan = await fetchAiScanUsage(deps, repo, run);
			if (scan) { scans.push(scan); } else { warnings.push(`${repo}: AI scan run ${run.runId} has no usage block in its log`); }
		} catch (error) {
			warnings.push(`${repo}: AI scan run ${run.runId}: ${(error as Error).message}`);
		}
	}
	return scans;
}

async function collectGithub(github: GithubDeps, deps: CollectLedgerDeps, sinceDay: string, ledger: CreditLedger): Promise<GithubCollection> {
	const warnings: string[] = [];
	const login = await fetchViewerLogin(github);
	deps.progress?.show('Reading your pull requests...');
	const prs = await fetchAuthoredPrs(github, login, sinceDay);
	deps.progress?.done();
	const repoNames = [...new Set([...prs.map(p => p.repo), ...(deps.extraRepos ?? [])])].sort();

	const repos: GithubCollection['repos'] = {};
	const aiScans: AiScanRecord[] = [];
	for (const [index, repo] of repoNames.entries()) {
		deps.progress?.show(`Reading AI runs: ${repo} (${index + 1}/${repoNames.length})`);
		try {
			const runs = await fetchRepoAiRuns(github, repo, sinceDay, deps.extraWorkflows ?? []);
			const agentCredits = await readAgentCredits(github, repo, sinceDay, warnings);
			repos[repo] = buildRepoDays(repo, prs, runs, sinceDay, agentCredits ?? []);
			if (!agentCredits) { keepStoredCredits(ledger, repo, sinceDay, repos[repo]); }
			const newScans = runs.filter(run => run.kind === 'aiScan' && run.day >= sinceDay && run.conclusion !== null && !Object.hasOwn(ledger.aiScans, `${repo}#${run.runId}`));
			aiScans.push(...await readScanUsage(github, repo, newScans, warnings));
		} catch (error) {
			warnings.push(`${repo}: ${(error as Error).message} (kept what was stored)`);
		}
	}
	deps.progress?.done();
	return { repos, aiScans, warnings };
}

async function takeQuotaReading(ledger: CreditLedger, deps: CollectLedgerDeps, now: Date, warnings: string[]): Promise<void> {
	deps.progress?.show('Reading the Copilot quota...');
	try {
		const snapshot = await fetchQuotaSnapshot(deps.quota, now);
		if (snapshot) { addSnapshot(ledger, snapshot); } else { warnings.push('This account has no metered Copilot quota: no reading taken.'); }
	} catch (error) {
		warnings.push(`Copilot quota: ${(error as Error).message}`);
	}
	deps.progress?.done();
}

/**
 * Takes a quota reading and collects the window's GitHub activity and local credits into
 * `ledger`; returns the warnings. A part that cannot be read keeps what the ledger has for it.
 */
export async function collectCreditLedger(ledger: CreditLedger, deps: CollectLedgerDeps, now: Date, sinceDay: string): Promise<string[]> {
	const warnings: string[] = [];
	await takeQuotaReading(ledger, deps, now, warnings);
	const collected: CollectedActivity = { since: sinceDay, repos: {}, aiScans: [] };
	if (deps.activity) {
		try {
			const github = await collectGithub(deps.activity, deps, sinceDay, ledger);
			collected.repos = github.repos;
			collected.aiScans = github.aiScans;
			warnings.push(...github.warnings);
		} catch (error) {
			warnings.push(`GitHub activity: ${(error as Error).message} (kept what was stored)`);
		}
	} else {
		warnings.push('GitHub activity: no token that can read repositories (kept what was stored)');
	}
	if (deps.localCredits) {
		deps.progress?.show('Reading local session logs...');
		collected.localCredits = await deps.localCredits(sinceDay);
		deps.progress?.done();
	}
	mergeCollectedActivity(ledger, collected);
	return warnings;
}

/** The local day key `days` days before `day` (a local day key). */
function daysBefore(day: string, days: number): string {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() - days);
	return date.toISOString().slice(0, 10);
}

/** The day of the ledger's latest quota reading, or undefined when it has none. */
function lastReadingDay(ledger: CreditLedger): string | undefined {
	return ledger.snapshots.reduce<string | undefined>((latest, s) => (latest === undefined || s.day > latest ? s.day : latest), undefined);
}

/** True when the ledger has no quota reading for `today` (a local day key) yet. */
export function isDailyCollectionDue(ledger: CreditLedger, today: string): boolean {
	return lastReadingDay(ledger) !== today;
}

/** Days a daily run collects at most, and with no earlier reading. */
export const DAILY_COLLECTION_MAX_DAYS = 31;
export const DAILY_COLLECTION_FIRST_DAYS = 14;

/**
 * The first day a daily run collects: the day of the last reading, so the days since then (a
 * weekend with the editor closed, say) are read too, but at most {@link DAILY_COLLECTION_MAX_DAYS}
 * days back. Without a reading, the last {@link DAILY_COLLECTION_FIRST_DAYS} days, as the CLI does.
 */
export function dailyCollectionSinceDay(ledger: CreditLedger, today: string): string {
	const last = lastReadingDay(ledger);
	const lastMs = last === undefined ? NaN : Date.parse(`${last}T00:00:00Z`);
	if (Number.isNaN(lastMs)) { return daysBefore(today, DAILY_COLLECTION_FIRST_DAYS - 1); }
	// Rebuilt from today and a clamped day count, so the day the stored file names never reaches
	// a request as text, and a malformed or future one cannot widen or skew the window.
	const back = Math.round((Date.parse(`${today}T00:00:00Z`) - lastMs) / 86_400_000);
	return daysBefore(today, Math.min(DAILY_COLLECTION_MAX_DAYS - 1, Math.max(0, back)));
}

/** The ledger file in the data directory. */
export function creditLedgerPath(dataDir: string): string {
	return path.join(dataDir, CREDIT_LEDGER_FILE);
}

/**
 * The stored ledger; a missing file is an empty one. Throws on a file it cannot parse rather than
 * let a caller overwrite it.
 */
export async function loadCreditLedgerFile(filePath: string): Promise<CreditLedger> {
	let text: string;
	try {
		text = await fs.promises.readFile(filePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return emptyCreditLedger(); }
		throw error;
	}
	const ledger = parseCreditLedger(text);
	if (!ledger) { throw new Error(`${filePath} is not a credit ledger this version can read; move it aside to start a new one.`); }
	return ledger;
}

/** Writes an owner-only JSON file through a temporary file and a rename, so a reader never sees half a file. */
export async function writePrivateJsonFile(filePath: string, value: unknown): Promise<void> {
	await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		await fs.promises.writeFile(tmp, JSON.stringify(value, null, '\t') + '\n', { encoding: 'utf8', mode: 0o600 });
		await fs.promises.rename(tmp, filePath);
	} catch (error) {
		await fs.promises.rm(tmp, { force: true });
		throw error;
	}
}

export async function saveCreditLedgerFile(filePath: string, ledger: CreditLedger): Promise<void> {
	await writePrivateJsonFile(filePath, ledger);
}

/**
 * A lock untouched for this long belongs to a run that died: the holder refreshes it every
 * {@link CREDIT_LEDGER_LOCK_HEARTBEAT_MS}, however long its run takes.
 */
export const CREDIT_LEDGER_LOCK_STALE_MS = 30 * 60 * 1000;
export const CREDIT_LEDGER_LOCK_HEARTBEAT_MS = 60 * 1000;

/**
 * Removes the lock at `lockPath` if it is stale; true when it was. The age is read from an open
 * handle, and the lock is moved aside before it is deleted: if another run replaced it in the
 * meantime, the moved file is not the one that was checked, and it is put back untouched.
 */
async function removeStaleLock(lockPath: string, now: () => number): Promise<boolean> {
	let checked: fs.Stats;
	try {
		const existing = await fs.promises.open(lockPath, 'r');
		try { checked = await existing.stat(); } finally { await existing.close(); }
	} catch {
		return true; // gone already: the caller tries to take it
	}
	if (now() - checked.mtimeMs < CREDIT_LEDGER_LOCK_STALE_MS) { return false; }
	const aside = `${lockPath}.${process.pid}.${Date.now()}.stale`;
	try {
		await fs.promises.rename(lockPath, aside);
	} catch {
		return true; // another run removed it first
	}
	const moved = await fs.promises.stat(aside).catch(() => undefined);
	if (moved && (moved.ino !== checked.ino || moved.mtimeMs !== checked.mtimeMs)) {
		await fs.promises.rename(aside, lockPath).catch(() => undefined); // a fresh lock: give it back
		return false;
	}
	await fs.promises.rm(aside, { force: true });
	return true;
}

/**
 * Runs `fn` while holding `<ledger>.lock`, created exclusively. Resolves `{ locked: false }`
 * without running it when another run holds a lock that is not stale. A stale lock is removed.
 */
export async function withCreditLedgerLock<T>(filePath: string, fn: () => Promise<T>, now: () => number = Date.now, heartbeatMs: number = CREDIT_LEDGER_LOCK_HEARTBEAT_MS): Promise<{ locked: true; value: T } | { locked: false }> {
	const lockPath = `${filePath}.lock`;
	await fs.promises.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(lockPath, 'wx');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
		if (!(await removeStaleLock(lockPath, now))) { return { locked: false }; }
		try {
			handle = await fs.promises.open(lockPath, 'wx');
		} catch {
			return { locked: false }; // another run took it in between
		}
	}
	// While the run lasts, keep the lock fresh, so a long run (rate-limit waits) never looks stale
	// to a second writer: only a holder that died stops touching it.
	const heartbeat = setInterval(() => {
		const at = new Date(now());
		void fs.promises.utimes(lockPath, at, at).catch(() => undefined);
	}, heartbeatMs);
	heartbeat.unref?.();
	try {
		try {
			await handle.writeFile(String(process.pid));
		} finally {
			await handle.close();
		}
		return { locked: true, value: await fn() };
	} finally {
		clearInterval(heartbeat);
		await fs.promises.rm(lockPath, { force: true });
	}
}
