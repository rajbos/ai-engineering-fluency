import { getTeamPracticeRows, type TeamPracticeRow, type UploadPractice } from './db.js';
import { PRACTICE_SKILL_CANDIDATE_ID_LENGTH } from './config.js';
import { computeTeamPracticeInsightsFromRows, type PracticeTrendPoint } from './teamPracticeInsights.js';

/**
 * Period-over-period deltas for the team practice signals (issue #3046): each signal's
 * selected-period total next to the total of the N UTC dates immediately before it, for the
 * team aggregate and the viewer's own numbers only — never a per-peer delta (see
 * sharing-server/AGENTS.md). Totals reuse the practice-insights dedup, so a period's
 * numbers match the trend series and tables on the same page.
 */

/** One practice signal in the selected period and the preceding window of the same length. */
export interface PracticeDeltaSignal {
	team: number;
	previousTeam: number;
	/** 100 × (team − previousTeam) / previousTeam; `null` when the previous window was zero. */
	teamChangePercent: number | null;
	own: number;
	previousOwn: number;
	/** 100 × (own − previousOwn) / previousOwn; `null` when the previous window was zero. */
	ownChangePercent: number | null;
}

export interface TeamPracticeDeltas {
	/** First and last UTC date of the comparison window: the N dates before the selected period. */
	previousStartDay: string;
	previousEndDay: string;
	correctionMoments: PracticeDeltaSignal;
	skillCalls: PracticeDeltaSignal;
	skillCandidateSessions: PracticeDeltaSignal;
	mcpCalls: PracticeDeltaSignal;
}

type SignalKey = Exclude<keyof TeamPracticeDeltas, 'previousStartDay' | 'previousEndDay'>;
type PeriodTotals = Record<SignalKey, { team: number; own: number }>;

const SKILL_CANDIDATE_ID_PATTERN = new RegExp(`^[0-9a-f]{${PRACTICE_SKILL_CANDIDATE_ID_LENGTH}}$`);

function addDays(day: string, offset: number): string {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() + offset);
	return date.toISOString().slice(0, 10);
}

/** The `length` UTC dates immediately before `startDay`, oldest first. */
export function previousWindowDays(startDay: string, length: number): string[] {
	return Array.from({ length }, (_, index) => addDays(startDay, index - length));
}

function sumTrend(points: PracticeTrendPoint[]): { team: number; own: number } {
	return points.reduce((total, point) => ({ team: total.team + point.team, own: total.own + point.own }), { team: 0, own: 0 });
}

function parsePractice(json: string | null): UploadPractice | undefined {
	if (!json) return undefined;
	try {
		const value: unknown = JSON.parse(json);
		return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UploadPractice : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Skill-candidate sessions across all hashes (the table caps at the top N, the total does not),
 * with the same one-row-per-(user, dataset, machine, day) dedup as the skill-candidates table.
 */
function skillCandidateSessions(rows: readonly TeamPracticeRow[], viewerId: number, days: ReadonlySet<string>): { team: number; own: number } {
	const groups = new Map<string, { userId: number; practice: UploadPractice }>();
	for (const row of rows) {
		if (!days.has(row.day)) continue;
		const practice = parsePractice(row.practice_json);
		if (!practice?.skillCandidates?.length) continue;
		groups.set(`${row.user_id}\u0000${row.dataset_id}\u0000${row.machine_id}\u0000${row.day}`, { userId: row.user_id, practice });
	}
	const total = { team: 0, own: 0 };
	for (const { userId, practice } of groups.values()) {
		for (const candidate of practice.skillCandidates ?? []) {
			if (typeof candidate?.id !== 'string' || !SKILL_CANDIDATE_ID_PATTERN.test(candidate.id)) continue;
			const sessions = typeof candidate.sessions === 'number' && Number.isFinite(candidate.sessions) && candidate.sessions > 0
				? Math.floor(candidate.sessions) : 0;
			total.team += sessions;
			if (userId === viewerId) total.own += sessions;
		}
	}
	return total;
}

function periodTotals(rows: readonly TeamPracticeRow[], viewerId: number, days: readonly string[]): PeriodTotals {
	// Practice rows only: fluency scores and active users scope other sections, not these totals.
	const { trends } = computeTeamPracticeInsightsFromRows([...rows], [], viewerId, days, []);
	return {
		correctionMoments: sumTrend(trends.corrections),
		skillCalls: sumTrend(trends.skillCalls),
		skillCandidateSessions: skillCandidateSessions(rows, viewerId, new Set(days)),
		mcpCalls: sumTrend(trends.mcpCalls),
	};
}

function changePercent(current: number, previous: number): number | null {
	return previous > 0 ? (current - previous) / previous * 100 : null;
}

/**
 * Pure form: `rows` may span both windows; each window only reads rows whose day is in it.
 * `days` is the selected period and `previousDays` the comparison window, both oldest first.
 */
export function computeTeamPracticeDeltasFromRows(
	rows: readonly TeamPracticeRow[],
	viewerId: number,
	days: readonly string[],
	previousDays: readonly string[],
): TeamPracticeDeltas {
	const current = periodTotals(rows, viewerId, days);
	const previous = periodTotals(rows, viewerId, previousDays);
	const signal = (key: SignalKey): PracticeDeltaSignal => ({
		team: current[key].team,
		previousTeam: previous[key].team,
		teamChangePercent: changePercent(current[key].team, previous[key].team),
		own: current[key].own,
		previousOwn: previous[key].own,
		ownChangePercent: changePercent(current[key].own, previous[key].own),
	});
	return {
		previousStartDay: previousDays[0] ?? '',
		previousEndDay: previousDays[previousDays.length - 1] ?? '',
		correctionMoments: signal('correctionMoments'),
		skillCalls: signal('skillCalls'),
		skillCandidateSessions: signal('skillCandidateSessions'),
		mcpCalls: signal('mcpCalls'),
	};
}

/**
 * Deltas for the selected period `days` (oldest first, ending at `endDay`) as seen by
 * `viewerId`, against the same number of UTC dates immediately before it. One query covers
 * both windows; future dates are already excluded because the period ends at `endDay`.
 */
export function computeTeamPracticeDeltas(viewerId: number, endDay: string, days: readonly string[]): TeamPracticeDeltas {
	const previousDays = previousWindowDays(days[0] ?? endDay, days.length);
	const rows = getTeamPracticeRows(previousDays[0] ?? days[0] ?? endDay, endDay);
	return computeTeamPracticeDeltasFromRows(rows, viewerId, days, previousDays);
}
