/**
 * Burn-rate anomaly detection (issue #2804).
 *
 * Pure functions over plain number samples — no I/O, no vscode, no network. Hosts feed
 * their own history (the user's own past sessions / days) and decide how to surface a
 * hit; anomalies are never uploaded anywhere by default.
 *
 * Two detectors:
 * - detectSessionAnomaly: one session vs the user's own median — either its burn rate
 *   (tokens/minute, needs durations) or its total tokens, at >= the configured multiple
 *   of the median (default 5x, matching the issue's "runaway session at 5x median rate").
 * - detectDayAnomaly: one day's total vs the average of the trailing window (default
 *   30 days), at >= the configured multiple (default 3x, matching "a day at 3x the
 *   30-day average").
 *
 * Both refuse to fire on too little history (defaults: 5 sessions, 7 days) so a young
 * account doesn't flag everything.
 */

export const DEFAULT_SESSION_MIN_SAMPLES = 5;
export const DEFAULT_SESSION_RATE_THRESHOLD = 5;
export const DEFAULT_SESSION_TOTAL_THRESHOLD = 5;
export const DEFAULT_DAY_WINDOW_DAYS = 30;
export const DEFAULT_DAY_MIN_DAYS = 7;
export const DEFAULT_DAY_THRESHOLD = 3;

/** Median of the values; 0 for an empty list. Even count averages the two middle values. */
export function median(values: number[]): number {
	if (values.length === 0) { return 0; }
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * p-th percentile with linear interpolation between closest ranks (the "inclusive"
 * method). `p` is in [0, 1]; p=0.5 equals the median. 0 for an empty list.
 */
export function percentile(values: number[], p: number): number {
	if (values.length === 0) { return 0; }
	const clamped = Math.min(1, Math.max(0, p));
	const sorted = [...values].sort((a, b) => a - b);
	const rank = clamped * (sorted.length - 1);
	const lower = Math.floor(rank);
	const upper = Math.ceil(rank);
	if (lower === upper) { return sorted[lower]; }
	const frac = rank - lower;
	return sorted[lower] * (1 - frac) + sorted[upper] * frac;
}

/** One session's measurable footprint. `durationMs` enables the burn-rate detector. */
export interface SessionSample {
	tokens: number;
	/** Active/wall-clock session duration in ms; absent when the source cannot time sessions. */
	durationMs?: number;
}

export interface SessionAnomalyOptions {
	/** Minimum history samples required before any anomaly can fire (default 5). */
	minSamples?: number;
	/** Burn-rate multiple of the median tokens/min that counts as an anomaly (default 5). */
	rateThreshold?: number;
	/** Total-tokens multiple of the median session total that counts as an anomaly (default 5). */
	totalThreshold?: number;
}

export type SessionAnomalyKind = 'burn-rate' | 'total';

export interface SessionAnomaly {
	kind: SessionAnomalyKind;
	/** value / baseline — how many times the baseline the session burned at. */
	ratio: number;
	/** The compared-against value: median tokens/min (burn-rate) or median tokens (total). */
	baseline: number;
	/** The session's own value in the same unit as the baseline. */
	value: number;
	threshold: number;
	/** History samples behind the baseline. */
	samples: number;
}

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

function tokensPerMinute(tokens: number, durationMs: number): number {
	return durationMs > 0 ? (tokens / durationMs) * 60_000 : 0;
}

/**
 * Detects whether `session` is anomalous vs the user's own session history.
 * Returns the stronger of the two signals (higher ratio), or null when there is not
 * enough history, the baseline is zero, or neither signal reaches its threshold.
 */
export function detectSessionAnomaly(
	session: SessionSample,
	history: SessionSample[],
	options: SessionAnomalyOptions = {}
): SessionAnomaly | null {
	const minSamples = options.minSamples ?? DEFAULT_SESSION_MIN_SAMPLES;
	if (history.length < minSamples) { return null; }

	const rateThreshold = options.rateThreshold ?? DEFAULT_SESSION_RATE_THRESHOLD;
	const totalThreshold = options.totalThreshold ?? DEFAULT_SESSION_TOTAL_THRESHOLD;

	const candidates: SessionAnomaly[] = [];

	// Burn rate: needs durations on both sides.
	if (session.durationMs !== undefined && session.durationMs > 0) {
		const historyRates = history
			.filter(h => h.durationMs !== undefined && h.durationMs > 0)
			.map(h => tokensPerMinute(h.tokens, h.durationMs!));
		if (historyRates.length >= minSamples) {
			const baseline = median(historyRates);
			const value = tokensPerMinute(session.tokens, session.durationMs);
			if (baseline > 0 && value / baseline >= rateThreshold) {
				candidates.push({
					kind: 'burn-rate', ratio: round3(value / baseline), baseline, value,
					threshold: rateThreshold, samples: historyRates.length,
				});
			}
		}
	}

	// Total: always available.
	const baselineTotal = median(history.map(h => h.tokens));
	if (baselineTotal > 0 && session.tokens / baselineTotal >= totalThreshold) {
		candidates.push({
			kind: 'total', ratio: round3(session.tokens / baselineTotal), baseline: baselineTotal,
			value: session.tokens, threshold: totalThreshold, samples: history.length,
		});
	}

	if (candidates.length === 0) { return null; }
	candidates.sort((a, b) => b.ratio - a.ratio);
	return candidates[0];
}

export interface DayAnomalyOptions {
	/** Trailing window length in days used for the baseline average (default 30). */
	windowDays?: number;
	/** Minimum number of baseline days required (default 7). */
	minDays?: number;
	/** Multiple of the window average that counts as an anomaly (default 3). */
	threshold?: number;
}

export interface DayAnomaly {
	kind: 'day-total';
	/** dayTokens / baseline. */
	ratio: number;
	/** Mean tokens/day over the baseline window. */
	baseline: number;
	/** The day's total tokens. */
	value: number;
	threshold: number;
	windowDays: number;
	/** Baseline days actually used. */
	daysUsed: number;
}

/**
 * Detects whether a day's token total is anomalous vs the user's own trailing daily
 * average. `previousDailyTotals` holds the daily totals of the days *before* the day
 * being judged, oldest first; only the last `windowDays` entries are used. Returns null
 * when there are fewer than `minDays` baseline days, the baseline is zero, or the day
 * is under the threshold.
 */
export function detectDayAnomaly(
	dayTokens: number,
	previousDailyTotals: number[],
	options: DayAnomalyOptions = {}
): DayAnomaly | null {
	const windowDays = options.windowDays ?? DEFAULT_DAY_WINDOW_DAYS;
	const minDays = options.minDays ?? DEFAULT_DAY_MIN_DAYS;
	const threshold = options.threshold ?? DEFAULT_DAY_THRESHOLD;

	const window = previousDailyTotals.slice(-windowDays);
	if (window.length < minDays) { return null; }
	const baseline = window.reduce((sum, v) => sum + v, 0) / window.length;
	if (baseline <= 0) { return null; }
	const ratio = dayTokens / baseline;
	if (ratio < threshold) { return null; }
	return {
		kind: 'day-total',
		ratio: round3(ratio),
		baseline,
		value: dayTokens,
		threshold,
		windowDays,
		daysUsed: window.length,
	};
}
