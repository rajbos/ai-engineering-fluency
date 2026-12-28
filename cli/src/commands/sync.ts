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
import * as path from 'path';

import { effectiveTokens, runWithConcurrency, type SessionData } from '../analysis';
import { loadCache } from '../cliCache';
import { dailyRollupsFromCliData } from '../copilotProjectSessions';
import { getCacheDir } from '../dataDir';
import { discoverSessionFiles, processSessionFileForSync } from '../helpers';
import { releaseRefreshLock, tryAcquireRefreshLock } from './segment';
import { modelPricing, statSessionFile } from '../sessionProcessing';
import {
	detectSyncEnvironment,
	isSyncThrottled,
	readSyncState,
	requireSyncRepository,
	resolveSyncToken,
	storedInstallationId,
	syncTitlesEnabled,
	uploadUsage,
	writeSyncState,
	SYNC_TOKEN_ENV,
	type SyncState,
	type SyncUploadResult,
} from '../usageSyncRun';
import { getPricingSourceForEditor } from '../../../src/chartDataBuilder';
import { sessionContributesToTotals } from '../../../src/sessionCounting';
import { createSessionAttributesCache } from '../../../src/sessionRepository';
import { calculateEstimatedCost, NANO_AIU_TO_DOLLARS } from '../../../src/tokenEstimation';
import type { DailyRollupEntry, ModelUsage } from '../../../src/types';
import { apportion, dedupeUsageRows, syncParentSessionId, syncSessionId, syncTitle, withSessionDetails, type UsageSyncEnvironment, type UsageSyncModel, type UsageSyncRow } from '../../../src/usageSync';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';
import { repositoryIdentity } from '../../../src/workspaceGrouping';

interface SyncOptions {
	now?: boolean;
	quiet?: boolean;
	detach?: boolean;
}

/** How long `--now` waits for a sync that is already running, which may have missed the last turn. */
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 250;

const MODEL_COUNTS = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheCreationTokens', 'cacheCreation1hTokens'] as const;

/** A model's tokens in parts that don't overlap: input includes the cache tokens, and cache writes include the 1-hour ones. */
function tokenParts(usage: ModelUsage[string]): number[] {
	const read = usage.cachedReadTokens ?? 0;
	const written = usage.cacheCreationTokens ?? 0;
	const written1h = Math.min(usage.cacheCreation1hTokens ?? 0, written);
	return [Math.max(0, usage.inputTokens - read - written), read, written - written1h, written1h, usage.outputTokens];
}

/** Whether the parts are the whole usage. They are not when there are more cached tokens than input. */
function partsAddUp(usage: ModelUsage[string]): boolean {
	return tokenParts(usage).reduce((a, b) => a + b, 0) === usage.inputTokens + usage.outputTokens;
}

/** Whether rounding each day left the days off: from the session's counts, or with more cached tokens than input. */
function isRoundingGap(total: ModelUsage[string], days: ReadonlyArray<ModelUsage[string]>): boolean {
	const gaps = MODEL_COUNTS.map(count => Math.abs((total[count] ?? 0) - days.reduce((sum, day) => sum + (day[count] ?? 0), 0)));
	return (gaps.some(gap => gap > 0) || !days.every(partsAddUp)) && gaps.every(gap => gap <= days.length);
}

/**
 * Each day's models, adding up to the session's. The day split rounds every day on its own, which
 * can leave the days a few tokens off; a larger difference is not rounding and is left alone.
 * The parts are split, not the counts, so no day gets more cached tokens than it has input.
 */
function dayModels(days: readonly DailyRollupEntry[], session: ModelUsage, fractions: readonly number[]): ModelUsage[] {
	const result: ModelUsage[] = days.map(day => Object.fromEntries(Object.entries(day.modelUsage).map(([model, usage]) => [model, { ...usage }])));
	for (const [model, total] of Object.entries(session)) {
		const usedDays = [...result.keys()].filter(i => Object.hasOwn(result[i], model));
		const used = usedDays.map(i => result[i][model]);
		// A source that itself reports more cached tokens than input can't be split this way.
		if (!partsAddUp(total) || !isRoundingGap(total, used)) { continue; }
		const dayParts = used.map(tokenParts);
		const split = tokenParts(total).map((part, p) => apportion(part, dayParts.map(day => day[p]), usedDays.map(i => fractions[i])));
		used.forEach((usage, i) => {
			const [uncached, read, written5m, written1h, output] = split.map(days => days[i]);
			Object.assign(usage, {
				inputTokens: uncached + read + written5m + written1h,
				outputTokens: output,
				cachedReadTokens: read,
				cacheCreationTokens: written5m + written1h,
				cacheCreation1hTokens: written1h,
			});
		});
	}
	return result;
}

function syncModels(modelUsage: ModelUsage): Record<string, UsageSyncModel> {
	return Object.fromEntries(Object.entries(modelUsage).map(([model, usage]) => [model, {
		inputTokens: Math.round(usage.inputTokens),
		outputTokens: Math.round(usage.outputTokens),
		...(usage.cachedReadTokens ? { cachedReadTokens: Math.round(usage.cachedReadTokens) } : {}),
		...(usage.cacheCreationTokens ? { cacheCreationTokens: Math.round(usage.cacheCreationTokens) } : {}),
	}]));
}

/** The day's exact Copilot charge when there is one, else an estimate from the models that are uploaded. */
function dayCostUsd(rollup: DailyRollupEntry, models: ModelUsage, editor: string): number {
	const cost = rollup.copilotExactCostDollars ?? calculateEstimatedCost(models, modelPricing, getPricingSourceForEditor(editor));
	return Math.round(cost * 1_000_000) / 1_000_000;
}

/** Whether the session has usage to upload. Copilot can also bill one that has no tokens at all. */
function hasUsage(data: SessionData): boolean {
	return data.copilotNanoAiu > 0
		|| Object.values(data.dailyRollups ?? {}).some(day => (day.copilotExactCostDollars ?? 0) > 0)
		|| sessionContributesToTotals({ tokens: data.tokens, interactions: data.interactions, file: data.file });
}

/** Copilot can bill a day without tokens or turns, and a small model count can land on a day without either. */
function hasCounts(row: UsageSyncRow): boolean {
	return row.tokens > 0 || row.interactions > 0 || row.costUsd > 0
		|| Object.values(row.models).some(model => Object.values(model).some(count => count > 0));
}

/** One row per day the session was used. */
export function sessionUsageRows(data: SessionData, repository: string | undefined, homeDir: string = os.homedir(), withTitle: boolean = syncTitlesEnabled()): UsageSyncRow[] {
	const exactCost = data.copilotNanoAiu > 0 ? data.copilotNanoAiu * NANO_AIU_TO_DOLLARS : undefined;
	const session = syncSessionId(data.file, homeDir);
	// Drops local remotes and any credential in the URL.
	const identity = repositoryIdentity(repository);
	const total = effectiveTokens(data);
	const useActual = total === data.actualTokens;
	const days = Object.entries(dailyRollupsFromCliData(data, exactCost));
	// The unrounded split, for counts so small that every day rounds to 0.
	const fractions = days.map(([day]) => (Object.hasOwn(data.dailyFractions, day) ? data.dailyFractions[day] : 0));
	const turns = apportion(Math.max(0, data.interactions), days.map(([, rollup]) => rollup.interactions), fractions);
	const tokens = apportion(total, days.map(([, rollup]) => (useActual ? rollup.actualTokens : rollup.tokens)), fractions);
	const models = dayModels(days.map(([, rollup]) => rollup), data.modelUsage, fractions);
	const rows = days
		.map(([day, rollup], i): UsageSyncRow => ({
			session,
			day,
			editor: data.editorSource,
			...(identity ? { repository: identity } : {}),
			interactions: turns[i],
			tokens: tokens[i],
			costUsd: dayCostUsd(rollup, models[i], data.editorSource),
			models: syncModels(models[i]),
		}))
		.filter(hasCounts);
	return withSessionDetails(rows, {
		title: withTitle ? syncTitle(data.syncDetails?.title) : undefined,
		lastActivity: data.syncDetails?.lastActivity,
		parent: syncParentSessionId(data.file, homeDir),
	});
}

/** Whether a file without a parse holds something: an empty or deleted one has nothing to miss. */
async function isUnreadable(file: string): Promise<boolean> {
	return statSessionFile(file).then(stats => stats.size > 0, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
}

/** The rows of these session files, and how many could not be read. `parse` is only replaced in tests. */
export async function collectUsageRows(files: string[], parse: typeof processSessionFileForSync = processSessionFileForSync): Promise<{ rows: UsageSyncRow[]; unreadable: number }> {
	const walkCache = createSessionAttributesCache();
	let unreadable = 0;
	const perFile = await runWithConcurrency(files, async file => {
		const session = await parse(file, walkCache).catch(() => null);
		if (!session) {
			if (await isUnreadable(file)) { unreadable++; }
			return [];
		}
		return hasUsage(session.data) ? sessionUsageRows(session.data, session.repository) : [];
	});
	return { rows: dedupeUsageRows(perFile.flatMap(rows => rows ?? [])), unreadable };
}

async function acquireLock(lockPath: string, waitMs: number): Promise<boolean> {
	const deadline = Date.now() + waitMs;
	while (!tryAcquireRefreshLock(lockPath)) {
		if (Date.now() >= deadline) { return false; }
		await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
	}
	return true;
}

type SyncResult = (SyncUploadResult | { status: 'throttled' } | { status: 'busy' }) & { environment?: UsageSyncEnvironment; unreadable?: number };

async function runSync(repository: string, options: SyncOptions, useCache: boolean): Promise<SyncResult> {
	const lockPath = path.join(getCacheDir(), 'usage-sync.lock');
	if (!await acquireLock(lockPath, options.now ? LOCK_WAIT_MS : 0)) { return { status: 'busy' }; }
	try {
		// Both under the lock: a first run creates the environment's ID, and a run that just
		// finished may have changed the state.
		const environment = detectSyncEnvironment();
		const previous = readSyncState(repository, environment.id);
		if (!options.now && isSyncThrottled(previous)) { return { status: 'throttled' }; }
		const state: SyncState = { ...previous, lastRunAt: new Date().toISOString() };
		// Saved before the work, so a failing sync is not retried on every statusline refresh.
		writeSyncState(state);
		if (useCache) { loadCache(); }
		const { rows, unreadable } = await collectUsageRows(await discoverSessionFiles());
		const result = await uploadUsage({ repository, environment, rows, state, getToken: () => resolveSyncToken(repository), saveState: writeSyncState });
		return { ...result, environment, unreadable };
	} finally {
		releaseRefreshLock(lockPath);
	}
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

function describeResult(result: SyncResult, repository: string): { text: string; failed?: boolean } {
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
		const environment = detectSyncEnvironment(undefined, undefined, undefined, () => storedInstallationId() ?? '');
		if (options.now || !isSyncThrottled(readSyncState(repository, environment.id))) {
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
