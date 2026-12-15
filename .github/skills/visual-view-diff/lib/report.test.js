'use strict';

// Run: node --test .github/skills/visual-view-diff/lib/report.test.js
// The record a failed webview render leaves behind, and what the later steps do with it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
	collectRenderFailures, renderFailureReport, renderMarkdownReport, mergeReportSection, MAX_RECORDED_FAILURES,
} = require('./report');
const { recordRenderFailures, recordStageFailure } = require('../visual-diff');

const TIMEOUT = 'State \'skyline\' could not be reached (click .segment[data-slide="2"]: could not click: locator.click: Timeout 2000ms exceeded.).';

function sideDir(root, name, results) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	if (results) { fs.writeFileSync(path.join(dir, 'render-report.json'), JSON.stringify({ results })); }
	return dir;
}

function tmp(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-test-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

const ok = { view: 'usage', state: null, theme: 'dark', status: 'ok' };
const bad = (n, error = TIMEOUT) => ({ view: 'wrapped', state: `slide${n}`, theme: n % 2 ? 'light' : 'dark', status: 'error', error });

test('collectRenderFailures counts errors per side and keeps view, state, theme and reason', (t) => {
	const root = tmp(t);
	const baseline = sideDir(root, 'baseline', [ok, bad(1), bad(2), { ...bad(3), status: 'skipped' }]);
	const current = sideDir(root, 'current', [ok, bad(1)]);
	const record = collectRenderFailures([{ side: 'baseline', dir: baseline }, { side: 'current', dir: current }]);
	assert.deepEqual(record.baseline, { failed: 2, total: 4 });
	assert.deepEqual(record.current, { failed: 1, total: 2 });
	assert.deepEqual(record.failures[0], { side: 'baseline', view: 'wrapped', state: 'slide1', theme: 'light', reason: TIMEOUT });
	assert.deepEqual(record.failures.map((f) => f.side), ['baseline', 'baseline', 'current']);
});

test('collectRenderFailures returns null when every render passed, and bounds a long list', (t) => {
	const root = tmp(t);
	const clean = sideDir(root, 'clean', [ok, { ...ok, status: 'warn' }]);
	assert.equal(collectRenderFailures([{ side: 'baseline', dir: clean }, { side: 'current', dir: clean }]), null);

	const many = sideDir(root, 'many', Array.from({ length: 300 }, (_, i) => bad(i, `${'x'.repeat(2000)}\nmore`)));
	const record = collectRenderFailures([{ side: 'baseline', dir: many }, { side: 'current', dir: clean }]);
	assert.equal(record.baseline.failed, 300, 'the count stays exact');
	assert.equal(record.failures.length, MAX_RECORDED_FAILURES);
	assert.ok(record.failures.every((f) => f.reason.length <= 300 && !f.reason.includes('\n')));
});

test('a side that died without a render report is recorded with its error', (t) => {
	const root = tmp(t);
	const missing = path.join(root, 'nothing-here');
	const record = collectRenderFailures([
		{ side: 'baseline', dir: missing, error: 'Rendering the baseline views failed (exit code 1).' },
		{ side: 'current', dir: missing },
	]);
	assert.deepEqual(record.baseline, { failed: 0, total: 0, error: 'Rendering the baseline views failed (exit code 1).' });
	assert.deepEqual(record.current, { failed: 0, total: 0 });
});

test('recordRenderFailures writes a report.json that later steps merge into, and report.md warns', (t) => {
	const root = tmp(t);
	const baseline = sideDir(root, 'baseline', [bad(1), bad(2)]);
	const current = sideDir(root, 'current', [ok, bad(1)]);
	const diff = path.join(root, 'diff');
	const rejected = { status: 'rejected', reason: new Error('Rendering the baseline views failed (exit code 1).') };
	const originalLog = console.log;
	console.log = () => {};
	try {
		recordRenderFailures(diff, baseline, current, [rejected, rejected]);
	} finally {
		console.log = originalLog;
	}
	const report = JSON.parse(fs.readFileSync(path.join(diff, 'report.json'), 'utf8'));
	assert.deepEqual(report.comparisons, []);
	assert.equal(report.renderFailures.baseline.failed, 2);
	assert.equal(report.renderFailures.current.failed, 1);

	// The badge and desktop steps merge into it and keep the record.
	const merged = mergeReportSection(report, {
		generatedAt: 'now', threshold: 0.02,
		comparisons: [{ view: 'badge-home', theme: 'dark', status: 'unchanged' }],
	}, 'badge-');
	assert.deepEqual(merged.renderFailures, report.renderFailures);
	assert.equal(merged.summary.unchanged, 1);
	const markdown = fs.readFileSync(path.join(diff, 'report.md'), 'utf8');
	assert.match(markdown, /\[!WARNING\]/);
	assert.match(markdown, /3 render\(s\) failed \(2 baseline, 1 current\)/);
});

test('recordRenderFailures writes nothing when no render failed', (t) => {
	const root = tmp(t);
	const clean = sideDir(root, 'clean', [ok]);
	const diff = path.join(root, 'diff');
	recordRenderFailures(diff, clean, clean, [{ status: 'fulfilled' }, { status: 'fulfilled' }]);
	assert.equal(fs.existsSync(path.join(diff, 'report.json')), false);
});

test('the markdown report never prints the all-clear next to a render failure', () => {
	const failures = { baseline: { failed: 1, total: 3 }, current: { failed: 0, total: 3 }, failures: [{ side: 'baseline', view: 'wrapped', state: 'slide1', theme: 'dark', reason: 'a | `b` <c>' }] };
	const merged = mergeReportSection(renderFailureReport(failures), {
		generatedAt: 'now', threshold: 0.02,
		comparisons: Array.from({ length: 41 }, () => ({ view: 'desktop-chart', theme: 'dark', status: 'unchanged' })),
	}, 'desktop-');
	const markdown = renderMarkdownReport(merged);
	assert.doesNotMatch(markdown, /No visual changes/);
	assert.match(markdown, /The 41 screenshots that could be compared/);
	assert.ok(!markdown.includes('| `b`'), 'reason text cannot break out of the line');
	assert.match(renderMarkdownReport({ ...merged, renderFailures: undefined }), /No visual changes: all 41/);
});

test('a failure before the comparison is recorded too, without overwriting render details', (t) => {
	const root = tmp(t);
	const diff = path.join(root, 'diff');
	recordStageFailure(diff, new Error('git worktree add failed\nfatal'));
	const report = JSON.parse(fs.readFileSync(path.join(diff, 'report.json'), 'utf8'));
	assert.equal(report.renderFailures.error, 'git worktree add failed fatal');
	assert.match(fs.readFileSync(path.join(diff, 'report.md'), 'utf8'), /the render did not finish[\s\S]*The visual diff stopped: git worktree add failed fatal/);
	assert.match(fs.readFileSync(path.join(diff, 'report.md'), 'utf8'), /No screenshots could be compared\./);

	const kept = sideDir(root, 'kept', [bad(1)]);
	const diff2 = path.join(root, 'diff2');
	const originalLog = console.log;
	console.log = () => {};
	try { recordRenderFailures(diff2, kept, kept, [{ status: 'rejected', reason: new Error('x') }, { status: 'fulfilled' }]); } finally { console.log = originalLog; }
	recordStageFailure(diff2, new Error('later'));
	assert.equal(JSON.parse(fs.readFileSync(path.join(diff2, 'report.json'), 'utf8')).renderFailures.error, undefined);
});

test('the job summary neutralises hostile failure text (images, links, mentions, HTML)', () => {
	const hostile = '![Log](https://example.invalid/pixel.png) [a](http://e.x) @maintainer <img src=x> `code` | www.evil.example';
	const markdown = renderMarkdownReport(renderFailureReport({
		baseline: { failed: 1, total: 1, error: hostile },
		current: { failed: 0, total: 0 },
		failures: [{ side: 'baseline', view: 'v![x](http://e.x)', state: hostile, theme: 'dark', reason: hostile }],
		error: hostile,
	}));
	for (const bad of ['![', '](', '://', '@maintainer', '<img', 'www.', '| ']) {
		assert.ok(!markdown.includes(bad), `survived: ${bad}`);
	}
	assert.match(markdown, /\[!WARNING\]/);
});
