/**
 * "How this was counted" for the Wrapped review: per editor, how many session files were found and
 * what happened to each, plus the usage kept for sessions whose files are gone.
 *
 * Its purpose is to make a total checkable. A month that looks too small is usually explained by
 * one of these lines: an editor whose logs on disk only reach back a few months (the tool deleted
 * older ones), a file over the size the parser reads, or a file that could not be read.
 *
 * Editor-neutral: the host records each file's outcome; this only counts.
 */
import type { WrappedSessionInput } from './wrappedBuilder';
import type { WrappedCoverage, WrappedEditorCoverage } from './wrappedData';
import { preferActualTokens } from './statsHelpers';
import { sessionContributesToTotals, sessionCountsAsSession } from './sessionCounting';
import { toLocalDayKey } from './utils/dayKeys';

export type WrappedFileOutcome = 'analysed' | 'beforeWindow' | 'tooLarge' | 'unreadable';

export interface WrappedFileRecord {
	editor: string;
	outcome: WrappedFileOutcome;
	/** Last-write time, when the file could be stat'ed. */
	mtimeMs?: number;
}

const OUTCOME_FIELD: Record<WrappedFileOutcome, 'analysed' | 'beforeWindow' | 'tooLarge' | 'unreadable'> = {
	analysed: 'analysed', beforeWindow: 'beforeWindow', tooLarge: 'tooLarge', unreadable: 'unreadable',
};

export function buildWrappedCoverage(files: readonly WrappedFileRecord[], retained: readonly WrappedSessionInput[]): WrappedCoverage {
	const byEditor = new Map<string, WrappedEditorCoverage & { oldestMs: number }>();
	for (const file of files) {
		let entry = byEditor.get(file.editor);
		if (!entry) {
			entry = { editor: file.editor, files: 0, analysed: 0, beforeWindow: 0, tooLarge: 0, unreadable: 0, oldestLogDay: null, oldestMs: Infinity };
			byEditor.set(file.editor, entry);
		}
		entry.files++;
		entry[OUTCOME_FIELD[file.outcome]]++;
		if (file.mtimeMs !== undefined && Number.isFinite(file.mtimeMs) && file.mtimeMs < entry.oldestMs) { entry.oldestMs = file.mtimeMs; }
	}
	const editors = [...byEditor.values()]
		.map(({ oldestMs, ...entry }) => ({ ...entry, oldestLogDay: Number.isFinite(oldestMs) ? toLocalDayKey(new Date(oldestMs)) : null }))
		.sort((a, b) => b.files - a.files || a.editor.localeCompare(b.editor));
	let retainedSessions = 0;
	let retainedTokens = 0;
	for (const { session, sessionFile } of retained) {
		const countable = { tokens: preferActualTokens(session.actualTokens, session.tokens), interactions: session.interactions, file: sessionFile };
		if (!sessionContributesToTotals(countable)) { continue; }
		retainedTokens += countable.tokens;
		retainedSessions += Number(sessionCountsAsSession(countable));
	}
	return { files: files.length, editors, retainedSessions, retainedTokens };
}
