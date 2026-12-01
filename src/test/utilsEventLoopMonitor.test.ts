import test from 'node:test';
import * as assert from 'node:assert/strict';

import { startEventLoopMonitor, type EventLoopDelayHistogram, type EventLoopLagReport } from '../utils/eventLoopMonitor';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for `condition`, up to a generous deadline, so a loaded CI runner delaying the report timer cannot fail the test. */
async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition() && Date.now() < deadline) { await sleep(5); }
}

/**
 * A scripted delay histogram. Readings (in ms, as the real histogram records the whole timer interval)
 * are set by the test, so outcomes never depend on how the OS schedules real timers or on blocking the
 * real event loop (flaky on loaded Windows runners).
 */
function scriptedHistogram(): EventLoopDelayHistogram & { readingMs: number; resets: number; enabled: boolean } {
	const h = {
		readingMs: 0,
		resets: 0,
		enabled: false,
		get max() { return h.readingMs * 1e6; },
		percentile: () => h.readingMs * 1e6,
		enable: () => { h.enabled = true; },
		disable: () => { h.enabled = false; },
		reset: () => { h.resets++; },
	};
	return h;
}

test('reports a stall when the loop delay reaches the threshold', async () => {
	const histogram = scriptedHistogram();
	const stalls: EventLoopLagReport[] = [];
	const monitor = startEventLoopMonitor({
		resolutionMs: 10,
		reportIntervalMs: 10,
		stallThresholdMs: 150,
		createHistogram: () => histogram,
		onStall: (r) => stalls.push(r),
	});
	try {
		// A healthy reading is just the resolution baseline: nothing to report.
		histogram.readingMs = 10;
		await waitFor(() => histogram.resets >= 2);
		assert.equal(stalls.length, 0, 'a healthy loop must not be reported');
		// A 400ms stall reads as 400 + baseline in the histogram.
		histogram.readingMs = 400 + 10;
		await waitFor(() => stalls.length >= 1);
		assert.ok(stalls.length >= 1, 'a 400ms stall must be reported');
		assert.equal(stalls[0].maxMs, 400, 'the resolution baseline is subtracted');
		assert.equal(stalls[0].p99Ms, 400);
		assert.ok(stalls[0].windowMs >= 0);
		assert.equal(monitor.lastStall?.maxMs, 400);
		assert.equal(monitor.worstMs, 400);
	} finally {
		monitor.dispose();
	}
});

test('a reading just under the threshold is not reported but still counts toward worstMs', async () => {
	const histogram = scriptedHistogram();
	const stalls: EventLoopLagReport[] = [];
	const monitor = startEventLoopMonitor({
		resolutionMs: 10,
		reportIntervalMs: 10,
		stallThresholdMs: 150,
		createHistogram: () => histogram,
		onStall: (r) => stalls.push(r),
	});
	try {
		histogram.readingMs = 149 + 10;
		await waitFor(() => histogram.resets >= 3);
		assert.equal(stalls.length, 0);
		assert.equal(monitor.lastStall, undefined);
		assert.equal(monitor.worstMs, 149);
	} finally {
		monitor.dispose();
	}
});

test('stays quiet while the loop is healthy', async () => {
	const histogram = scriptedHistogram();
	const stalls: EventLoopLagReport[] = [];
	const monitor = startEventLoopMonitor({
		resolutionMs: 10,
		reportIntervalMs: 10,
		stallThresholdMs: 2_000,
		createHistogram: () => histogram,
		onStall: (r) => stalls.push(r),
	});
	try {
		histogram.readingMs = 10;
		await waitFor(() => histogram.resets >= 5);
		assert.ok(histogram.resets >= 5, 'the monitor kept inspecting windows');
		assert.equal(stalls.length, 0);
		assert.equal(monitor.lastStall, undefined);
	} finally {
		monitor.dispose();
	}
});

test('a throwing onStall callback never breaks monitoring, and dispose is idempotent', async () => {
	// A fake histogram that always reads as a 250ms stall, so the outcome does not depend on how
	// the OS schedules the real loop-delay timer relative to the report timer (flaky on Windows).
	let enabled = false;
	const fakeHistogram = {
		max: (250 + 10) * 1e6,
		percentile: () => (250 + 10) * 1e6,
		enable: () => { enabled = true; },
		disable: () => { enabled = false; },
		reset: () => { /* readings are constant */ },
	};
	let calls = 0;
	const monitor = startEventLoopMonitor({
		resolutionMs: 10,
		reportIntervalMs: 20,
		stallThresholdMs: 100,
		createHistogram: () => fakeHistogram,
		onStall: () => { calls++; throw new Error('logger blew up'); },
	});
	assert.equal(enabled, true);
	await waitFor(() => calls >= 2);
	monitor.dispose();
	monitor.dispose();
	assert.equal(enabled, false, 'dispose disables the histogram');
	assert.ok(calls >= 2, `monitor must keep reporting after a callback throws (got ${calls})`);
	const after = calls;
	await sleep(120);
	assert.equal(calls, after, 'no reports after dispose');
});
