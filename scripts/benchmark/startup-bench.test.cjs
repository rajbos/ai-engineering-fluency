'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { annotations, compare, markdown, summarize, writeSessions } = require('./startup-bench.cjs');

const side = (warm, timings = {}, cold = {}) => ({ sessions: 3000, timings, blocking: { cold, warm } });

test('a blocking call made once per session fails', () => {
	const { failures } = compare(side({ 'statSync < a < b': 40 }), side({ 'statSync < a < b': 40, 'openSync < readHead < label': 900 }));
	assert.deepEqual(failures, [{ scenario: 'warm', site: 'openSync < readHead < label', base: 0, head: 900 }]);
});

test('an existing call site that starts running per session fails', () => {
	assert.equal(compare(side({ x: 10 }), side({ x: 900 })).failures[0].base, 10);
});

test('a cold-only regression fails too', () => {
	assert.equal(compare(side({}), side({}, {}, { x: 900 })).failures[0].scenario, 'cold');
});

test('a few one-off calls do not fail', () => {
	assert.deepEqual(compare(side({ x: 40 }), side({ x: 44, y: 3 })).failures, []);
});

test('renaming a function that already blocked does not fail', () => {
	assert.deepEqual(compare(side({ 'statSync < oldName': 80 }), side({ 'statSync < newName': 80 })).failures, []);
});

test('growth spread thinly over many call sites still fails', () => {
	const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`s${i}`, 10]));
	assert.equal(compare(side({}), side(many)).failures.length, 1);
});

test('slower is only a warning, and needs both the percentage and the milliseconds', () => {
	const slower = (a, b) => compare(side({}, { 'warm.busyMs': a }), side({}, { 'warm.busyMs': b }));
	assert.deepEqual(slower(1000, 2000).failures, []);
	assert.equal(slower(1000, 2000).warnings[0].percent, 100);
	assert.equal(slower(100, 300).warnings.length, 0, 'under 250 ms more');
	assert.equal(slower(10_000, 11_000).warnings.length, 0, 'under 25% more');
});

test('summarize takes medians, so one slow or odd start does not decide', () => {
	const start = (busyMs, n) => ({ sessions: 5, busyMs, firstPaintMs: 100, worstStallMs: 10, blocking: n ? { x: n } : {} });
	const s = summarize({ cold: [start(50, 1)], warm: [start(10, 4), start(9000, 900), start(20, 4)] });
	assert.equal(s.timings['warm.busyMs'], 20);
	assert.deepEqual(s.blocking.warm, { x: 4 });
	assert.equal(s.sessions, 5);
});

test('each call site is annotated once, though it blocks both kinds of start', () => {
	const lines = annotations(compare(side({}), side({ x: 900 }, {}, { x: 800 })));
	assert.equal(lines.length, 1);
	assert.match(lines[0], /^::error .*x: 0 -> 900/);
});

test('the report names the failing call and shows both sides', () => {
	const base = side({}, { 'warm.busyMs': 1000 });
	const head = side({ 'openSync < label': 900 }, { 'warm.busyMs': 2000 });
	const text = markdown(base, head, compare(base, head));
	assert.match(text, /❌/);
	assert.match(text, /`openSync < label` \| cached \| 0 \| 900/);
	assert.match(text, /1000 ms \| 2000 ms \| \+100% ⚠️/);
	assert.match(markdown(undefined, head, { failures: [], warnings: [] }), /2000 ms/);
});

test('generated sessions include recent and old ones', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-bench-test-'));
	try {
		const now = Date.UTC(2026, 5, 15);
		assert.ok(writeSessions(home, 0.01, now) >= 8);
		const ages = fs.readdirSync(path.join(home, '.claude', 'projects'), { recursive: true })
			.filter((f) => f.endsWith('.jsonl'))
			.map((f) => (now - fs.statSync(path.join(home, '.claude', 'projects', f)).mtimeMs) / 86_400_000);
		assert.ok(ages.some((d) => d < 30) && ages.some((d) => d > 100));
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
