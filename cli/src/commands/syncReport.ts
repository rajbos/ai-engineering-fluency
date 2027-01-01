/**
 * `sync report` - this machine's usage together with what other environments uploaded to the
 * private usage repository. Reads only: nothing is uploaded or changed there.
 * Design: docs/specs/private-repo-sync.md.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';

import { fmt, formatTokens } from '../analysis';
import { getCacheStats, writeFileAtomic } from '../cliCache';
import { shouldOutputJson } from '../commandUtils';
import { getCacheDir } from '../dataDir';
import { discoverSessionFiles } from '../helpers';
import { mkdirPrivateSync } from '../privateFsSync';
import { ProgressTracker } from '../progress';
import { collectUsageRows } from './sync';
import { currentSyncEnvironment, requireSyncRepository, resolveSyncToken, SYNC_TOKEN_ENV } from '../usageSyncRun';
import { buildSyncedUsageReport, loadSyncedUsage as loadSyncedUsageCopy, parseSyncedUsageCopy, usageByEnvironment, type SyncedUsageActivity, type SyncedUsageCopy, type SyncedUsageReport, type SyncedUsageSession } from '../../../src/usageSyncReport';
import type { UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

const DEFAULT_DAYS = 30;
const DEFAULT_LIMIT = 20;

export function syncedUsageCopyPath(): string { return path.join(getCacheDir(), 'usage-sync-remote.json'); }

export interface LoadedCopy {
	copy: SyncedUsageCopy;
	/** What the reader should know about the data: it is not current, or part of it is missing. */
	warnings: string[];
}

export interface LoadCopyOptions {
	repository: string;
	/** Where the copy is kept; without it nothing is read from or written to disk. */
	copyPath?: string;
	getToken: () => string | undefined;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
}

function readIfPresent(file: string): string | undefined {
	try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}

/** The repository's usage, up to date when GitHub can be reached and else as last seen. Throws when there is neither. */
export async function loadSyncedUsage({ repository, copyPath, getToken, github }: LoadCopyOptions): Promise<LoadedCopy> {
	const { copy, unreadable, saveFailed, problem } = await loadSyncedUsageCopy({
		stored: parseSyncedUsageCopy(copyPath ? readIfPresent(copyPath) : undefined, repository),
		getToken,
		github,
		...(copyPath ? { save: json => { mkdirPrivateSync(path.dirname(copyPath)); writeFileAtomic(copyPath, json); } } : {}),
	});
	if (problem) {
		const error = problem.kind === 'failed' ? problem.error : new Error(`no usable GitHub credential found. Sign in to github.com with git, or set ${SYNC_TOKEN_ENV} to a valid token`);
		if (!copy.checkedAt) { throw error; }
		return { copy, warnings: [`Other environments are shown as of ${copy.checkedAt}: ${error.message}.`] };
	}
	const warnings = unreadable.map(file => `${file} could not be read; it may need a newer version of this CLI.`);
	if (saveFailed) { warnings.push('The local copy of the synced usage could not be saved.'); }
	return { copy, warnings };
}

function positiveInteger(raw: string | undefined, fallback: number, name: string): number {
	if (raw === undefined) { return fallback; }
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) { throw new Error(`Invalid ${name} "${raw}": expected a positive whole number.`); }
	return value;
}

function firstDay(days: number, now: Date): string {
	return toLocalDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));
}

function table(header: string[], rows: string[][]): string[] {
	const widths = header.map((title, i) => Math.max(title.length, ...rows.map(row => row[i].length)));
	const line = (cells: string[]): string => `  ${cells.map((cell, i) => cell.padEnd(widths[i])).join('  ')}`.trimEnd();
	return [chalk.bold(line(header)), ...rows.map(line)];
}

/** Lines of code as `+added -removed`; `-` when no session had them measured. */
const lineChanges = (lines: SyncedUsageActivity['lines']): string => (lines ? `+${fmt(lines.added)} -${fmt(lines.removed)}` : '-');

const money = (value: number): string => `$${value.toFixed(2)}`;

function when(lastActivity: string): string {
	const time = lastActivity.includes('T') ? new Date(lastActivity) : undefined;
	if (!time || Number.isNaN(time.getTime())) { return sanitizeForDisplay(lastActivity); }
	return `${toLocalDayKey(time)} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
}

function shorten(value: string, length: number): string {
	const characters = [...value];
	return characters.length > length ? `${characters.slice(0, length - 1).join('')}…` : value;
}

function sessionCells(session: SyncedUsageSession): string[] {
	return [
		when(session.lastActivity),
		sanitizeForDisplay(session.environment),
		// Sessions uploaded without a title are told apart by the start of their ID.
		session.title ? shorten(sanitizeForDisplay(session.title), 50) : `(no title, ${sanitizeForDisplay(session.session).slice(0, 8)})`,
		sanitizeForDisplay(session.repository ?? '-'),
		sanitizeForDisplay(session.editor),
		fmt(session.interactions),
		formatTokens(session.tokens),
		money(session.costUsd),
	];
}

/** The text report. This machine's own sessions are only counted: every other command lists them. */
export function formatSyncedUsageReport(report: SyncedUsageReport, limit: number): string {
	const remote = report.sessions.filter(session => !session.thisMachine);
	const lines = [
		'', chalk.bold.cyan(`Usage on all environments since ${report.since}`), '',
		...table(['Environment', 'Type', 'Sessions', 'Turns', 'Tokens', 'Cost', 'Lines', 'Tool calls'], [
			...report.environments.map(e => [`${sanitizeForDisplay(e.name)}${e.thisMachine ? ' (this machine)' : ''}`, sanitizeForDisplay(e.type), fmt(e.sessions), fmt(e.interactions), formatTokens(e.tokens), money(e.costUsd), lineChanges(e.lines), fmt(e.toolCalls)]),
			['Total', '', fmt(report.total.sessions), fmt(report.total.interactions), formatTokens(report.total.tokens), money(report.total.costUsd), lineChanges(report.total.lines), fmt(report.total.toolCalls)],
		]),
		'', chalk.bold.cyan('Repositories'), '',
		...table(['Repository', 'Sessions', 'Tokens', 'Cost', 'Environments'], report.repositories.slice(0, limit)
			.map(r => [sanitizeForDisplay(r.repository ?? 'Unknown'), fmt(r.sessions), formatTokens(r.tokens), money(r.costUsd), sanitizeForDisplay(r.environments.join(', '))])),
		...(report.tasks.some(({ task }) => task) ? ['', chalk.bold.cyan('Kinds of task'), '',
			...table(['Task', 'Tokens', 'Cost'], report.tasks.map(({ task, tokens, costUsd }) => [sanitizeForDisplay(task ?? 'Unknown'), formatTokens(tokens), money(costUsd)]))] : []),
		...(report.tools.length > 0 ? ['', chalk.bold.cyan('Most used tools'), '',
			...table(['Tool', 'Calls', 'Environments'], report.tools.slice(0, limit).map(({ tool, calls, environments }) => [sanitizeForDisplay(tool), fmt(calls), sanitizeForDisplay(environments.join(', '))]))] : []),
		'', chalk.bold.cyan('Sessions on other environments'), '',
		...(remote.length > 0
			? table(['Last active', 'Environment', 'Title', 'Repository', 'Editor', 'Turns', 'Tokens', 'Cost'], remote.slice(0, limit).map(sessionCells))
			: ['  None in this period.']),
	];
	if (remote.length > limit) { lines.push(chalk.dim(`  ${remote.length - limit} more; use --limit or --json to see them.`)); }
	return `${lines.join('\n')}\n`;
}

interface SyncReportOptions {
	[key: string]: unknown;
	days?: string;
	limit?: string;
	json?: boolean;
}

async function reportAction(options: SyncReportOptions): Promise<void> {
	const days = positiveInteger(options.days, DEFAULT_DAYS, '--days');
	const limit = positiveInteger(options.limit, DEFAULT_LIMIT, '--limit');
	const json = shouldOutputJson(options);
	const repository = requireSyncRepository();
	const progress = new ProgressTracker(json);
	progress.show('Reading usage from this machine and the private repository...');
	const [{ copy, warnings }, { rows, unreadable }] = await Promise.all([
		loadSyncedUsage({ repository, ...(getCacheStats().enabled ? { copyPath: syncedUsageCopyPath() } : {}), getToken: () => resolveSyncToken(repository) }),
		discoverSessionFiles().then(files => collectUsageRows(files)),
	]).finally(() => progress.done());
	if (unreadable > 0) { warnings.push(`${unreadable} session file(s) on this machine could not be read.`); }

	// Without the sync lock no ID may be created; a machine that has none never uploaded under it.
	const environment = await currentSyncEnvironment();
	const report = buildSyncedUsageReport(usageByEnvironment(copy, environment, rows), firstDay(days, new Date()));
	for (const warning of warnings) { process.stderr.write(`${chalk.yellow(sanitizeForDisplay(warning))}\n`); }
	process.stdout.write(json ? JSON.stringify({ ...report, checkedAt: copy.checkedAt, warnings }) : formatSyncedUsageReport(report, limit));
}

export const syncReportCommand = new Command('report')
	.description('Show the usage of all your environments together, from the private repository and this machine')
	.option('--days <n>', 'How many days to include, today included', String(DEFAULT_DAYS))
	.option('--limit <n>', 'How many repositories, tools and sessions to print', String(DEFAULT_LIMIT))
	.option('--json', 'Output raw JSON (for machine consumption)')
	.action(async (options: SyncReportOptions) => {
		try {
			await reportAction(options);
		} catch (error) {
			process.stderr.write(`${chalk.red(sanitizeForDisplay((error as Error).message))}\n`);
			process.exitCode = 1;
		}
	});
