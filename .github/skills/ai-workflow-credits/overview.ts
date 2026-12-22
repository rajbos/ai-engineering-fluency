/**
 * The per-day and per-week overview of the AI Credit report: how many runs, what they cost and how
 * many pull requests they ran for, per source (Copilot code review and each own workflow).
 */

/** One code review session or one workflow run. */
export interface Activity {
	source: string;
	/** UTC day, `YYYY-MM-DD`. */
	day: string;
	pullRequest: number | null;
	/** Null when GitHub reports no cost for it. */
	credits: number | null;
}

export interface OverviewRow {
	period: string;
	source: string;
	runs: number;
	/** Runs that reported a cost; `credits` covers only these. */
	priced: number;
	credits: number;
	/** Distinct pull requests over all runs, priced or not. */
	pullRequests: number;
}

export interface Overview { days: OverviewRow[]; weeks: OverviewRow[]; total: OverviewRow[] }

/** The source name of the rows that add up every source. */
export const ALL_SOURCES = 'all';

/** The Monday of a UTC day's week, as `YYYY-MM-DD`. */
export function weekStart(day: string): string {
	const date = new Date(`${day}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
	return date.toISOString().slice(0, 10);
}

function row(period: string, source: string, items: readonly Activity[]): OverviewRow {
	const priced = items.filter(i => i.credits !== null);
	return {
		period,
		source,
		runs: items.length,
		priced: priced.length,
		credits: Math.round(priced.reduce((sum, i) => sum + (i.credits ?? 0), 0) * 1e6) / 1e6,
		pullRequests: new Set(items.flatMap(i => (i.pullRequest === null ? [] : [i.pullRequest]))).size,
	};
}

/** Per period, a row for each source that ran in it, and one for all of them when more than one did. */
function rows(items: readonly Activity[], periodOf: (day: string) => string): OverviewRow[] {
	const periods = new Map<string, Activity[]>();
	for (const item of items) {
		const period = periodOf(item.day);
		periods.set(period, [...(periods.get(period) ?? []), item]);
	}
	return [...periods.keys()].sort().flatMap((period) => {
		const inPeriod = periods.get(period) ?? [];
		const sources = [...new Set(inPeriod.map(i => i.source))].sort();
		const perSource = sources.map(source => row(period, source, inPeriod.filter(i => i.source === source)));
		return sources.length > 1 ? [...perSource, row(period, ALL_SOURCES, inPeriod)] : perSource;
	});
}

export function buildOverview(items: readonly Activity[], month: string): Overview {
	return { days: rows(items, day => day), weeks: rows(items, weekStart), total: rows(items, () => month) };
}

function table(heading: string, periodName: string, overviewRows: readonly OverviewRow[]): string[] {
	return [
		`## ${heading}`,
		'',
		`| ${periodName} | Source | Runs | With cost | AI Credits | PRs |`,
		'|---|---|--:|--:|--:|--:|',
		...overviewRows.map(r => `| ${r.period} | ${r.source} | ${r.runs} | ${r.priced} | ${r.priced > 0 ? r.credits.toFixed(2) : 'unknown'} | ${r.pullRequests} |`),
		'',
	];
}

export function formatOverview(overview: Overview): string[] {
	if (overview.total.length === 0) { return []; }
	return [
		...table('Per day (UTC)', 'Day', overview.days),
		...table('Per week (starting Monday; only days in this month)', 'Week', overview.weeks),
		...table('Month', 'Month', overview.total),
		'A pull request counts once in each period it had a run in, so the PR column does not add up across periods or sources.',
		'',
	];
}
