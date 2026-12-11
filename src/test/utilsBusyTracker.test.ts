import test from 'node:test';
import * as assert from 'node:assert/strict';

import { createBusyTracker, describeStallCause } from '../utils/busyTracker';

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

test('blocking work is named as the cause, innermost first', () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	busy.trackSync('first paint', () => { clock.advance(200); busy.trackSync('labelling sessions', () => clock.advance(4_700)); });
	assert.equal(describeStallCause(busy, { maxMs: 4_900, windowMs: 6_000 }, clock.now()), 'Blocked by: labelling sessions (4700ms).');
});

test('work blocking for under half the stall is named as part of it, longest first', async () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	const open = busy.track('refresh', () => new Promise<void>(() => { /* still running */ }));
	busy.trackSync('small part', () => clock.advance(300));
	busy.trackSync('bigger part', () => clock.advance(400));
	assert.equal(describeStallCause(busy, { maxMs: 1_000, windowMs: 2_000 }, clock.now()), 'Partly blocked by: bigger part (400ms), small part (300ms). Also running: refresh.');
	void open;
});

test('asynchronous work that blocks before its first await is named', async () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	await busy.track('loading', async () => { clock.advance(900); await Promise.resolve(); });
	assert.equal(describeStallCause(busy, { maxMs: 900, windowMs: 2_000 }, clock.now()), 'Blocked by: loading (900ms).');
});

test('without known blocking work, what was running is listed, up to five', async () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	assert.equal(describeStallCause(busy, { maxMs: 500, windowMs: 2_000 }, clock.now()), 'No known step was running.');
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => { finish = resolve; });
	const all = Promise.all(Array.from({ length: 7 }, (_, i) => busy.track(`step ${i}`, () => gate)));
	clock.advance(500);
	assert.equal(describeStallCause(busy, { maxMs: 500, windowMs: 2_000 }, clock.now()), 'Running at the time: step 0, step 1, step 2, step 3, step 4, and 2 more.');
	finish();
	await all;
});

test('an earlier freeze is not blamed for a later one', () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	busy.trackSync('earlier', () => clock.advance(3_000));
	clock.advance(10_000);
	assert.equal(describeStallCause(busy, { maxMs: 1_000, windowMs: 2_000 }, clock.now()), 'No known step was running.');
});

test('trackSync returns the value, rethrows, and does not record quick work', () => {
	const clock = fakeClock();
	const busy = createBusyTracker(clock.now);
	assert.equal(busy.trackSync('quick', () => 42), 42);
	assert.throws(() => busy.trackSync('failing', () => { clock.advance(500); throw new Error('boom'); }), /boom/);
	assert.deepEqual(busy.labelsDuring(0, clock.now()), ['failing']);
});
