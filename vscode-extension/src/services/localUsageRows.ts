/** This machine's usage rows from the sessions the extension already parsed, the same ones the CLI's `sync` uploads. */
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import { extensionEntryNumbers } from '../../../src/extensionSessionCache';
import type { SessionFileCache } from '../../../src/types';
import { dedupeUsageRows, type UsageSyncRow } from '../../../src/usageSync';
import { buildSessionUsageRows, hasUsageToSync, syncActivity, syncSessionDetails } from '../../../src/usageSyncRows';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { dedupeByNormalizedKeyKeepGreatest } from '../../../src/utils/pathUtils';
import { repositoryOrRecorded } from '../../../src/workItemCollector';
import { yieldToEventLoop } from '../utils/promises';

/** Sessions converted between two pauses, so a large cache does not hold up the extension host. */
const SESSIONS_PER_SLICE = 100;

export interface LocalUsageHost {
	readonly cacheManager: { readonly cache: ReadonlyMap<string, SessionFileCache> };
	readonly ecosystems: readonly IEcosystemAdapter[];
	findEcosystem(filePath: string): IEcosystemAdapter | null;
	getEditorTypeFromPath(filePath: string): string;
}

export interface LocalUsageOptions {
	homeDir: string;
	/** Leave out sessions without usage on or after this day. */
	since?: string;
	/** Only these session files; without it every cached one. */
	files?: readonly string[];
	titles: boolean;
}

/** Whether any of the session's usage can fall on or after `since`. */
function reachesPeriod(entry: SessionFileCache, since: string): boolean {
	return toLocalDayKey(new Date(entry.mtime)) >= since || Object.keys(entry.dailyRollups ?? {}).some(day => day >= since);
}

/** Repositories that were looked up, for as long as the session is not parsed again. */
const recordedRepositories = new WeakMap<SessionFileCache, Promise<string | undefined>>();

/**
 * The session's repository as the CLI finds it. Copilot CLI writes it down next to the log, which
 * the parse does not read. Other adapters have been asked by the parse, and would read the log again.
 */
function sessionRepository(host: LocalUsageHost, file: string, entry: SessionFileCache, adapter: IEcosystemAdapter | null): Promise<string | undefined> | string | undefined {
	if (adapter && adapter.id !== 'copilotcli') { return entry.repository; }
	let repository = recordedRepositories.get(entry);
	if (!repository) {
		repository = repositoryOrRecorded(entry.repository, host.ecosystems, file).catch(() => undefined);
		recordedRepositories.set(entry, repository);
	}
	return repository;
}

export async function localUsageRows(host: LocalUsageHost, { homeDir, since, files, titles }: LocalUsageOptions): Promise<UsageSyncRow[]> {
	const { cache } = host.cacheManager;
	const wanted = files ? files.flatMap((file): Array<[string, SessionFileCache]> => { const entry = cache.get(file); return entry ? [[file, entry]] : []; }) : cache;
	const sessions = dedupeByNormalizedKeyKeepGreatest(new Map(wanted), entry => entry.mtime)
		.filter(([, entry]) => !entry.detailsOnly && (since === undefined || reachesPeriod(entry, since)));
	const rows: UsageSyncRow[] = [];
	for (const [index, [file, entry]] of sessions.entries()) {
		if (index > 0 && index % SESSIONS_PER_SLICE === 0) { await yieldToEventLoop(); }
		const adapter = host.findEcosystem(file);
		const session = {
			...extensionEntryNumbers(entry, new Date(entry.mtime)), file,
			editorSource: host.getEditorTypeFromPath(file),
			syncDetails: { ...syncSessionDetails(adapter?.id, file, entry), activity: syncActivity(entry.usageAnalysis, entry.title) },
		};
		if (hasUsageToSync(session)) { rows.push(...buildSessionUsageRows(session, await sessionRepository(host, file, entry, adapter), homeDir, titles)); }
	}
	return dedupeUsageRows(rows);
}
