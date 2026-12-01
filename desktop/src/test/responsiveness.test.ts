import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
    CLICK_LATENCY_LOG_THRESHOLD_MS,
    INPUT_DELAY_REPORT_THRESHOLD_MS,
    clickLatencyMs,
    createBusyTracker,
    createResponsivenessStats,
    formatStall,
    inputObserverStatusFor,
    parseInputDelayReport,
    parseInputObserverStatus,
    toInputDelayReport,
} from '../responsiveness';

/** A controllable clock for the busy tracker. */
function fakeClock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
    let t = start;
    return { now: () => t, advance: (ms) => { t += ms; } };
}

test('busy tracker: names work that overlapped a window, once each, in start order', async () => {
    const clock = fakeClock();
    const busy = createBusyTracker(clock.now);
    await busy.track('usage analysis', async () => { clock.advance(500); });
    await busy.track('session stats', async () => { clock.advance(200); });
    await busy.track('usage analysis', async () => { clock.advance(100); });
    assert.deepEqual(busy.labelsDuring(1_000, 1_800), ['usage analysis', 'session stats']);
    assert.deepEqual(busy.labelsDuring(1_600, 1_650), ['session stats'], 'only work overlapping the window');
    assert.deepEqual(busy.labelsDuring(5_000, 6_000), []);
});

test('busy tracker: work still running counts until it settles', async () => {
    const clock = fakeClock();
    const busy = createBusyTracker(clock.now);
    let finish!: () => void;
    const running = busy.track('refresh', () => new Promise<void>((resolve) => { finish = resolve; }));
    clock.advance(10_000);
    assert.deepEqual(busy.labelsDuring(clock.now() - 100, clock.now()), ['refresh']);
    finish();
    await running;
    clock.advance(5_000);
    assert.deepEqual(busy.labelsDuring(clock.now() - 100, clock.now()), [], 'finished work is not blamed for later windows');
});

test('busy tracker: returns the result, and a throw (sync or async) propagates and still ends the interval', async () => {
    const clock = fakeClock();
    const busy = createBusyTracker(clock.now);
    assert.equal(await busy.track('a', () => 42), 42);
    await assert.rejects(busy.track('b', () => { throw new Error('sync'); }), /sync/);
    await assert.rejects(busy.track('c', async () => { throw new Error('async'); }), /async/);
    clock.advance(1_000);
    assert.deepEqual(busy.labelsDuring(clock.now() - 10, clock.now()), []);
});

test('busy tracker: forgets finished work older than the retention window', async () => {
    const clock = fakeClock();
    const busy = createBusyTracker(clock.now, 1_000);
    await busy.track('old', async () => { clock.advance(10); });
    clock.advance(5_000);
    await busy.track('new', async () => { clock.advance(10); }); // finishing prunes
    assert.deepEqual(busy.labelsDuring(0, clock.now()), ['new']);
});

test('clickLatencyMs: the gap between the stamp and the receipt; bad stamps are ignored', () => {
    assert.equal(clickLatencyMs({ sentAt: 1_000 }, 1_450), 450);
    assert.equal(clickLatencyMs({ sentAt: 1_000 }, 990), 0, 'a small clock step backwards is not a negative latency');
    for (const bad of [undefined, null, 'x', 5, {}, { sentAt: 'now' }, { sentAt: Number.NaN }, { sentAt: Infinity }]) {
        assert.equal(clickLatencyMs(bad, 2_000), null, JSON.stringify(bad));
    }
    assert.ok(CLICK_LATENCY_LOG_THRESHOLD_MS > 0);
});

test('toInputDelayReport: only input that waited at least the threshold before being handled', () => {
    const entry = { name: 'click', startTime: 1_000, processingStart: 1_000 + INPUT_DELAY_REPORT_THRESHOLD_MS, duration: 260.4 };
    assert.deepEqual(toInputDelayReport(entry), { name: 'click', delayMs: INPUT_DELAY_REPORT_THRESHOLD_MS, durationMs: 260 });
    assert.equal(toInputDelayReport({ ...entry, processingStart: 1_000 + INPUT_DELAY_REPORT_THRESHOLD_MS - 1 }), null);
    assert.equal(toInputDelayReport({ ...entry, processingStart: Number.NaN }), null);
    assert.equal(toInputDelayReport({ ...entry, name: 'x'.repeat(100) })!.name.length, 40, 'the event name is bounded');
    assert.equal(toInputDelayReport({ ...entry, processingStart: 1_050 }, 40)!.delayMs, 50, 'a custom threshold applies');
});

test('parseInputDelayReport: accepts a well-formed report from a page and drops anything else', () => {
    assert.deepEqual(parseInputDelayReport({ name: 'click', delayMs: 120.4, durationMs: 300 }), { name: 'click', delayMs: 120, durationMs: 300 });
    for (const bad of [null, 'x', {}, { name: 'c', delayMs: -1, durationMs: 1 }, { name: 'c', delayMs: 1, durationMs: Number.NaN }, { name: 5, delayMs: 1, durationMs: 1 }, { name: 'c', delayMs: '1', durationMs: 1 }]) {
        assert.equal(parseInputDelayReport(bad), null, JSON.stringify(bad));
    }
});

test('stats: describe() reports the worst of each measurement and what ran during the worst stall', () => {
    const stats = createResponsivenessStats();
    const quiet = stats.describe(10_000);
    assert.match(quiet.join('\n'), /Main process stalls: none/);
    assert.match(quiet.join('\n'), /no clicks measured yet/);
    assert.match(quiet.join('\n'), /Page input delay: none/);

    stats.recordStall({ at: 1_000, maxMs: 400, p99Ms: 50, windowMs: 2_000, busy: ['session stats'] });
    stats.recordStall({ at: 5_000, maxMs: 1_600, p99Ms: 60, windowMs: 2_000, busy: ['usage analysis', 'build usage page'] });
    stats.recordStall({ at: 9_000, maxMs: 300, p99Ms: 40, windowMs: 2_000, busy: [] });
    stats.recordClick('showChart', 40, 2_000);
    stats.recordClick('showUsageAnalysis', 900, 6_000);
    stats.recordInputDelay({ name: 'click', delayMs: 250, durationMs: 400 }, 'chart', 7_000);

    const text = stats.describe(15_000).join('\n');
    assert.match(text, /stalls: 3; worst tick 1600 ms \(p99 60 ms over 2000 ms\); running: usage analysis, build usage page \(10 s ago\)/);
    assert.match(text, /Latest stall: worst tick 300 ms/);
    assert.match(text, /worst 900 ms for "showUsageAnalysis" \(9 s ago\); 1 at or above 200 ms/);
    assert.match(text, /worst 250 ms for click on chart \(8 s ago\); 1 at or above 100 ms/);
});

test('formatStall: omits the running part when nothing was tracked', () => {
    assert.equal(formatStall({ at: 0, maxMs: 300, p99Ms: 20, windowMs: 2_000, busy: [] }), 'worst tick 300 ms (p99 20 ms over 2000 ms)');
});

test('inputObserverStatusFor: running only when the renderer supports Event Timing', () => {
    assert.deepEqual(inputObserverStatusFor(['event', 'longtask']), { state: 'running' });
    assert.deepEqual(inputObserverStatusFor(['longtask']), { state: 'unsupported' });
    assert.deepEqual(inputObserverStatusFor([]), { state: 'unsupported' });
    assert.deepEqual(inputObserverStatusFor(undefined), { state: 'unsupported' }, 'no PerformanceObserver support list at all');
});

test('parseInputObserverStatus: accepts the three states from a page and drops anything else', () => {
    assert.deepEqual(parseInputObserverStatus({ state: 'running' }), { state: 'running' });
    assert.deepEqual(parseInputObserverStatus({ state: 'unsupported', extra: 1 }), { state: 'unsupported' });
    assert.deepEqual(parseInputObserverStatus({ state: 'failed', message: 'boom' }), { state: 'failed', message: 'boom' });
    assert.equal(parseInputObserverStatus({ state: 'failed', message: 'x'.repeat(500) })!.state, 'failed');
    assert.equal((parseInputObserverStatus({ state: 'failed', message: 'x'.repeat(500) }) as { message: string }).message.length, 200, 'the message is bounded');
    for (const bad of [null, 'running', {}, { state: 'failed' }, { state: 'nope' }, { state: 5 }]) {
        assert.equal(parseInputObserverStatus(bad), null, JSON.stringify(bad));
    }
});

test('stats: a quiet input-delay line is only claimed while the observer is running', () => {
    const stats = createResponsivenessStats();
    assert.match(stats.describe().join('\n'), /Page input delay: none at or above/, 'before any page reported');
    stats.recordInputObserverStatus({ state: 'running' });
    assert.match(stats.describe().join('\n'), /Page input delay: none at or above/);
    stats.recordInputObserverStatus({ state: 'unsupported' });
    assert.match(stats.describe().join('\n'), /not measured — this renderer has no Event Timing support/);
    stats.recordInputObserverStatus({ state: 'failed', message: 'boom' });
    assert.match(stats.describe().join('\n'), /not measured — the observer failed to start \(boom\)/);
    // A delay that was measured stays visible while the observer runs.
    stats.recordInputObserverStatus({ state: 'running' });
    stats.recordInputDelay({ name: 'click', delayMs: 250, durationMs: 400 }, 'chart', 1_000);
    assert.match(stats.describe(2_000).join('\n'), /worst 250 ms for click on chart/);
});
