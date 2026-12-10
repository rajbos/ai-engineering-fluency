/**
 * The fluency score per quarter, for the Wrapped "fluency over time" slide.
 *
 * The Fluency Score is calibrated for a 30-day window, so a quarter is not scored over its 90
 * days (count thresholds would be three times easier to reach). Instead each quarter gets the
 * score as it stood at its end: the same scoring ({@link calculateMaturityScores}) over the 30
 * days up to the quarter's last day, or up to today for the quarter still running.
 *
 * Two things differ from the live Fluency Score view, for every quarter alike so the quarters
 * stay comparable: the repository customization scan and the Copilot plan's MCP flag describe
 * today, not the past, so neither is used; only what the session logs recorded counts.
 *
 * Editor-neutral: no `vscode` import.
 */
import type { SessionFileCache, UsageAnalysisStats } from './types';
import { calculateMaturityScores } from './maturityScoring';
import { preferActualTokens } from './statsHelpers';
import { sessionContributesToTotals, sessionCountsAsSession } from './sessionCounting';
import { createEmptyUsageAnalysisPeriod, mergeUsageAnalysis } from './usageAnalysisMerge';
import { addDaysUtc, toLocalDayKey } from './utils/dayKeys';
import { dailyFractionsOf, wrappedPeriodWindows, type WrappedSessionInput } from './wrappedBuilder';
import { WRAPPED_FLUENCY_CATEGORIES, type WrappedData, type WrappedFluency, type WrappedFluencyQuarter } from './wrappedData';

/** Days the Fluency Score looks back over. */
const SCORE_WINDOW_DAYS = 30;
/** A quarter with fewer analysed sessions in its window is not scored: too little to call a stage. */
export const FLUENCY_MIN_SESSIONS = 5;
/** Category names as `calculateMaturityScores` reports them, in {@link WRAPPED_FLUENCY_CATEGORIES} order. */
const SCORED_CATEGORY_NAMES = ['Prompt Engineering', 'Context Engineering', 'Agentic', 'Tool Usage', 'Customization', 'Workflow Integration'];

interface DatedSession {
	lastDay: string;
	editor: string;
	session: SessionFileCache;
	countsAsSession: boolean;
}

/** Sessions that carry a usage analysis, with the day they were last active. */
function datedSessions(inputs: readonly WrappedSessionInput[]): DatedSession[] {
	const dated: DatedSession[] = [];
	for (const input of inputs) {
		const { session } = input;
		if (!session.usageAnalysis) { continue; }
		const countable = { tokens: preferActualTokens(session.actualTokens, session.tokens), interactions: session.interactions, file: input.sessionFile };
		if (!sessionContributesToTotals(countable)) { continue; }
		const lastDay = Object.keys(dailyFractionsOf(input)).sort().at(-1);
		if (lastDay) { dated.push({ lastDay, editor: input.editor, session, countsAsSession: sessionCountsAsSession(countable) }); }
	}
	return dated;
}

/** Last day of each quarter of `year` that has started by `endDay`, cut off at `endDay`. */
export function quarterEndDays(year: number, endDay: string): Array<{ quarter: number; endDay: string }> {
	const ends: Array<{ quarter: number; endDay: string }> = [];
	for (let quarter = 1; quarter <= 4; quarter++) {
		const firstMonth = (quarter - 1) * 3 + 1;
		const startDay = `${year}-${String(firstMonth).padStart(2, '0')}-01`;
		if (startDay > endDay) { break; }
		// Day 0 of the month after the quarter is the quarter's last day.
		const lastDay = new Date(Date.UTC(year, firstMonth + 2, 0)).toISOString().slice(0, 10);
		ends.push({ quarter, endDay: lastDay < endDay ? lastDay : endDay });
	}
	return ends;
}

async function scoreQuarter(quarter: number, endDay: string, sessions: readonly DatedSession[]): Promise<WrappedFluencyQuarter | null> {
	const startDay = addDaysUtc(endDay, -(SCORE_WINDOW_DAYS - 1));
	const inWindow = sessions.filter(session => session.lastDay >= startDay && session.lastDay <= endDay);
	const period = createEmptyUsageAnalysisPeriod();
	for (const { session, editor, countsAsSession } of inWindow) {
		period.sessions += Number(countsAsSession);
		mergeUsageAnalysis(period, session.usageAnalysis!, editor);
		if (session.taskCategory === 'Delegation') { period.delegationSessions = (period.delegationSessions ?? 0) + 1; }
	}
	if (period.sessions < FLUENCY_MIN_SESSIONS) { return null; }
	const stats = { last30Days: period, lastUpdated: new Date(`${endDay}T00:00:00.000Z`) } as UsageAnalysisStats;
	const score = await calculateMaturityScores(undefined, async () => stats);
	const stages = SCORED_CATEGORY_NAMES.map(name => score.categories.find(category => category.category === name)?.stage ?? 1);
	return { quarter, endDay, sessions: period.sessions, overall: score.overallStage, stages };
}

/** The category with the largest stage gain from the first to the latest quarter; the earliest category wins a tie. */
function biggestGrowth(quarters: readonly WrappedFluencyQuarter[]): WrappedFluency['growth'] {
	if (quarters.length < 2) { return null; }
	const first = quarters[0].stages;
	const last = quarters[quarters.length - 1].stages;
	let best = -1;
	for (let index = 0; index < WRAPPED_FLUENCY_CATEGORIES.length; index++) {
		const gain = last[index] - first[index];
		if (gain > 0 && (best < 0 || gain > last[best] - first[best])) { best = index; }
	}
	return best < 0 ? null : { category: WRAPPED_FLUENCY_CATEGORIES[best], from: first[best], to: last[best] };
}

/** The year's fluency timeline, or undefined when no quarter has enough analysed sessions. */
export async function buildWrappedFluency(inputs: readonly WrappedSessionInput[], now: Date): Promise<WrappedFluency | undefined> {
	const yearWindow = wrappedPeriodWindows(now).find(window => window.id === 'year');
	if (!yearWindow?.year) { return undefined; }
	const sessions = datedSessions(inputs);
	const lastScorableDay = yearWindow.endDay < toLocalDayKey(now) ? yearWindow.endDay : toLocalDayKey(now);
	const quarters: WrappedFluencyQuarter[] = [];
	for (const { quarter, endDay } of quarterEndDays(yearWindow.year, lastScorableDay)) {
		const scored = await scoreQuarter(quarter, endDay, sessions);
		if (scored) { quarters.push(scored); }
	}
	return quarters.length > 0 ? { quarters, growth: biggestGrowth(quarters) } : undefined;
}

/** Adds the fluency timeline to the `year` period of a Wrapped payload. */
export async function addWrappedFluency(data: WrappedData, inputs: readonly WrappedSessionInput[], now: Date): Promise<WrappedData> {
	const fluency = await buildWrappedFluency(inputs, now);
	if (fluency) { data.periods.year.fluency = fluency; }
	return data;
}
