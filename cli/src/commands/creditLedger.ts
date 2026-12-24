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
 * ~/.ai-engineering-fluency/credit-ledger.json. All logic is in src/creditLedger.ts,
 * src/creditLedgerGithub.ts and src/creditLedgerCollect.ts (which the VS Code extension's daily
 * collector runs too); this file only wires the session walk, the token and the output.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import { discoverSessionFiles, mayHaveActivitySince, processSessionFile } from '../helpers';
import { runWithConcurrency } from '../analysis';
import { ProgressTracker } from '../progress';
import { shouldOutputJson } from '../commandUtils';
import { getSettingsDir } from '../dataDir';
import {
	AI_RUN_KINDS,
	aiScanCreditsByRepoMonth,
	buildLedgerRows,
	creditLedgerToCsv,
	sessionDailyCopilotCredits,
	type AiRunKind,
	type CreditLedger,
	type LedgerRepoRow,
	type LedgerRow,
} from '../../../src/creditLedger';
import { collectCreditLedger, creditLedgerPath, loadCreditLedgerFile, saveCreditLedgerFile, withCreditLedgerLock } from '../../../src/creditLedgerCollect';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';
import { csvForStdout } from '../terminalOutput';
import { trustedExecutable } from '../../../src/utils/trustedExecutable';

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
	return creditLedgerPath(getSettingsDir());
}

/** A github.com token: GH_TOKEN / GITHUB_TOKEN, else the GitHub CLI's (pinned to github.com, as memory-files does). */
function resolveGithubToken(): string | undefined {
	const fromEnv = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
	if (fromEnv) { return fromEnv; }
	try {
		return execFileSync(trustedExecutable('gh'), ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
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

/** The stored ledger, or undefined (with the error printed and a failing exit code) when it cannot be read. */
async function readLedgerOrFail(filePath: string): Promise<CreditLedger | undefined> {
	try {
		return await loadCreditLedgerFile(filePath);
	} catch (error) {
		process.stderr.write(`${chalk.red(sanitizeForDisplay((error as Error).message))}\n`);
		process.exitCode = 1;
		return undefined;
	}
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
	const workflows = repo.workflows ? chalk.dim(` [${Object.entries(repo.workflows).map(([w, n]) => `${sanitizeForDisplay(w)} ${n}`).join(', ')}]`) : '';
	const reported = [
		...AI_RUN_KINDS.filter(kind => (repo.credits?.[kind] ?? 0) > 0).map(kind => `${RUN_LABELS[kind]} ${fmtCredits(repo.credits?.[kind])}`),
		...(repo.aiScanCredits > 0 ? [`ai-scan ${fmtCredits(repo.aiScanCredits)}`] : []),
	];
	const credits = reported.length > 0 ? chalk.dim(` (${reported.join(', ')} credits)`) : '';
	console.log(chalk.dim(`  ${''.padEnd(61)}${String(repo.prs).padStart(6)}  `) + `${sanitizeForDisplay(repo.repo)}: ${summary || '-'}${workflows}${credits}`);
}

function printScanTotals(ledger: CreditLedger): void {
	const scans = aiScanCreditsByRepoMonth(ledger);
	if (scans.length === 0) { return; }
	console.log(chalk.bold('\n  AI security scans (credits from their own logs)'));
	for (const s of scans) { console.log(`  ${sanitizeForDisplay(s.month)}  ${sanitizeForDisplay(s.repo)}: ${s.scans} scan(s), ${fmtCredits(s.credits)} credits`); }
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
		console.log(`  ${sanitizeForDisplay(row.day).padEnd(11)}${fmtCredits(row.apiDeltaCredits).padStart(10)}${fmtCredits(row.localCredits).padStart(10)}${chalk.yellow(gap.padStart(10))}${reported.padStart(10)}${chalk.yellow(fmtCredits(row.unexplainedCredits).padStart(10))}${String(row.prs).padStart(6)}  ${runsSummary(row.runs)}${span}`);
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
			process.stdout.write(csvForStdout(csv));
		} else {
			fs.writeFileSync(options.csv, csv);
			if (!json) { console.log(chalk.green(`💾 Wrote CSV to ${options.csv}`)); }
		}
	}
	if (json) {
		process.stdout.write(JSON.stringify({ rows, aiScansByRepoMonth: aiScanCreditsByRepoMonth(ledger), snapshots: ledger.snapshots.filter(s => s.day >= sinceDay), warnings }));
	} else if (options.csv !== '-') {
		printRows(rows, ledger);
		for (const w of warnings) { console.log(chalk.yellow(`  ⚠ ${sanitizeForDisplay(w)}`)); }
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
			process.stderr.write(`${chalk.red(days === undefined ? `Invalid --days: use a whole number from 1 to ${MAX_DAYS}.` : '--repo must be owner/name.')}\n`);
			process.exitCode = 1;
			return;
		}
		const now = new Date();
		const sinceDay = windowStart(now, days);

		const filePath = getCreditLedgerPath();
		if (options.show) {
			const stored = await readLedgerOrFail(filePath);
			if (stored) { emit(stored, sinceDay, options, json, []); }
			return;
		}

		const token = resolveGithubToken();
		if (!token) {
			process.stderr.write(`${chalk.red('No github.com token: set GH_TOKEN, or install the GitHub CLI and run `gh auth login --hostname github.com`.')}\n`);
			process.exitCode = 1;
			return;
		}
		const progress = new ProgressTracker(json || options.csv === '-');
		const run = await withCreditLedgerLock(filePath, async () => {
			const ledger = await readLedgerOrFail(filePath);
			if (!ledger) { return undefined; }
			const warnings = await collectCreditLedger(ledger, {
				quota: { token },
				activity: { token },
				localCredits: options.local === false ? undefined : collectLocalCredits,
				progress,
				extraRepos: options.repo ?? [],
				extraWorkflows: options.workflow ?? [],
			}, now, sinceDay);
			try {
				await saveCreditLedgerFile(filePath, ledger);
			} catch (error) {
				process.stderr.write(`${chalk.red(`Could not save the ledger: ${sanitizeForDisplay((error as Error).message)}`)}\n`);
				process.exitCode = 1;
			}
			return { ledger, warnings };
		});
		if (!run.locked) {
			process.stderr.write(`${chalk.red('Another run (this command, or the VS Code extension\'s daily collection) is updating the ledger: try again in a few minutes.')}\n`);
			process.exitCode = 1;
			return;
		}
		if (!run.value) { return; }
		const { ledger, warnings } = run.value;
		emit(ledger, sinceDay, options, json, warnings);
	});
