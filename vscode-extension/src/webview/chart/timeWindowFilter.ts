import type { ChartDataset, ChartPeriodData, ChartTimeWindow } from '../../../../src/types';
import { getTimeWindowStartDate, getTimeWindowStartDayKey, getTimeWindowStartMonthKey } from '../../../../src/timeWindows';
import type { ChartPeriod } from './projectionUtils';

/**
 * Slice a per-bar numeric series, reading gaps as zero. The legacy payload path sends
 * `costData: []`, and an `undefined` entry would turn every total built from it into NaN.
 */
function sliceNumbersByIndices(arr: number[] | undefined, indices: number[]): number[] | undefined {
	if (!arr) { return undefined; }
	return indices.map(i => arr[i] ?? 0);
}

/** Slices a nullable series, keeping "not measured" gaps as null instead of reading them as zero. */
function sliceNullableByIndices(arr: (number | null)[] | undefined, indices: number[]): (number | null)[] | undefined {
	if (!arr) { return undefined; }
	return indices.map(i => arr[i] ?? null);
}

function sliceDatasetsByIndices(datasets: ChartDataset[], indices: number[]): ChartDataset[];
function sliceDatasetsByIndices(datasets: ChartDataset[] | undefined, indices: number[]): ChartDataset[] | undefined;
function sliceDatasetsByIndices(datasets: ChartDataset[] | undefined, indices: number[]): ChartDataset[] | undefined {
	if (!datasets) { return undefined; }
	return datasets.map(ds => ({ ...ds, data: indices.map(i => ds.data[i]) }));
}

/**
 * Week bars are keyed by their Monday, so compare against the Monday of the week that
 * contains the window start. Comparing against the start date itself drops the week the
 * window starts in, and for `today` (any day but Monday) matches no bar at all.
 */
function getWeekStartKey(timeWindow: ChartTimeWindow, now: Date): string {
	const start = getTimeWindowStartDate(timeWindow, now);
	if (!start) { return getTimeWindowStartDayKey(timeWindow, now); }
	const day = start.getDay();
	const monday = new Date(start.getFullYear(), start.getMonth(), start.getDate() - (day === 0 ? 6 : day - 1));
	return [
		monday.getFullYear(),
		String(monday.getMonth() + 1).padStart(2, '0'),
		String(monday.getDate()).padStart(2, '0'),
	].join('-');
}

function getFilterStartKey(timeWindow: ChartTimeWindow, periodType: ChartPeriod, now: Date): string {
	if (periodType === 'month') { return getTimeWindowStartMonthKey(timeWindow, now); }
	if (periodType === 'week') { return getWeekStartKey(timeWindow, now); }
	return getTimeWindowStartDayKey(timeWindow, now);
}

function buildCoreFilteredPeriod(period: ChartPeriodData, indices: number[]): ChartPeriodData {
	const totalTokens = indices.reduce((sum, i) => sum + period.tokensData[i], 0);
	// Distinct sessions across the kept bars when the host sent their ids, else the bar sum.
	const totalSessions = period.sessionIdsData
		? new Set(indices.flatMap(i => period.sessionIdsData![i] ?? [])).size
		: indices.reduce((sum, i) => sum + period.sessionsData[i], 0);
	const costData = sliceNumbersByIndices(period.costData, indices) ?? [];
	const totalCost = costData.reduce((a, b) => a + b, 0);
	return {
		labels: indices.map(i => period.labels[i]),
		periodKeys: indices.map(i => period.periodKeys[i]),
		tokensData: indices.map(i => period.tokensData[i]),
		sessionsData: indices.map(i => period.sessionsData[i]),
		...(period.sessionIdsData ? { sessionIdsData: indices.map(i => period.sessionIdsData![i] ?? []) } : {}),
		modelDatasets: sliceDatasetsByIndices(period.modelDatasets, indices),
		editorDatasets: sliceDatasetsByIndices(period.editorDatasets, indices),
		repositoryDatasets: sliceDatasetsByIndices(period.repositoryDatasets, indices),
		periodCount: indices.length,
		totalTokens,
		totalSessions,
		avgPerPeriod: indices.length > 0 ? Math.round(totalTokens / indices.length) : 0,
		costData,
		totalCost,
		avgCostPerPeriod: indices.length > 0 ? totalCost / indices.length : 0,
	};
}

function copyFilteredLocFields(source: ChartPeriodData, target: ChartPeriodData, indices: number[]): void {
	const locData = sliceNullableByIndices(source.locData, indices);
	const linesAddedData = sliceNullableByIndices(source.linesAddedData, indices);
	const linesRemovedData = sliceNullableByIndices(source.linesRemovedData, indices);

	if (locData) { target.locData = locData; }
	if (linesAddedData) { target.linesAddedData = linesAddedData; }
	if (linesRemovedData) { target.linesRemovedData = linesRemovedData; }
	if (source.totalLinesAdded !== undefined) { target.totalLinesAdded = (linesAddedData ?? []).reduce<number>((a, b) => a + (b ?? 0), 0); }
	if (source.totalLinesRemoved !== undefined) { target.totalLinesRemoved = (linesRemovedData ?? []).reduce<number>((a, b) => a + (b ?? 0), 0); }
	if (source.avgLocPerPeriod !== undefined) {
		const measured = (locData ?? []).filter((v): v is number => v !== null);
		target.avgLocPerPeriod = measured.length > 0 ? measured.reduce((a, b) => a + b, 0) / measured.length : 0;
	}
}

/**
 * Every optional per-bar dataset array on a period. Each one is index-aligned with
 * `labels`, so any field missing here keeps its full-history length after filtering and
 * plots against the wrong dates.
 */
const OPTIONAL_DATASET_FIELDS = [
	'languageDatasets',
	'locEditorDatasets',
	'locRepositoryDatasets',
	'editorCostDatasets',
	'billingGroupCostDatasets',
	'modelCostDatasets',
	'modelSessionsDatasets',
	'modelFamilyDatasets',
	'modelFamilyCostDatasets',
	'modelFamilySessionsDatasets',
	'editorSessionsDatasets',
	'providerSessionsDatasets',
	'providerTokensDatasets',
	'taskCategoryDatasets',
	'taskCategoryTokenDatasets',
	'taskCategorySessionDatasets',
	'taskCategoryCostDatasets',
] as const satisfies ReadonlyArray<keyof ChartPeriodData>;

function copyFilteredDatasetFields(source: ChartPeriodData, target: ChartPeriodData, indices: number[]): void {
	for (const key of OPTIONAL_DATASET_FIELDS) {
		const ds = source[key];
		if (ds) { target[key] = sliceDatasetsByIndices(ds, indices); }
	}
}

/**
 * Restrict a chart period to the bars that fall inside the selected time window.
 *
 * The host sends every period (including `day`) back to the earliest recorded session so
 * "All time" can show the full history, so every window — including the default
 * "Last 30 days" — has to be filtered here rather than assumed to match the payload.
 */
export function filterPeriodByTimeWindow(period: ChartPeriodData, timeWindow: ChartTimeWindow, periodType: ChartPeriod, now: Date = new Date()): ChartPeriodData {
	const startKey = getFilterStartKey(timeWindow, periodType, now);
	const indices: number[] = [];
	for (let i = 0; i < period.periodKeys.length; i++) {
		if (period.periodKeys[i] >= startKey) { indices.push(i); }
	}
	// A host payload always ends in the current day/week/month bucket, so every window
	// matches at least one bar. Only the legacy payload (no `periods`) or a stale fixture
	// can match none; showing it unfiltered beats rendering an empty chart there.
	if (indices.length === 0) { return period; }

	const filtered = buildCoreFilteredPeriod(period, indices);
	copyFilteredLocFields(period, filtered, indices);
	copyFilteredDatasetFields(period, filtered, indices);
	return filtered;
}
