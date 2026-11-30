import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	median,
	percentile,
	detectSessionAnomaly,
	detectDayAnomaly,
	type SessionSample,
} from '../anomalyDetection';

test('median: odd count picks the middle, even count averages the middle two, empty is 0', () => {
	assert.equal(median([]), 0);
	assert.equal(median([5]), 5);
	assert.equal(median([3, 1, 2]), 2);
	assert.equal(median([4, 1, 3, 2]), 2.5);
	assert.equal(median([10, 1]), 5.5);
	// does not mutate or require sorted input
	const input = [9, 1, 5];
	assert.equal(median(input), 5);
	assert.deepEqual(input, [9, 1, 5]);
});

test('percentile: interpolation, clamping, empty', () => {
	assert.equal(percentile([], 0.5), 0);
	const values = [10, 20, 30, 40]; // p50 -> 25, p0 -> 10, p1 -> 40
	assert.equal(percentile(values, 0), 10);
	assert.equal(percentile(values, 0.5), 25);
	assert.equal(percentile(values, 1), 40);
	assert.equal(percentile(values, 0.25), 17.5);
	assert.equal(percentile(values, -1), 10);   // clamped to p0
	assert.equal(percentile(values, 2), 40);    // clamped to p1
	assert.equal(percentile([7], 0.9), 7);
});

function sessions(tokens: number[], durationMs = 60_000): SessionSample[] {
	return tokens.map(t => ({ tokens: t, durationMs }));
}

test('detectSessionAnomaly: null with too little history', () => {
	const history = sessions([1000, 1000, 1000, 1000]); // 4 < default minSamples 5
	assert.equal(detectSessionAnomaly({ tokens: 100_000, durationMs: 60_000 }, history), null);
	// minSamples is configurable
	assert.ok(detectSessionAnomaly({ tokens: 100_000, durationMs: 60_000 }, history, { minSamples: 4 }));
});

test('detectSessionAnomaly: burn-rate at 5x the median rate fires', () => {
	// history: 1000 tokens in 60s each -> median rate 1000/min
	const history = sessions([1000, 1000, 1000, 1000, 1000]);
	const runaway = { tokens: 6000, durationMs: 60_000 }; // 6000/min = 6x
	const anomaly = detectSessionAnomaly(runaway, history);
	assert.ok(anomaly);
	assert.equal(anomaly.kind, 'burn-rate');
	assert.equal(anomaly.ratio, 6);
	assert.equal(anomaly.baseline, 1000);
	assert.equal(anomaly.value, 6000);
	assert.equal(anomaly.threshold, 5);
	assert.equal(anomaly.samples, 5);
});

test('detectSessionAnomaly: under the threshold returns null', () => {
	const history = sessions([1000, 1000, 1000, 1000, 1000]);
	assert.equal(detectSessionAnomaly({ tokens: 4_999, durationMs: 60_000 }, history), null);
	// exactly at threshold fires (>=)
	assert.ok(detectSessionAnomaly({ tokens: 5_000, durationMs: 60_000 }, history));
});

test('detectSessionAnomaly: total-tokens signal fires when burn rate is normal but the total is huge', () => {
	// same rate as history (1000/min) but 10x longer -> rate ratio 1, total ratio 10
	const history = sessions([1000, 1000, 1000, 1000, 1000], 60_000);
	const long = { tokens: 10_000, durationMs: 600_000 };
	const anomaly = detectSessionAnomaly(long, history);
	assert.ok(anomaly);
	assert.equal(anomaly.kind, 'total');
	assert.equal(anomaly.ratio, 10);
	assert.equal(anomaly.baseline, 1000);
});

test('detectSessionAnomaly: stronger signal wins', () => {
	const history = sessions([1000, 1000, 1000, 1000, 1000], 60_000);
	// rate 8x (8000 tokens in 60s), total 8x — burn-rate and total tie at 8; either is fine
	const anomaly = detectSessionAnomaly({ tokens: 8000, durationMs: 60_000 }, history);
	assert.ok(anomaly);
	assert.equal(anomaly.ratio, 8);
});

test('detectSessionAnomaly: sessions without durations fall back to the total signal only', () => {
	const history: SessionSample[] = [1000, 1000, 1000, 1000, 1000].map(t => ({ tokens: t }));
	assert.equal(detectSessionAnomaly({ tokens: 4000 }, history), null);
	const anomaly = detectSessionAnomaly({ tokens: 6000 }, history);
	assert.ok(anomaly);
	assert.equal(anomaly.kind, 'total');
});

test('detectSessionAnomaly: zero baseline never fires', () => {
	const history = sessions([0, 0, 0, 0, 0]);
	assert.equal(detectSessionAnomaly({ tokens: 100_000, durationMs: 1000 }, history), null);
});

test('detectSessionAnomaly: custom thresholds are honoured', () => {
	const history = sessions([1000, 1000, 1000, 1000, 1000]);
	assert.equal(detectSessionAnomaly({ tokens: 2500, durationMs: 60_000 }, history, { rateThreshold: 5 }), null);
	assert.ok(detectSessionAnomaly({ tokens: 2500, durationMs: 60_000 }, history, { rateThreshold: 2 }));
});

function days(values: number[]): number[] {
	return values;
}

test('detectDayAnomaly: a day at 3x the 30-day average fires', () => {
	const previous = days(Array(30).fill(1000));
	const anomaly = detectDayAnomaly(3000, previous);
	assert.ok(anomaly);
	assert.equal(anomaly.kind, 'day-total');
	assert.equal(anomaly.ratio, 3);
	assert.equal(anomaly.baseline, 1000);
	assert.equal(anomaly.value, 3000);
	assert.equal(anomaly.windowDays, 30);
	assert.equal(anomaly.daysUsed, 30);
});

test('detectDayAnomaly: under threshold or too few baseline days returns null', () => {
	const previous = days(Array(30).fill(1000));
	assert.equal(detectDayAnomaly(2999, previous), null);
	assert.equal(detectDayAnomaly(999_999, days([100, 100, 100])), null); // 3 days < minDays 7
	assert.equal(detectDayAnomaly(999_999, days(Array(7).fill(0))), null); // zero baseline
});

test('detectDayAnomaly: only the last windowDays entries count toward the baseline', () => {
	// 30 old days at 10_000 followed by 30 recent days at 1_000; window 30 -> baseline 1_000
	const previous = days([...Array(30).fill(10_000), ...Array(30).fill(1_000)]);
	const anomaly = detectDayAnomaly(5_000, previous);
	assert.ok(anomaly);
	assert.equal(anomaly.baseline, 1000);
	assert.equal(anomaly.daysUsed, 30);
});

test('detectDayAnomaly: custom window, minDays and threshold', () => {
	const previous = days(Array(10).fill(500));
	// 2000/500 = 4 >= 3 -> fires
	const anomaly = detectDayAnomaly(2000, previous, { windowDays: 10, minDays: 10, threshold: 3 });
	assert.ok(anomaly);
	assert.equal(anomaly.ratio, 4);
	assert.equal(detectDayAnomaly(1400, previous, { windowDays: 10, minDays: 10, threshold: 3 }), null); // 2.8x
});
