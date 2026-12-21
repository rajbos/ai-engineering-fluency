/**
 * `credit-ledger` command - record, day by day, the gap between what the Copilot quota API says
 * was spent and what this machine's session logs account for, beside the GitHub activity that
 * spends AI Credits off this machine (Copilot code review, code-scanning AI agents, AI security
 * scans, the cloud agent, and workflows that run the Copilot CLI with the user's token). Agent
 * sessions on pull requests and AI scans report what they cost; the rest is counted in runs.
 *
 *   credit-ledger            take a reading, collect the last --days days, save, print the table
 *   credit-ledger --show     print what is stored, without reading anything new
 *   credit-ledger --csv f    also write the rows as CSV ("-" for stdout)
 *
 * Run it once a day (a scheduled task is enough): each run adds one quota reading, and the
 * increase between two readings is what the day's activity is set against. The ledger lives in
 * ~/.ai-engineering-fluency/credit-ledger.json. All logic is in src/creditLedger.ts and
 * src/creditLedgerGithub.ts; this file only wires the session walk, the token and the file.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { discoverSessionFiles, mayHaveActivitySince, processSessionFile } from '../helpers';
import { runWithConcurrency } from '../analysis';
import { ProgressTracker } from '../progress';
import { shouldOutputJson } from '../commandUtils';
import { getSettingsDir } from '../dataDir';
import { writeFileAtomic } from '../cliCache';
import { mkdirPrivateSync } from '../privateFsSync';
import {
	AI_RUN_KINDS,
	CREDIT_LEDGER_FILE,
	addSnapshot,
	aiScanCreditsByRepoMonth,
	buildLedgerRows,
	creditLedgerToCsv,
	emptyCreditLedger,
	keepStoredCredits,
	mergeCollectedActivity,
	parseCreditLedger,
	sessionDailyCopilotCredits,
	type AiRunKind,
	type AiScanRecord,
	type CollectedActivity,
	type CreditLedger,
	type LedgerRepoRow,
	type LedgerRow,
	type RepoDayActivity,
} from '../../../src/creditLedger';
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
} from '../../../src/creditLedgerGithub';
import { toLocalDayKey } from '../../../src/utils/dayKeys';

interface CreditLedgerOptions {
	[key: string]: unknown;
	json?: boolean;
	csv?: string;
	days?: string;
	repo?: string[];
	workflow?: string[];
	show?: boolean;
	local?: boolean;
}

const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;

const RUN_LABELS: Record<AiRunKind, string> = {
	codeReview: 'review',
	securityAgent: 'sec-agent',
	aiScan: 'ai-scan',
	codeQuality: 'quality',
	cloudAgent: 'cloud',
	otherAgent: 'agent',
	workflow: 'own-wf',
};

function collect(value: string, previous: string[] = []): string[] {
	return [...previous, value];
}

export function getCreditLedgerPath(): string {
	return path.join(getSettingsDir(), CREDIT_LEDGER_FILE);
}

/** The stored ledger; a missing file is an empty one. Throws on a file it cannot parse rather than overwrite it. */
export function loadCreditLedger(filePath: string = getCreditLedgerPath()): CreditLedger {
	if (!fs.existsSync(filePath)) { return emptyCreditLedger(); }
	const ledger = parseCreditLedger(fs.readFileSync(filePath, 'utf8'));
	if (!ledger) { throw new Error(`${filePath} is not a credit ledger this version can read; move it aside to start a new one.`); }
	return ledger;
}

function saveCreditLedger(ledger: CreditLedger, filePath: string = getCreditLedgerPath()): void {
	mkdirPrivateSync(path.dirname(filePath));
	writeFileAtomic(filePath, JSON.stringify(ledger, null, '\t') + '\n');
}

/** A github.com token: GH_TOKEN / GITHUB_TOKEN, else the GitHub CLI's (pinned to github.com, as memory-files does). */
function resolveGithubToken(): string | undefined {
	const fromEnv = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
	if (fromEnv) { return fromEnv; }
	try {
		return execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
	} catch {
		return undefined;
	}
}

function parseDays(raw: unknown): number | undefined {
	if (raw === undefined) { return DEFAULT_DAYS; }
	const n = Number(raw);
	return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : undefined;
}

/** The local day `days - 1` days before today, so the window holds `days` days including today. */
function windowStart(now: Date, days: number): string {
	const start = new Date(now);
	start.setDate(start.getDate() - (days - 1));
	return toLocalDayKey(start);
}

/**
 * AI Credits per local day from this machine's session logs (exact billing data only). Sessions
 * with no activity since the start of the window are skipped unparsed: they cannot add to it.
 */
async function collectLocalCredits(sinceDay: string): Promise<Record<string, number>> {
	const files = await discoverSessionFiles();
	const cutoff = new Date(`${sinceDay}T00:00:00`);
	const perFile = await runWithConcurrency(files, async (file) => {
		if (!(await mayHaveActivitySince(file, cutoff))) { return {}; }
		const data = await processSessionFile(file);
		return data ? sessionDailyCopilotCredits(data) : {};
	});
	const days: Record<string, number> = {};
	for (const fileDays of perFile) {
		for (const [day, credits] of Object.entries(fileDays ?? {})) {
			if (day >= sinceDay) { days[day] = (days[day] ?? 0) + credits; }
		}
	}
	return days;
}

const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

interface GithubCollection {
	repos: Record<string, Record<string, RepoDayActivity>>;
	aiScans: AiScanRecord[];
	warnings: string[];
}

async function collectGithub(deps: GithubDeps, sinceDay: string, extraRepos: string[], extraWorkflows: string[], ledger: CreditLedger, progress: ProgressTracker): Promise<GithubCollection> {
	const warnings: string[] = [];
	const login = await fetchViewerLogin(deps);
	progress.show('Reading your pull requests...');
	const prs = await fetchAuthoredPrs(deps, login, sinceDay);
	progress.done();
	const repoNames = [...new Set([...prs.map(p => p.repo), ...extraRepos])].sort();

	const repos: GithubCollection['repos'] = {};
	const aiScans: AiScanRecord[] = [];
	for (const [index, repo] of repoNames.entries()) {
		progress.show(`Reading AI runs: ${repo} (${index + 1}/${repoNames.length})`);
		try {
			const runs = await fetchRepoAiRuns(deps, repo, sinceDay, extraWorkflows);
			const agentCredits = await readAgentCredits(deps, repo, sinceDay, warnings);
			repos[repo] = buildRepoDays(repo, prs, runs, sinceDay, agentCredits ?? []);
			if (!agentCredits) { keepStoredCredits(ledger, repo, sinceDay, repos[repo]); }
			const newScans = runs.filter(run => run.kind === 'aiScan' && run.day >= sinceDay && run.conclusion !== null && !Object.hasOwn(ledger.aiScans, `${repo}#${run.runId}`));
			aiScans.push(...await readScanUsage(deps, repo, newScans, warnings));
		} catch (error) {
			warnings.push(`${repo}: ${(error as Error).message} (kept what was stored)`);
		}
	}
	progress.done();
	return { repos, aiScans, warnings };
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

/** Takes a quota reading and collects the window's GitHub activity and local credits into `ledger`; returns the warnings. */
async function updateLedger(ledger: CreditLedger, deps: GithubDeps, now: Date, sinceDay: string, options: CreditLedgerOptions, progress: ProgressTracker): Promise<string[]> {
	const warnings: string[] = [];
	progress.show('Reading the Copilot quota...');
	try {
		const snapshot = await fetchQuotaSnapshot(deps, now);
		if (snapshot) { addSnapshot(ledger, snapshot); } else { warnings.push('This account has no metered Copilot quota: no reading taken.'); }
	} catch (error) {
		warnings.push(`Copilot quota: ${(error as Error).message}`);
	}
	progress.done();

	const collected: CollectedActivity = { since: sinceDay, repos: {}, aiScans: [] };
	try {
		const github = await collectGithub(deps, sinceDay, options.repo ?? [], options.workflow ?? [], ledger, progress);
		collected.repos = github.repos;
		collected.aiScans = github.aiScans;
		warnings.push(...github.warnings);
	} catch (error) {
		warnings.push(`GitHub activity: ${(error as Error).message} (kept what was stored)`);
	}

	if (options.local !== false) {
		progress.show('Reading local session logs...');
		collected.localCredits = await collectLocalCredits(sinceDay);
		progress.done();
	}
	mergeCollectedActivity(ledger, collected);
	return warnings;
}

function fmtCredits(n: number | undefined): string {
	return n === undefined ? '' : n.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function runsSummary(runs: Partial<Record<AiRunKind, number>>): string {
	return AI_RUN_KINDS.filter(kind => (runs[kind] ?? 0) > 0).map(kind => `${RUN_LABELS[kind]} ${runs[kind]}`).join(', ');
}

function printRepoLine(repo: LedgerRepoRow): void {
	const summary = runsSummary(repo.runs);
	if (repo.prs === 0 && !summary) { return; }
	const workflows = repo.workflows ? chalk.dim(` [${Object.entries(repo.workflows).map(([w, n]) => `${w} ${n}`).join(', ')}]`) : '';
	const reported = [
		...AI_RUN_KINDS.filter(kind => (repo.credits?.[kind] ?? 0) > 0).map(kind => `${RUN_LABELS[kind]} ${fmtCredits(repo.credits?.[kind])}`),
		...(repo.aiScanCredits > 0 ? [`ai-scan ${fmtCredits(repo.aiScanCredits)}`] : []),
	];
	const credits = reported.length > 0 ? chalk.dim(` (${reported.join(', ')} credits)`) : '';
	console.log(chalk.dim(`  ${''.padEnd(61)}${String(repo.prs).padStart(6)}  `) + `${repo.repo}: ${summary || '-'}${workflows}${credits}`);
}

function printScanTotals(ledger: CreditLedger): void {
	const scans = aiScanCreditsByRepoMonth(ledger);
	if (scans.length === 0) { return; }
	console.log(chalk.bold('\n  AI security scans (credits from their own logs)'));
	for (const s of scans) { console.log(`  ${s.month}  ${s.repo}: ${s.scans} scan(s), ${fmtCredits(s.credits)} credits`); }
}

function printRows(rows: LedgerRow[], ledger: CreditLedger): void {
	console.log(chalk.bold.cyan('\n📒 AI Credit gap ledger\n'));
	const latest = ledger.snapshots[ledger.snapshots.length - 1];
	if (latest) {
		console.log(`  Quota: ${chalk.bold(fmtCredits(latest.usedCredits))} of ${fmtCredits(latest.entitlementCredits)} AI Credits used ${chalk.dim(`(read ${new Date(latest.takenAt).toLocaleString()})`)}`);
	}
	console.log(chalk.dim('  API Δ = increase in the quota total since the previous reading; gap = API Δ minus local credits over the same days;'));
	console.log(chalk.dim('  reported = credits GitHub reported for agent sessions (code review) and AI scans that day; unexplained = gap minus reported.\n'));
	const header = `  ${'Day'.padEnd(11)}${'API Δ'.padStart(10)}${'Local'.padStart(10)}${'Gap'.padStart(10)}${'Reported'.padStart(10)}${'Unexpl.'.padStart(10)}${'PRs'.padStart(6)}  AI runs`;
	console.log(chalk.bold(header));
	console.log(chalk.dim('  ' + '─'.repeat(header.length + 20)));
	for (const row of rows) {
		const span = row.spanDays && row.spanDays > 1 ? chalk.dim(` (${row.spanDays}d)`) : '';
		const gap = row.gapCredits === undefined ? '' : fmtCredits(row.gapCredits);
		const reported = fmtCredits(row.agentCredits + row.aiScanCredits);
		console.log(`  ${row.day.padEnd(11)}${fmtCredits(row.apiDeltaCredits).padStart(10)}${fmtCredits(row.localCredits).padStart(10)}${chalk.yellow(gap.padStart(10))}${reported.padStart(10)}${chalk.yellow(fmtCredits(row.unexplainedCredits).padStart(10))}${String(row.prs).padStart(6)}  ${runsSummary(row.runs)}${span}`);
		for (const repo of row.repos) { printRepoLine(repo); }
	}
	printScanTotals(ledger);
	if (ledger.snapshots.length < 2) {
		console.log(chalk.dim('\n  One quota reading so far: run this again tomorrow to see the first day\'s gap.'));
	}
	console.log();
}

function emit(ledger: CreditLedger, sinceDay: string, options: CreditLedgerOptions, json: boolean, warnings: string[]): void {
	const rows = buildLedgerRows(ledger, sinceDay);
	if (options.csv) {
		const csv = creditLedgerToCsv(rows);
		if (options.csv === '-') {
			process.stdout.write(csv);
		} else {
			fs.writeFileSync(options.csv, csv);
			if (!json) { console.log(chalk.green(`💾 Wrote CSV to ${options.csv}`)); }
		}
	}
	if (json) {
		process.stdout.write(JSON.stringify({ rows, aiScansByRepoMonth: aiScanCreditsByRepoMonth(ledger), snapshots: ledger.snapshots.filter(s => s.day >= sinceDay), warnings }));
	} else if (options.csv !== '-') {
		printRows(rows, ledger);
		for (const w of warnings) { console.log(chalk.yellow(`  ⚠ ${w}`)); }
	}
}

export const creditLedgerCommand = new Command('credit-ledger')
	.description('Record the daily gap between Copilot AI Credits the quota API reports and what local session logs account for, beside per-repo PRs and AI runs on GitHub')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--csv <file>', 'Also write the rows as CSV to <file> ("-" for stdout)')
	.option('--days <n>', `Days of GitHub activity and local usage to (re)collect, 1-${MAX_DAYS}`, String(DEFAULT_DAYS))
	.option('--repo <owner/name>', 'Also collect this repository (repeatable); repositories you opened PRs in are always included', collect)
	.option('--workflow <file>', 'Count runs of this workflow file (e.g. ai-review.yml) as AI runs, in every repository (repeatable)', collect)
	.option('--show', 'Print the stored ledger without reading anything new')
	.option('--no-local', 'Skip reading local session logs (keeps the stored local credits)')
	.action(async (options: CreditLedgerOptions) => {
		const json = shouldOutputJson(options);
		const days = parseDays(options.days);
		const badRepo = (options.repo ?? []).find(r => !REPO_SLUG.test(r));
		if (days === undefined || badRepo !== undefined) {
			console.error(chalk.red(days === undefined ? `Invalid --days: use a whole number from 1 to ${MAX_DAYS}.` : '--repo must be owner/name.'));
			process.exitCode = 1;
			return;
		}
		const now = new Date();
		const sinceDay = windowStart(now, days);

		let ledger: CreditLedger;
		try {
			ledger = loadCreditLedger();
		} catch (error) {
			console.error(chalk.red((error as Error).message));
			process.exitCode = 1;
			return;
		}
		if (options.show) {
			emit(ledger, sinceDay, options, json, []);
			return;
		}

		const token = resolveGithubToken();
		if (!token) {
			console.error(chalk.red('No github.com token: set GH_TOKEN, or install the GitHub CLI and run `gh auth login --hostname github.com`.'));
			process.exitCode = 1;
			return;
		}
		const progress = new ProgressTracker(json || options.csv === '-');
		const warnings = await updateLedger(ledger, { token }, now, sinceDay, options, progress);
		try {
			saveCreditLedger(ledger);
		} catch (error) {
			console.error(chalk.red(`Could not save the ledger: ${(error as Error).message}`));
			process.exitCode = 1;
		}
		emit(ledger, sinceDay, options, json, warnings);
	});
