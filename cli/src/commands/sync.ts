/**
 * `sync` command - upload this machine's usage to a private GitHub repository the user owns, so
 * usage from containers, codespaces and other machines ends up in one place.
 * Design: docs/specs/private-repo-sync.md.
 *
 *   sync                 upload what changed, at most every 15 minutes
 *   sync --now           skip that wait (session end, container stop)
 *   sync --quiet         for hooks: print nothing and always exit 0
 *   sync --detach        do the work in a process of its own and return at once
 *   sync report          show every environment's usage together (syncReport.ts)
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { spawn } from 'child_process';
import * as os from 'os';

import { runWithConcurrency, type SessionData } from '../analysis';
import { loadCache } from '../cliCache';
import { getCacheDir } from '../dataDir';
import { discoverSessionFiles, processSessionFileForSync } from '../helpers';
import { statSessionFile } from '../sessionProcessing';
import { currentSyncEnvironment, requireSyncRepository, resolveSyncToken, SYNC_TOKEN_ENV } from '../usageSyncRun';
import { createSessionAttributesCache } from '../../../src/sessionRepository';
import { dedupeUsageRows, type UsageSyncRow } from '../../../src/usageSync';
import { buildSessionUsageRows, hasUsageToSync } from '../../../src/usageSyncRows';
import { isSyncThrottled, readSyncState, runUsageSync, syncTitlesEnabled, type UsageSyncRunResult } from '../../../src/usageSyncUpload';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

interface SyncOptions {
	now?: boolean;
	quiet?: boolean;
	detach?: boolean;
}

/** How long `--now` waits for a sync that is already running, which may have missed the last turn. */
const LOCK_WAIT_MS = 5_000;

/** One row per day the session was used. */
export function sessionUsageRows(data: SessionData, repository: string | undefined, homeDir: string = os.homedir(), withTitle: boolean = syncTitlesEnabled()): UsageSyncRow[] {
	return buildSessionUsageRows(data, repository, homeDir, withTitle);
}

/** Whether a file without a parse holds something: an empty or deleted one has nothing to miss. */
async function isUnreadable(file: string): Promise<boolean> {
	return statSessionFile(file).then(stats => stats.size > 0, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
}

/** The rows of these session files, and how many could not be read. `parse` is only replaced in tests. */
export async function collectUsageRows(files: string[], parse: typeof processSessionFileForSync = processSessionFileForSync, withTitles: boolean = syncTitlesEnabled()): Promise<{ rows: UsageSyncRow[]; unreadable: number }> {
	const walkCache = createSessionAttributesCache();
	let unreadable = 0;
	const perFile = await runWithConcurrency(files, async file => {
		const session = await parse(file, walkCache).catch(() => null);
		if (!session) {
			if (await isUnreadable(file)) { unreadable++; }
			return [];
		}
		return hasUsageToSync(session.data) ? sessionUsageRows(session.data, session.repository, undefined, withTitles) : [];
	});
	return { rows: dedupeUsageRows(perFile.flatMap(rows => rows ?? [])), unreadable };
}

function runSync(repository: string, options: SyncOptions, useCache: boolean): Promise<UsageSyncRunResult> {
	return runUsageSync({
		host: 'cli',
		repository,
		dataDir: getCacheDir(),
		env: process.env,
		hostname: os.hostname(),
		force: options.now,
		lockWaitMs: options.now ? LOCK_WAIT_MS : 0,
		titles: syncTitlesEnabled(),
		collectRows: async withTitles => {
			if (useCache) { loadCache(); }
			return collectUsageRows(await discoverSessionFiles(), processSessionFileForSync, withTitles);
		},
		getToken: () => resolveSyncToken(repository),
	});
}

/** The same sync in a process that outlives this one: hooks can have as little as 1.5 seconds. */
function spawnDetachedSync(options: SyncOptions, globalArgs: string[]): void {
	const child = spawn(process.execPath, [process.argv[1], ...globalArgs, 'sync', '--quiet', ...(options.now ? ['--now'] : [])], {
		detached: true,
		stdio: 'ignore',
		windowsHide: true,
		cwd: os.homedir(),
	});
	child.on('error', () => { /* the next sync catches up */ });
	child.unref();
}

function describeResult(result: UsageSyncRunResult, repository: string): { text: string; failed?: boolean } {
	switch (result.status) {
		case 'synced': return { text: `Synced ${result.months.join(', ')} to ${repository} as "${result.environment?.name}" (${result.environment?.type}).` };
		case 'unchanged': return { text: `Nothing new to sync to ${repository}.` };
		case 'throttled': return { text: 'Skipped: the last attempt was less than 15 minutes ago. Use --now to sync anyway.' };
		case 'busy': return { text: 'Another sync is running.' };
		case 'no-credential': return { text: `No usable GitHub credential found. Sign in to github.com with git, or set ${SYNC_TOKEN_ENV} to a valid token.`, failed: true };
	}
}

async function syncAction(options: SyncOptions, command: Command): Promise<void> {
	const globals = command.parent?.opts() ?? {};
	const repository = requireSyncRepository();
	if (options.detach) {
		// Checked here too, so a throttled run costs no extra process. Without the lock this may not
		// create an ID; an installation that has none has never synced and is not throttled.
		const environment = await currentSyncEnvironment();
		if (options.now || !isSyncThrottled(await readSyncState(getCacheDir(), repository, environment.id))) {
			spawnDetachedSync(options, [...(globals.cache === false ? ['--no-cache'] : []), ...(globals.wsl === false ? ['--no-wsl'] : [])]);
		}
		return;
	}
	const result = await runSync(repository, options, globals.cache !== false);
	const { text, failed } = describeResult(result, repository);
	if (options.quiet) { return; }
	if (failed) { throw new Error(text); }
	process.stdout.write(`${sanitizeForDisplay(text)}\n`);
	if (result.unreadable) {
		process.stderr.write(`${chalk.yellow(`${result.unreadable} session file(s) could not be read, so their latest usage is not included. The next sync tries them again.`)}\n`);
	}
}

/** Session parsing logs skipped files; a hook must stay silent. */
function silenceConsole(): void {
	const silent = (): void => { /* --quiet */ };
	Object.assign(console, { log: silent, info: silent, debug: silent, warn: silent, error: silent });
}

export const syncCommand = new Command('sync')
	.description('Upload this machine\'s usage to a private GitHub repository you own')
	.option('--now', 'Sync even if the last attempt was less than 15 minutes ago')
	.option('--quiet', 'Print nothing and always exit 0, for hooks and statuslines')
	.option('--detach', 'Sync in a background process and return at once')
	.action(async (options: SyncOptions, command: Command) => {
		if (options.quiet) { silenceConsole(); }
		try {
			await syncAction(options, command);
		} catch (error) {
			if (options.quiet) { return; }
			process.stderr.write(`${chalk.red(sanitizeForDisplay((error as Error).message))}\n`);
			process.exitCode = 1;
		}
	});
