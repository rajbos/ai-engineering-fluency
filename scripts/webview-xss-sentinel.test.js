'use strict';

// Unit tests for the pure helpers of webview-xss-sentinel.js (WV-01). The
// browser part is exercised by running the script itself, which also renders a
// deliberately vulnerable canary page and refuses to pass if it is not flagged.

const test = require('node:test');
const assert = require('node:assert/strict');

const { PAYLOAD, PAYLOAD_TEXT_PROBE, MARKER_ATTR, poisonStrings, poisonStates, isStructuralString, classify } = require('./webview-xss-sentinel.js');

test('payload breaks out of text and both attribute quote styles and carries the marker', () => {
	assert.ok(PAYLOAD.startsWith(`"'>`));
	assert.ok(PAYLOAD.includes(`<img src=x ${MARKER_ATTR} onerror=`));
	assert.ok(PAYLOAD.includes(`<svg ${MARKER_ATTR} onload=`));
	assert.ok(PAYLOAD.includes(PAYLOAD_TEXT_PROBE));
});

test('poisonStrings appends the payload to content strings at any depth, keeping field names and non-strings', () => {
	const stats = { count: 0 };
	const out = poisonStrings({
		workspace: 'owner/my-repo',
		nested: { tools: ['read_file', 'mcp_github_search'], tokens: 12, ok: true, none: null },
	}, stats);
	assert.equal(out.workspace, `owner/my-repo${PAYLOAD}`);
	assert.deepEqual(out.nested.tools, [`read_file${PAYLOAD}`, `mcp_github_search${PAYLOAD}`]);
	assert.equal(out.nested.tokens, 12);
	assert.equal(out.nested.ok, true);
	assert.equal(out.nested.none, null);
	assert.deepEqual(Object.keys(out.nested), ['tools', 'tokens', 'ok', 'none']);
	assert.equal(stats.count, 3);
});

test('poisonStrings poisons data keys (model, editor, repo names) but not field names', () => {
	const stats = { count: 0 };
	const out = poisonStrings({ modelUsage: { 'claude-sonnet-4.5': { inputTokens: 1 }, 'Claude Code': { inputTokens: 2 }, gpt4o: { inputTokens: 3 } } }, stats);
	assert.deepEqual(Object.keys(out), ['modelUsage']);
	assert.deepEqual(Object.keys(out.modelUsage), [`claude-sonnet-4.5${PAYLOAD}`, `Claude Code${PAYLOAD}`, 'gpt4o']);
	assert.deepEqual(out.modelUsage['gpt4o'], { inputTokens: 3 });
	assert.equal(stats.count, 2);
	// A structural key (a date bucket) stays, so per-day lookups keep working.
	assert.deepEqual(Object.keys(poisonStrings({ '2026-12-12': 1 })), ['2026-12-12']);
});

test('poisonStrings does not mutate its input', () => {
	const input = { name: 'a', list: ['b'] };
	poisonStrings(input);
	assert.deepEqual(input, { name: 'a', list: ['b'] });
});

test('structural values and keys are left alone', () => {
	for (const value of ['2026-12-12', '2026-12', '2026-12-12T10:00:00Z', '2026-12-12T10:00:00.000+01:00', 'en', 'en-US', 'zh-Hans', '#1e1e1e', '42', '-3.5', '12%', '', 'pull-request', 'strong', 'agent']) {
		assert.equal(isStructuralString(null, value), true, value);
	}
	for (const key of ['command', 'locale', 'timeZone', 'currency']) {
		assert.equal(isStructuralString(key, 'Anything At All'), true, key);
	}
	for (const value of ['owner/my-repo', 'read_file', 'Claude Code', 'C:\\Users\\dev\\project', 'Fix the <bug>', 'gpt-5']) {
		assert.equal(isStructuralString('name', value), false, value);
	}
	const out = poisonStrings({ locale: 'xx', command: 'refresh', date: '2026-01-01', title: 'Hello world' });
	assert.deepEqual(out, { locale: 'xx', command: 'refresh', date: '2026-01-01', title: `Hello world${PAYLOAD}` });
});

test('poisonStates poisons host messages and select values like the fixture, but not clicks or the command name', () => {
	const stats = { count: 0 };
	const [state] = poisonStates([{
		id: 's',
		expect: '#x',
		steps: [{ click: '.tab' }, { select: '#sel', value: 'all' }, { select: '#editor', value: 'Copilot CLI' }, { post: { command: 'data', rows: [{ repo: 'Repo X' }] } }],
	}], stats);
	assert.deepEqual(state.steps[0], { click: '.tab' });
	assert.deepEqual(state.steps[1], { select: '#sel', value: 'all' });
	assert.deepEqual(state.steps[2], { select: '#editor', value: `Copilot CLI${PAYLOAD}` });
	assert.equal(state.steps[3].post.command, 'data');
	assert.equal(state.steps[3].post.rows[0].repo, `Repo X${PAYLOAD}`);
	assert.equal(stats.count, 1);
	assert.deepEqual(poisonStates(undefined, stats), []);
});

test('classify fails on execution, injection and an empty initial render; notes coverage gaps', () => {
	const clean = { target: '(initial)', reached: true, fired: [], injected: [], escaped: 3, rendered: true, errors: [] };
	assert.deepEqual(classify({ view: 'v', status: 'ok', targets: [clean] }), { findings: [], notes: [] });

	const ran = classify({ view: 'v', status: 'ok', targets: [{ ...clean, fired: [1] }] });
	assert.equal(ran.findings.length, 1);
	assert.match(ran.findings[0], /script RAN/);

	const injected = classify({ view: 'v', status: 'ok', targets: [{ ...clean, target: 'tools', injected: ['<img> inside td'] }] });
	assert.match(injected.findings[0], /state "tools": payload markup became DOM elements/);

	const blank = classify({ view: 'v', status: 'ok', targets: [{ ...clean, rendered: false, errors: ['TypeError: x\n at y'] }] });
	assert.match(blank.findings[0], /#root is empty.*TypeError: x\)/);

	const uncovered = classify({ view: 'v', status: 'ok', targets: [{ ...clean, escaped: 0 }, { ...clean, target: 's', reached: false, stepError: 'click .x: missing', escaped: 0 }] });
	assert.deepEqual(uncovered.findings, []);
	assert.equal(uncovered.notes.length, 2);

	assert.match(classify({ view: 'v', status: 'error', error: 'bundle not built' }).findings[0], /did not render: bundle not built/);
});
