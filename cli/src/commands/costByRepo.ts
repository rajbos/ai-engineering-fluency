/**
 * `cost-by-repo` command - Estimated cost per repository on this machine.
 *
 * Sessions are grouped with the shared workspace grouping (src/workspaceGrouping.ts), so
 * worktrees, scratch clones and remote-spelling variants of one repository count once; the
 * cost itself comes from the shared per-model attribution (getModelUsageFromSession inside
 * processSessionFile) priced by calculateEstimatedCost. Optional repo-group rules
 * (~/.ai-fluency/repo-groups.json) fold repositories into named buckets. Output: table,
 * --json, or --csv for export.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	discoverSessionFiles,
	processSessionFile,
	createSessionActivityLookup,
	resolveSessionWorkspace,
	sessionActiveSince,
	modelPricing,
	fmt,
	formatTokens,
} from '../helpers';
import { statSessionFile } from '../sessionProcessing';
import { runWithConcurrency } from '../analysis';
import { ProgressTracker } from '../progress';
import { shouldOutputJson } from '../commandUtils';
import { prefetchWorkspaceGroupingProbes } from '../../../src/workspaceGroupingProbes';
import {
	buildRepoCostReport,
	filterRepoCostReportByBucket,
	parseRepoGroupRules,
	repoCostEntries,
	repoCostReportToCsv,
	type RepoCostReport,
	type RepoCostSessionInput,
	type RepoGroupRule,
} from '../../../src/repoCostReport';
import type { ModelPricing } from '../../../src/types';

interface CostByRepoOptions {
	[key: string]: unknown;
	json?: boolean;
	csv?: string;
	pricing?: string;
	since?: string;
	groups?: string;
	group?: string;
}

export const costByRepoCommand = new Command('cost-by-repo')
	.description('Show estimated cost per repository (worktrees and clones of one repo count once); export as JSON or CSV')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--csv <file>', 'Write the report as CSV to <file> ("-" for stdout)')
	.option('--pricing <source>', "Pricing table: 'provider' (API rates, default) or 'copilot' (Copilot AI credits)", 'provider')
	.option('--since <date>', 'Only include sessions active since YYYY-MM-DD')
	.option('--groups <file>', 'Repo-group rules JSON (default: ~/.ai-fluency/repo-groups.json when present)')
	.option('--group <name>', 'Only show rows in this group bucket')
	.action(async (options: CostByRepoOptions) => {
		const json = shouldOutputJson(options);
		const pricingSource = parsePricingSource(options.pricing);
		const cutoff = parseCutoff(options.since);
		if (!pricingSource || (options.since && !cutoff)) {
			console.error(chalk.red(`Invalid options: --pricing must be 'provider' or 'copilot', --since must be YYYY-MM-DD.`));
			process.exitCode = 1;
			return;
		}
		let rules: RepoGroupRule[];
		try {
			rules = await loadGroupRules(options.groups);
		} catch (e) {
			console.error(chalk.red((e as Error).message));
			process.exitCode = 1;
			return;
		}

		const progress = new ProgressTracker(json);
		progress.show('Scanning for session files...');
		const files = await discoverSessionFiles();
		progress.done();
		if (files.length === 0) {
			if (json) {
				process.stdout.write('{}');
			} else {
				console.log(chalk.yellow('⚠️  No session files found.'));
			}
			return;
		}

		progress.show(`Analyzing ${files.length} session file(s)...`);
		const inputs = await collectSessionInputs(files, cutoff);
		progress.done();

		const report = await buildReport(inputs, pricingSource, rules, options.group);
		emitReport(report, options, json, rules.length > 0);
	});

function parsePricingSource(value: unknown): 'provider' | 'copilot' | undefined {
	if (value === undefined || value === 'provider') { return 'provider'; }
	if (value === 'copilot') { return 'copilot'; }
	return undefined;
}

function parseCutoff(since: unknown): Date | null {
	if (typeof since !== 'string' || since.length === 0) { return null; }
	const cutoff = new Date(`${since}T00:00:00`);
	return isNaN(cutoff.getTime()) ? null : cutoff;
}

/** One report input per session file, or undefined for files that parse to nothing or fall outside --since. */
async function collectSessionInputs(files: string[], cutoff: Date | null): Promise<RepoCostSessionInput[]> {
	const claudeBasePath = path.join(os.homedir(), '.claude', 'projects');
	const results = await runWithConcurrency(files, async (file): Promise<RepoCostSessionInput | undefined> => {
		const activity = createSessionActivityLookup(file);
		if (cutoff && !(await isActiveSince(activity, file, cutoff))) { return undefined; }
		const data = await processSessionFile(file);
		if (!data) { return undefined; }
		const workspace = await resolveSessionWorkspace(activity, claudeBasePath);
		return {
			...(workspace?.path ? { workspacePath: workspace.path } : {}),
			repository: workspace?.repository ?? data.repository,
			modelUsage: data.modelUsage,
			interactions: data.interactions,
			...(data.lastModified instanceof Date ? { lastActivity: data.lastModified.toISOString() } : {}),
		};
	});
	return results.filter((x): x is RepoCostSessionInput => x !== undefined);
}

async function isActiveSince(activity: ReturnType<typeof createSessionActivityLookup>, file: string, cutoff: Date): Promise<boolean> {
	const [stat, ownLastActivity] = await Promise.all([
		statSessionFile(file).catch(() => null),
		activity.lastActivity(),
	]);
	return stat !== null && sessionActiveSince(stat.mtime, ownLastActivity, cutoff, activity.isVirtual);
}

function buildReport(inputs: RepoCostSessionInput[], pricingSource: 'provider' | 'copilot', rules: RepoGroupRule[], onlyBucket?: string): Promise<RepoCostReport> {
	// prefetchWorkspaceGroupingProbes is async, so the grouping setup stays here.
	return prefetchWorkspaceGroupingProbes(repoCostEntries(inputs)).then(probes => {
		let report = buildRepoCostReport(inputs, {
			probes,
			modelPricing: modelPricing as Record<string, ModelPricing>,
			pricingSource,
			rules,
		});
		if (onlyBucket) {
			report = filterRepoCostReportByBucket(report, onlyBucket);
		}
		return report;
	});
}

function emitReport(report: RepoCostReport, options: CostByRepoOptions, json: boolean, showBucket: boolean): void {
	if (options.csv) {
		const csv = repoCostReportToCsv(report);
		if (options.csv === '-') {
			process.stdout.write(csv);
		} else {
			fs.writeFileSync(options.csv, csv);
			if (!json) {
				console.log(chalk.green(`💾 Wrote CSV report to ${options.csv}`));
			}
		}
	}
	if (json) {
		process.stdout.write(JSON.stringify(report));
		return;
	}
	printTable(report, showBucket);
}

/** Default repo-group rules location; used when --groups is not given and the file exists. */
function defaultGroupsPath(): string {
	return path.join(os.homedir(), '.ai-fluency', 'repo-groups.json');
}

async function loadGroupRules(explicit?: string): Promise<RepoGroupRule[]> {
	const file = explicit ?? defaultGroupsPath();
	let raw: string;
	try {
		raw = await fs.promises.readFile(file, 'utf8');
	} catch {
		if (explicit) { throw new Error(`Cannot read repo groups file: ${file}`); }
		return [];
	}
	try {
		return parseRepoGroupRules(JSON.parse(raw));
	} catch (e) {
		throw new Error(`Invalid repo groups file ${file}: ${(e as Error).message}`);
	}
}

function printTable(report: RepoCostReport, showBucket: boolean): void {
	console.log(chalk.bold.cyan('\n💰 Cost per repository\n'));
	if (report.rows.length === 0) {
		console.log(chalk.yellow('No sessions matched.'));
		return;
	}
	const name = (r: RepoCostReport['rows'][number]) =>
		r.displayName + (r.repositoryId && r.repositoryId !== r.displayName ? chalk.dim(` (${r.repositoryId})`) : '');
	const rows = report.rows.map(r => [
		...(showBucket ? [r.bucket] : []),
		name(r),
		fmt(r.sessions),
		formatTokens(r.tokens),
		`$${r.costUsd.toFixed(2)}`,
		String(r.memberPaths.length),
	]);
	const header = [
		...(showBucket ? ['Group'] : []),
		'Repository', 'Sessions', 'Tokens', 'Cost', 'Folders',
	];
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
	const line = (cols: string[]) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
	console.log(chalk.bold(line(header)));
	for (const r of rows) {
		console.log(line(r));
	}
	console.log(chalk.dim(line([
		...(showBucket ? [''] : []),
		'Total', fmt(report.total.sessions), formatTokens(report.total.tokens), `$${report.total.costUsd.toFixed(2)}`, '',
	])));
	console.log(chalk.dim(
		`\nPricing: ${report.pricingSource === 'copilot' ? 'Copilot AI credits' : 'provider API rates'} (estimated).`
		+ (report.unknownSessions > 0 ? ` ${report.unknownSessions} session(s) had no known workspace and are in the "Unknown" row.` : ''),
	));
}
