/**
 * How far back the Efficiency view's TTFT tab scans for session files.
 */
/** How far back the Efficiency > TTFT tab's scan-range picker looks for session files; 'all' skips the mtime filter entirely. */
export type TtftScanRange = '14d' | '30d' | '90d' | '180d' | '365d' | 'all';

const TTFT_SCAN_RANGE_DAYS: Record<Exclude<TtftScanRange, 'all'>, number> = { '14d': 14, '30d': 30, '90d': 90, '180d': 180, '365d': 365 };

/** Resolves a scan-range picker value to a lookback window in ms, or null for 'all' (no mtime filter). */
export function ttftScanRangeToMs(range: unknown): number | null {
	if (range === 'all') { return null; }
	const key = (typeof range === 'string' && Object.prototype.hasOwnProperty.call(TTFT_SCAN_RANGE_DAYS, range)) ? (range as Exclude<TtftScanRange, 'all'>) : '14d';
	return TTFT_SCAN_RANGE_DAYS[key] * 24 * 60 * 60 * 1000;
}
