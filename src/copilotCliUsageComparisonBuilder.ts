/**
 * Builds the diagnostics "Usage Sources" payload (see copilotCliUsageComparison.ts): reads each
 * Copilot CLI session's exact sources and records which one the extension reports.
 *
 * The choice of reported source is not re-implemented here: it goes through the same functions
 * the token pipeline uses (pickHigherCopilotCliUsage, inFileUsageWins), so the tab cannot drift
 * from the numbers shown everywhere else.
 */
import * as fs from 'fs';
import {
	extractCopilotCliSessionId,
	getCopilotCliOtelStatus,
	getCopilotCliOtelUsage,
	getCopilotCliStoreUsage,
	pickHigherCopilotCliUsage,
	type CopilotCliOtelSessionUsage,
} from './copilotCliOtel';
import { inFileUsageWins, readCliInFileUsage, type CliInFileUsage } from './cliUsageRecords';
import { COPILOT_FUSION_MODEL_ID } from './hydrafusion';
import {
	summarizeCopilotCliUsageComparison,
	type CopilotCliUsageComparison,
	type CopilotCliUsageComparisonSession,
} from './copilotCliUsageComparison';

export interface CopilotCliUsageComparisonDeps {
	/** Last-modified time of a session file (the host's stat also understands session-store.db virtual paths). */
	statMtime: (sessionFile: string) => Promise<Date>;
	/** Looks up a session in the billing table; defaults to the real session-store.db. */
	getStoreUsage?: (sessionFile: string) => Promise<CopilotCliOtelSessionUsage | null>;
	/** Looks up a session in the OTel export; defaults to the real export index. */
	getOtelUsage?: (sessionFile: string) => Promise<CopilotCliOtelSessionUsage | null>;
}

/** Exact totals from a session's own events.jsonl; null for database-only sessions and unreadable files. */
async function readInFileUsage(sessionFile: string): Promise<CliInFileUsage | null> {
	if (!sessionFile.endsWith('.jsonl')) { return null; }
	try {
		const inFile = readCliInFileUsage((await fs.promises.readFile(sessionFile, 'utf8')).split('\n'));
		return inFile && inFile.actualTokens > 0 ? inFile : null;
	} catch {
		return null;
	}
}

async function lastActivityOf(sessionFile: string, deps: CopilotCliUsageComparisonDeps): Promise<string | null> {
	try { return (await deps.statMtime(sessionFile)).toISOString(); } catch { return null; }
}

/** One session's row, or null when the OTel export has nothing for it (the tab lists exported sessions only). */
async function compareSession(file: string, sessionId: string, deps: CopilotCliUsageComparisonDeps): Promise<CopilotCliUsageComparisonSession | null> {
	const otel = await (deps.getOtelUsage ?? getCopilotCliOtelUsage)(file);
	if (!otel) { return null; }
	const store = await (deps.getStoreUsage ?? getCopilotCliStoreUsage)(file);
	const inFile = await readInFileUsage(file);

	// `otel` is non-null, so a looked-up source always exists.
	const lookedUp = pickHigherCopilotCliUsage(store, otel)!;
	const fileWins = inFile !== null && inFileUsageWins(inFile.actualTokens, lookedUp.usage.actualTokens);
	return {
		file,
		sessionId,
		models: Object.keys(fileWins ? inFile.modelUsage : lookedUp.usage.modelUsage),
		lastActivity: await lastActivityOf(file, deps),
		storeTokens: store ? store.actualTokens : null,
		otelTokens: otel.actualTokens,
		fileTokens: inFile ? inFile.actualTokens : null,
		fileSource: inFile ? inFile.source : null,
		reportedTokens: fileWins ? inFile.actualTokens : lookedUp.usage.actualTokens,
		reportedSource: fileWins ? inFile.source : lookedUp.source,
		otelHasFusionCalls: Object.hasOwn(otel.modelUsage, COPILOT_FUSION_MODEL_ID),
	};
}

/** Compares every Copilot CLI session in `sessionFiles` that the OTel export also covers. */
export async function computeCopilotCliUsageComparison(sessionFiles: string[], deps: CopilotCliUsageComparisonDeps): Promise<CopilotCliUsageComparison> {
	const status = await getCopilotCliOtelStatus();
	const sessions: CopilotCliUsageComparisonSession[] = [];
	let sessionsChecked = 0;
	for (const file of sessionFiles) {
		const sessionId = extractCopilotCliSessionId(file);
		if (!sessionId) { continue; }
		sessionsChecked++;
		const session = await compareSession(file, sessionId, deps);
		if (session) { sessions.push(session); }
	}
	sessions.sort((a, b) => b.reportedTokens - a.reportedTokens);
	return {
		otelDirExists: status.dirExists,
		otelFileCount: status.fileCount,
		otelSessionsIndexed: status.sessionsIndexed,
		sessionsChecked,
		...summarizeCopilotCliUsageComparison(sessions),
		sessions,
	};
}
