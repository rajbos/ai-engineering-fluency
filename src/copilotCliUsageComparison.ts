/**
 * The diagnostics "Usage Sources" tab: for each Copilot CLI session found in the OpenTelemetry
 * file export, what every exact source counted and which one is reported.
 *
 * Pure data and arithmetic only (no Node or VS Code imports): the extension host builds the
 * session rows, and both the host and the webview summarise them with the functions here.
 *
 * A session can have up to three exact sources, each of which can miss part of it and none of
 * which over-counts, so the highest is reported (see getCopilotCliExactUsage() and
 * estimateTokensFromJsonlSession()):
 *
 * - `store`: the `assistant_usage_events` billing table in `~/.copilot/session-store.db`
 * - `otel`: `chat` spans in the OpenTelemetry file export
 * - the session's own events.jsonl: `shutdown` totals or per-call `usage-records`
 */

/** An exact source a session's reported token count can come from. */
export type CopilotCliUsageSourceId = 'store' | 'otel' | 'shutdown' | 'usage-records';

/** One Copilot CLI session present in the OTel export. Token counts are input + output; null = the source has nothing for it. */
export interface CopilotCliUsageComparisonSession {
	file: string;
	sessionId: string;
	/** Models of the reported source. */
	models: string[];
	/** Session file mtime (ISO string), used for the tab's date-range filter. Null if stat failed. */
	lastActivity: string | null;
	storeTokens: number | null;
	otelTokens: number | null;
	/** Exact total from the session's own events.jsonl; null for database-only sessions and files without one. */
	fileTokens: number | null;
	fileSource: 'shutdown' | 'usage-records' | null;
	/** What the extension reports for the session: the highest of the sources above. */
	reportedTokens: number;
	reportedSource: CopilotCliUsageSourceId;
	/** The export holds Copilot Fusion calls for this session, which carry no token counts there. */
	otelHasFusionCalls: boolean;
}

/** Totals over a set of compared sessions. */
export interface CopilotCliUsageComparisonSummary {
	sessionsMatched: number;
	totalReportedTokens: number;
	/** Sessions that at least two sources have data for. */
	sessionsCrossChecked: number;
	/** Cross-checked sessions where every source is within AGREEMENT_TOLERANCE of the reported count. */
	sessionsAgreeing: number;
	/** Tokens reported only because the OTel export counted more than every other source. */
	addedByOtelTokens: number;
	/** How many sessions each source is the reported one for. */
	reportedBySource: Record<CopilotCliUsageSourceId, number>;
}

/** The payload the diagnostics webview renders. */
export interface CopilotCliUsageComparison extends CopilotCliUsageComparisonSummary {
	otelDirExists: boolean;
	otelFileCount: number;
	otelSessionsIndexed: number;
	/** Copilot CLI sessions found locally, with or without OTel data. */
	sessionsChecked: number;
	/** Every compared session, largest reported count first. */
	sessions: CopilotCliUsageComparisonSession[];
}

/** A source "agrees" when it counted at least this share of the reported tokens. */
export const AGREEMENT_TOLERANCE = 0.95;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The sources that have data for a session, as [source id, tokens] pairs. */
function availableSources(s: CopilotCliUsageComparisonSession): Array<[CopilotCliUsageSourceId, number]> {
	const sources: Array<[CopilotCliUsageSourceId, number]> = [];
	if (s.storeTokens !== null && s.storeTokens !== undefined) { sources.push(['store', num(s.storeTokens)]); }
	if (s.otelTokens !== null && s.otelTokens !== undefined) { sources.push(['otel', num(s.otelTokens)]); }
	if (s.fileTokens !== null && s.fileTokens !== undefined && s.fileSource) { sources.push([s.fileSource, num(s.fileTokens)]); }
	return sources;
}

/** True when a record with `tokens` holds only part of a session reported at `reported` (below AGREEMENT_TOLERANCE). */
export function isPartialCopilotCliUsageRecord(tokens: number, reported: number): boolean {
	return shareOfReported(num(tokens), num(reported)) < AGREEMENT_TOLERANCE;
}

/** Share of the reported count a source has, 0..1 (1 when nothing was reported). */
function shareOfReported(tokens: number, reported: number): number {
	return reported > 0 ? Math.min(1, tokens / reported) : 1;
}

export function summarizeCopilotCliUsageComparison(sessions: CopilotCliUsageComparisonSession[]): CopilotCliUsageComparisonSummary {
	const summary: CopilotCliUsageComparisonSummary = {
		sessionsMatched: sessions.length,
		totalReportedTokens: 0,
		sessionsCrossChecked: 0,
		sessionsAgreeing: 0,
		addedByOtelTokens: 0,
		reportedBySource: { store: 0, otel: 0, shutdown: 0, 'usage-records': 0 },
	};
	for (const s of sessions) {
		const reported = num(s.reportedTokens);
		summary.totalReportedTokens += reported;
		if (Object.hasOwn(summary.reportedBySource, s.reportedSource)) { summary.reportedBySource[s.reportedSource]++; }
		const sources = availableSources(s);
		if (sources.length >= 2) {
			summary.sessionsCrossChecked++;
			if (sources.every(([, tokens]) => shareOfReported(tokens, reported) >= AGREEMENT_TOLERANCE)) { summary.sessionsAgreeing++; }
		}
		const bestWithoutOtel = Math.max(0, ...sources.filter(([id]) => id !== 'otel').map(([, tokens]) => tokens));
		summary.addedByOtelTokens += Math.max(0, num(s.otelTokens) - bestWithoutOtel);
	}
	return summary;
}

/** Display names, as used in the tab's columns and notes. */
export const COPILOT_CLI_USAGE_SOURCE_LABELS: Record<CopilotCliUsageSourceId, string> = {
	store: 'Billing table',
	otel: 'OTel export',
	shutdown: 'Session file (shutdown totals)',
	'usage-records': 'Session file (usage records)',
};

/** How a session's records relate: the only one, all in agreement, or some holding only part of it. */
export type CopilotCliUsageRelation =
	| { kind: 'only' }
	| { kind: 'agree' }
	| {
		kind: 'partial';
		/** The records below AGREEMENT_TOLERANCE: whole percent of the reported count, and whether the known reason is Fusion calls. */
		records: Array<{ source: CopilotCliUsageSourceId; percent: number; fusionGap: boolean }>;
	};

export function relateCopilotCliUsageRecords(s: CopilotCliUsageComparisonSession): CopilotCliUsageRelation {
	const sources = availableSources(s);
	if (sources.length < 2) { return { kind: 'only' }; }
	const reported = num(s.reportedTokens);
	const partial = sources.filter(([, tokens]) => shareOfReported(tokens, reported) < AGREEMENT_TOLERANCE);
	if (partial.length === 0) { return { kind: 'agree' }; }
	return {
		kind: 'partial',
		records: partial.map(([source, tokens]) => ({
			source,
			percent: Math.floor(shareOfReported(tokens, reported) * 100),
			fusionGap: source === 'otel' && s.otelHasFusionCalls === true,
		})),
	};
}

/**
 * One short English line on how a session's records relate: that they agree, or which ones hold
 * only part of the session and (where it is known) why. The webview localizes the same relation.
 */
export function describeCopilotCliUsageSession(s: CopilotCliUsageComparisonSession): string {
	const relation = relateCopilotCliUsageRecords(s);
	if (relation.kind === 'only') { return 'Only record of this session'; }
	if (relation.kind === 'agree') { return 'Records agree'; }
	return relation.records.map(({ source, percent, fusionGap }) =>
		`${COPILOT_CLI_USAGE_SOURCE_LABELS[source]} holds ${percent}% of this session${fusionGap ? ' (Fusion calls carry no token counts there)' : ''}`,
	).join('; ');
}
