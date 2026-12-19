/**
 * One definition of "does this session count in window W", shared by every view.
 *
 * Before this module the "sessions in the last 30 days" figure came from four places
 * (Details, Chart/Efficiency, Usage Analysis, Prompt Cache), each with its own filter and
 * window. A session now counts when ALL of these hold:
 *
 * - it has events dated in the window (its token-event days, not its file mtime — a file
 *   touched recently with only old events does not count),
 * - it has tokens > 0 and interactions > 0 (a file with neither is not a session), and
 * - it is not a sub-agent transcript: those are folded into their parent session, so their
 *   tokens still count in the totals but they are never a session of their own.
 *
 * The rolling "last 30 days" window is {@link LAST_30_DAYS} calendar dates including today
 * (`today - 29`), the same window as `getTimeWindowStartDate('last30', now)`.
 */
import type { DailyTokenStats } from './types';
import { getTimeWindowStartDayKey } from './timeWindows';

/** Calendar dates in the rolling "last 30 days" window, today included. */
export const LAST_30_DAYS = 30;

/** First day key (YYYY-MM-DD, local) of the rolling last-30-days window. */
export function last30DaysStartKey(now: Date): string {
	return getTimeWindowStartDayKey('last30', now);
}

/**
 * True for a Claude Code sub-agent / workflow transcript
 * (`<project>/<sessionId>/subagents/**.jsonl`), which belongs to its parent session.
 */
export function isSubAgentTranscriptPath(file: string | undefined): boolean {
	return !!file && /[\\/]subagents[\\/]/.test(file);
}

/** The facts the counting rule needs about a session. */
export interface CountableSession {
	/** Effective session tokens. */
	tokens: number;
	interactions: number;
	/** The session's file or virtual path; used to recognise a sub-agent transcript. */
	file?: string;
}

/**
 * Whether a session file contributes to token/usage totals. A normal file needs
 * interactions > 0; a sub-agent transcript never has any (every user event is a sidechain
 * event), so it contributes whenever it has tokens (issue #2834). It still never counts as a
 * session of its own: that stays {@link sessionCountsAsSession}.
 */
export function sessionContributesToTotals(session: CountableSession): boolean {
	if (session.tokens <= 0) { return false; }
	return session.interactions > 0 || isSubAgentTranscriptPath(session.file);
}

/** Whether a session is a session at all: tokens and interactions, and not a sub-agent transcript. */
export function sessionCountsAsSession(session: CountableSession): boolean {
	return session.tokens > 0 && session.interactions > 0 && !isSubAgentTranscriptPath(session.file);
}

/**
 * How one period's slice of a long-running (Copilot project) session counts there. Whether it is a
 * session at all is the whole session's question: a slice can have tokens and exact cost but no
 * turn (a prompt sent before midnight whose calls ran past it), or turns but no recorded tokens,
 * and judging the slice alone would drop that usage from the period. The slice contributes when
 * the session does and the slice has tokens, turns or exact cost; it counts as a session in the period only
 * when the session is one and has turns there.
 */
export function projectSliceCounting(lifetime: CountableSession, slice: { tokens: number; interactions: number; exactCostDollars?: number }): { contributes: boolean; countsAsSession: boolean } {
	// A slice with only a charge (billing on a day whose calls carried no tokens) still contributes it.
	const contributes = sessionContributesToTotals(lifetime) && (slice.tokens > 0 || slice.interactions > 0 || (slice.exactCostDollars ?? 0) > 0);
	return { contributes, countsAsSession: contributes && sessionCountsAsSession(lifetime) && slice.interactions > 0 };
}

/**
 * Whether a session counts in the window that starts on `startKey` (inclusive) and, when
 * given, ends on `endKey` (inclusive). `activeDayKeys` are the days carrying the session's
 * events (the keys of its daily rollups / fractions).
 */
export function sessionCountsInWindow(
	session: CountableSession & { activeDayKeys: Iterable<string> },
	startKey: string,
	endKey?: string,
): boolean {
	if (!sessionCountsAsSession(session)) { return false; }
	for (const day of session.activeDayKeys) {
		if (day >= startKey && (endKey === undefined || day <= endKey)) { return true; }
	}
	return false;
}

/** The latest of a session's active day keys, or undefined when it has none. */
export function lastActiveDayKey(activeDayKeys: Iterable<string>): string | undefined {
	let last: string | undefined;
	for (const day of activeDayKeys) {
		if (last === undefined || day > last) { last = day; }
	}
	return last;
}

/**
 * A short opaque id for a session, derived from its path (cyrb53, base 36). It is only used
 * to count one session once across several days; it is not reversible to the path.
 */
export function opaqueSessionId(file: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < file.length; i++) {
		const ch = file.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Records a session on a day entry, once. */
export function addSessionIdToDay(entry: Pick<DailyTokenStats, 'sessionIds'>, sessionId: string): void {
	const ids = entry.sessionIds ?? (entry.sessionIds = []);
	if (!ids.includes(sessionId)) { ids.push(sessionId); }
}

/**
 * Distinct sessions across a set of days. A session active on several days counts once.
 * Days that carry no `sessionIds` (older cached or hand-built stats) fall back to their
 * per-day `sessions` count, which then over-counts a multi-day session.
 */
export function countDistinctSessions(days: ReadonlyArray<Pick<DailyTokenStats, 'sessions' | 'sessionIds'>>): number {
	const ids = new Set<string>();
	let withoutIds = 0;
	for (const day of days) {
		if (day.sessionIds && day.sessionIds.length > 0) {
			for (const id of day.sessionIds) { ids.add(id); }
		} else {
			withoutIds += day.sessions;
		}
	}
	return ids.size + withoutIds;
}
