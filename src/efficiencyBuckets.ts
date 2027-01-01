/**
 * Time ranges, bucket widths and day-key helpers behind the Efficiency view's series.
 *
 * A leaf module: efficiencyAnalysis.ts, modelComparison.ts and ttftAnalysis.ts build on it, so it must
 * not import from any of them.
 */

/** Trailing weeks the weekly trends cover by default. */
export const DEFAULT_TREND_WEEKS = 12;

export function fmtKey(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getMondayOfWeek(d: Date): Date {
	const copy = new Date(d);
	copy.setHours(0, 0, 0, 0);
	const day = copy.getDay();
	copy.setDate(copy.getDate() - (day === 0 ? 6 : day - 1));
	return copy;
}

export function fmtWeekLabel(monday: Date): string {
	const sunday = new Date(monday);
	sunday.setDate(monday.getDate() + 6);
	if (monday.getMonth() === sunday.getMonth()) {
		return `${monday.toLocaleDateString('en-US', { month: 'short' })} ${monday.getDate()}–${sunday.getDate()}`;
	}
	return `${monday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}–${sunday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

// ---------------------------------------------------------------------------
// Semantic zoom: time ranges, resolutions and buckets
// ---------------------------------------------------------------------------

/** Selectable time presets for the Efficiency charts. */
export type EfficiencyRangeId = 'last30d' | 'last12w' | 'last6m' | 'last1y';

/** Concrete bucket widths a series can be aggregated at. */
export type EfficiencyBucketResolution = 'daily' | 'weekly' | 'monthly';

/** Resolution as selected in the UI; `auto` derives the width from the range span. */
export type EfficiencyResolution = 'auto' | EfficiencyBucketResolution;

/** An inclusive day-key range, either a preset or a drill-down selection. */
export interface EfficiencyRange {
	/** The preset this came from, or `custom` after a drill-down. */
	id: EfficiencyRangeId | 'custom';
	/** Human label, e.g. "Last 12 weeks" or "Jun 2 – Jun 8". */
	label: string;
	/** Inclusive first day, YYYY-MM-DD. */
	startKey: string;
	/** Inclusive last day, YYYY-MM-DD. */
	endKey: string;
}

export const EFFICIENCY_RANGE_OPTIONS: { id: EfficiencyRangeId; label: string }[] = [
	{ id: 'last30d', label: '30 days' },
	{ id: 'last12w', label: '12 weeks' },
	{ id: 'last6m', label: '6 months' },
	{ id: 'last1y', label: '1 year' },
];

/** The preset the view opens on — the window the weekly trends have always used. */
export const DEFAULT_EFFICIENCY_RANGE_ID: EfficiencyRangeId = 'last12w';

/** Longest range the payload carries daily aggregates for. */
export const EFFICIENCY_MAX_RANGE_DAYS = 365;

export function parseDayKey(key: string): Date {
	return new Date(`${key}T00:00:00`);
}

export function startOfDay(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function firstOfMonth(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), 1);
}

/** Inclusive day count spanned by a range (a single day spans 1). */
export function efficiencyRangeSpanDays(range: EfficiencyRange): number {
	const start = parseDayKey(range.startKey).getTime();
	const end = parseDayKey(range.endKey).getTime();
	if (Number.isNaN(start) || Number.isNaN(end) || end < start) { return 0; }
	return Math.round((end - start) / 86_400_000) + 1;
}

/**
 * Resolves a preset into concrete inclusive day bounds relative to `now`.
 *
 * Preset starts are snapped to the natural bucket boundary they will be read
 * at — Monday for the 12-week window, the first of the month for the 6-month
 * and 1-year windows — so every bucket except the current one is whole. The
 * current (partial) period is deliberately retained.
 */
export function resolveEfficiencyRange(id: EfficiencyRangeId, now: Date): EfficiencyRange {
	const end = startOfDay(now);
	const build = (label: string, start: Date): EfficiencyRange =>
		({ id, label, startKey: fmtKey(start), endKey: fmtKey(end) });
	switch (id) {
		case 'last30d': {
			const start = new Date(end);
			start.setDate(end.getDate() - 29);
			return build('Last 30 days', start);
		}
		case 'last12w': {
			const start = getMondayOfWeek(end);
			start.setDate(start.getDate() - (DEFAULT_TREND_WEEKS - 1) * 7);
			return build('Last 12 weeks', start);
		}
		case 'last6m':
			return build('Last 6 months', new Date(end.getFullYear(), end.getMonth() - 5, 1));
		case 'last1y':
			return build('Last 12 months', new Date(end.getFullYear(), end.getMonth() - 11, 1));
	}
}

/**
 * The day key `now` falls on — the last day every preset range reaches.
 *
 * A range whose `endKey` is below this one ends in the past, so none of its
 * buckets is still filling up.
 */
export function efficiencyTodayKey(now: Date): string {
	return fmtKey(startOfDay(now));
}

/**
 * Inclusive day span as prose: `Jul 15, 2026`, `Jul 1–15, 2026`,
 * `Jun 29 – Jul 5, 2026`, `Dec 29, 2025 – Jan 4, 2026`.
 */
function fmtSpanLabel(start: Date, end: Date): string {
	const startYear = start.getFullYear();
	const endYear = end.getFullYear();
	if (fmtKey(start) === fmtKey(end)) { return `${fmtDayLabel(start)}, ${endYear}`; }
	if (startYear !== endYear) { return `${fmtDayLabel(start)}, ${startYear} – ${fmtDayLabel(end)}, ${endYear}`; }
	if (start.getMonth() === end.getMonth()) {
		return `${start.toLocaleDateString('en-US', { month: 'short' })} ${start.getDate()}–${end.getDate()}, ${endYear}`;
	}
	return `${fmtDayLabel(start)} – ${fmtDayLabel(end)}, ${endYear}`;
}

/**
 * A drill-down range: the days contained in one weekly or monthly bucket.
 *
 * The label is built from the bucket's own bounds rather than reused from it.
 * A bucket's display label names the period it belongs to (`Jul 2026`,
 * `Jul 13–19`), which is not the same thing as the days it actually holds: the
 * trailing bucket of any range is clipped to today, so drilling into the
 * current month showed a chip reading `Jul 2026` over a chart of Jul 1 to Jul
 * 15 — and the range chip is the one place the exact span is disclosed.
 */
export function drillRangeForBucket(bucket: EfficiencyBucket): EfficiencyRange {
	return {
		id: 'custom',
		label: fmtSpanLabel(parseDayKey(bucket.startKey), parseDayKey(bucket.endKey)),
		startKey: bucket.startKey,
		endKey: bucket.endKey,
	};
}

/**
 * Resolutions that make sense for a range. Daily is withheld beyond four months
 * (hundreds of noisy points), weekly below a week, monthly below two months —
 * each would present a resolution the data cannot honestly carry.
 */
export function availableResolutions(range: EfficiencyRange): EfficiencyBucketResolution[] {
	const days = efficiencyRangeSpanDays(range);
	const out: EfficiencyBucketResolution[] = [];
	if (days <= 120) { out.push('daily'); }
	if (days >= 7) { out.push('weekly'); }
	if (days >= 60) { out.push('monthly'); }
	return out.length > 0 ? out : ['daily'];
}

/** Turns the UI's resolution choice into a concrete bucket width. */
export function resolveBucketResolution(resolution: EfficiencyResolution, range: EfficiencyRange): EfficiencyBucketResolution {
	if (resolution !== 'auto' && availableResolutions(range).includes(resolution)) { return resolution; }
	const days = efficiencyRangeSpanDays(range);
	if (days <= 31) { return 'daily'; }
	if (days <= 200) { return 'weekly'; }
	return 'monthly';
}

/** One bucket of the x-axis: its key, label and the inclusive days it covers. */
export interface EfficiencyBucket {
	/** First day of the bucket, YYYY-MM-DD — also the point's `bucketKey`. */
	key: string;
	label: string;
	startKey: string;
	endKey: string;
	resolution: EfficiencyBucketResolution;
}

function fmtDayLabel(d: Date): string {
	return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function fmtMonthLabel(d: Date): string {
	return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

/**
 * Lays out the buckets covering `range` at `resolution`.
 *
 * Weekly and monthly buckets snap *outward* to their natural boundary, so a
 * bucket is never a silent fragment of a week or month; the trailing bucket is
 * clipped to the range end, which is how the current (partial) period survives.
 */
export function buildEfficiencyBuckets(range: EfficiencyRange, resolution: EfficiencyBucketResolution): EfficiencyBucket[] {
	const rangeStart = parseDayKey(range.startKey);
	const rangeEnd = parseDayKey(range.endKey);
	if (Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime()) || rangeEnd < rangeStart) { return []; }
	const buckets: EfficiencyBucket[] = [];
	const step = (d: Date): Date => {
		const next = new Date(d);
		if (resolution === 'daily') { next.setDate(d.getDate() + 1); }
		else if (resolution === 'weekly') { next.setDate(d.getDate() + 7); }
		else { next.setMonth(d.getMonth() + 1, 1); }
		return next;
	};
	let cursor = resolution === 'weekly' ? getMondayOfWeek(rangeStart)
		: resolution === 'monthly' ? firstOfMonth(rangeStart)
			: startOfDay(rangeStart);
	// A year of daily buckets is 365 iterations; the guard is against a malformed range.
	while (cursor <= rangeEnd && buckets.length <= EFFICIENCY_MAX_RANGE_DAYS + 1) {
		const next = step(cursor);
		const naturalEnd = new Date(next);
		naturalEnd.setDate(next.getDate() - 1);
		const end = naturalEnd > rangeEnd ? rangeEnd : naturalEnd;
		buckets.push({
			key: fmtKey(cursor),
			label: resolution === 'daily' ? fmtDayLabel(cursor) : resolution === 'weekly' ? fmtWeekLabel(cursor) : fmtMonthLabel(cursor),
			startKey: fmtKey(cursor),
			endKey: fmtKey(end),
			resolution,
		});
		cursor = next;
	}
	return buckets;
}

/**
 * Indexes buckets by day key so a day lands in its bucket in one lookup.
 * Buckets never overlap, so the mapping is unambiguous.
 */
export function indexBucketsByDay(buckets: EfficiencyBucket[]): Map<string, number> {
	const index = new Map<string, number>();
	buckets.forEach((bucket, i) => {
		const cursor = parseDayKey(bucket.startKey);
		const end = parseDayKey(bucket.endKey);
		while (cursor <= end) {
			index.set(fmtKey(cursor), i);
			cursor.setDate(cursor.getDate() + 1);
		}
	});
	return index;
}
