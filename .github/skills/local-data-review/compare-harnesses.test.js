'use strict';

// Tests the adapter around the shared compareHarnesses() / compareModelAcrossHarnesses():
// compare-harnesses.ts is bundled with the same esbuild settings local-review.js uses,
// so these run the real shared code from src/efficiencyAnalysis.ts. Synthetic data only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bundleEntry } = require('./bundle');

const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-data-review-test-'));
const { buildComparison, renderComparisonMarkdown, payloadNow, rowFlags } = require(bundleEntry('compare-harnesses.ts', path.join(buildDir, 'compare-harnesses.js')));
test.after(() => fs.rmSync(buildDir, { recursive: true, force: true }));

const NOW = new Date(2026, 2, 14, 12);

function entry(overrides) {
	return {
		calls: 0, toolCalls: 0, editTurns: 0, oneShotEditTurns: 0, retries: 0, selfCorrections: 0, editToolCalls: 0,
		inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0,
		sessions: 0, sessionShare: 0, activeDurationMs: 0, durationSessionShare: 0,
		linesAdded: 0, linesRemoved: 0, applies: 0, codeBlocks: 0,
		...overrides,
	};
}

const BASE = { calls: 100, toolCalls: 300, editTurns: 40, oneShotEditTurns: 30, retries: 20, inputTokens: 2_000_000, cachedReadTokens: 1_200_000, outputTokens: 100_000, sessions: 10, sessionShare: 10 };

function payload() {
	return {
		lastUpdated: NOW.toISOString(),
		behaviorWindowDays: 84,
		modelDaily: [
			// Copilot CLI: every session measured lines.
			{ date: '2026-03-10', editor: 'Copilot CLI', modelEfficiency: { 'model-a': entry({ ...BASE, cost: 20, linesAdded: 3000, linesRemoved: 1000, locSessionShare: 10, locCost: 20 }) } },
			// Claude Code: one measured day, one not. Cost per line divides only the measured cost (6), not all of it (36).
			{ date: '2026-03-10', editor: 'Claude Code', modelEfficiency: { 'model-a': entry({ ...BASE, cost: 6, linesAdded: 1500, linesRemoved: 500, locSessionShare: 10, locCost: 6 }) } },
			{ date: '2026-03-11', editor: 'Claude Code', modelEfficiency: { 'model-a': entry({ ...BASE, cost: 30 }) } },
			// Claude Desktop: lines not measured at all.
			{ date: '2026-03-11', editor: 'Claude Desktop', modelEfficiency: { 'model-b': entry({ ...BASE, cost: 5 }) } },
			// Outside every window, and unattributed: both ignored.
			{ date: '2025-01-01', editor: 'Copilot CLI', modelEfficiency: { 'model-a': entry({ ...BASE, cost: 999 }) } },
			{ date: '2026-03-11', modelEfficiency: { 'model-a': entry({ ...BASE, cost: 7 }) } },
		],
		sessionSamples: [
			...Array.from({ length: 5 }, (_, i) => ({ dayKey: '2026-03-10', editor: 'Copilot CLI', interactions: 10, ...(i === 0 ? { skillCalls: { graphify: 2, review: 1 } } : {}) })),
			{ dayKey: '2026-03-10', editor: 'Claude Code', interactions: 20, skillCalls: { 'a|b': 4 } },
			{ dayKey: '2026-03-10', interactions: 5, skillCalls: { graphify: 9 } },
			{ dayKey: '2025-01-01', editor: 'Copilot CLI', interactions: 5, skillCalls: { old: 9 } },
		],
	};
}

const build = (window = 'last30') => buildComparison(payload(), { window, now: NOW });

test('per-editor rows come from compareHarnesses for the chosen window', () => {
	const c = build();
	assert.equal(c.window.id, 'last30');
	assert.deepEqual(c.editors.rows.map((r) => r.id), ['Claude Code', 'Copilot CLI', 'Claude Desktop']);
	const cli = c.editors.rows.find((r) => r.id === 'Copilot CLI');
	assert.equal(cli.cost, 20, 'the 2025 row is outside the window');
	assert.equal(cli.costPerTurn, 0.2);
	assert.equal(cli.costPer1kLines, 5);
	assert.equal(cli.oneShotRate, 0.75);
	assert.equal(cli.kind, 'cli');
});

test('cost per 1K lines divides only the measured sessions\' cost (locCost), not all cost', () => {
	const claude = build().editors.rows.find((r) => r.id === 'Claude Code');
	assert.equal(claude.cost, 36);
	assert.equal(claude.linesChanged, 2000);
	assert.equal(claude.costPer1kLines, 3);
});

test('an editor that records no lines is "not measured", never zero', () => {
	const c = build();
	const desktop = c.editors.rows.find((r) => r.id === 'Claude Desktop');
	assert.equal(desktop.linesChanged, null);
	assert.equal(desktop.costPer1kLinesGap, 'not-measured');
	assert.deepEqual(c.linesMeasuredBy, ['Claude Code', 'Copilot CLI']);
	assert.deepEqual(c.linesNotMeasuredBy, ['Claude Desktop']);
});

test('kind rows roll up their editors', () => {
	const kinds = build().kinds.rows;
	const cli = kinds.find((r) => r.id === 'cli');
	assert.deepEqual(cli.editors, ['Claude Code', 'Copilot CLI']);
	assert.equal(cli.cost, 56);
	assert.equal(cli.costPer1kLines, (26 / 6000) * 1000);
});

test('same model, different harness uses compareModelAcrossHarnesses against the heaviest harness', () => {
	const c = build();
	assert.equal(c.sameModel.length, 1);
	const [m] = c.sameModel;
	assert.equal(m.model, 'model-a');
	assert.equal(m.baseline, 'Claude Code', 'Claude Code used model-a most (two days of tokens)');
	assert.deepEqual(m.others.map((o) => o.editor), ['Copilot CLI']);
	const comparison = m.others[0].comparison;
	assert.ok(comparison.rows.length > 0);
	assert.ok(comparison.a.periodLabel.includes('Claude Code'));
	assert.ok(comparison.b.periodLabel.includes('Copilot CLI'));
});

test('top skill names are per editor, in the window, attributed sessions only', () => {
	const c = build();
	assert.deepEqual(c.topSkills, [
		{ editor: 'Claude Code', skills: [{ name: 'a|b', calls: 4 }] },
		{ editor: 'Copilot CLI', skills: [{ name: 'graphify', calls: 2 }, { name: 'review', calls: 1 }] },
	]);
	const cliSkills = c.editors.rows.find((r) => r.id === 'Copilot CLI').skills;
	assert.equal(cliSkills.sessions, 5);
	assert.equal(cliSkills.skillCalls, 3);
});

test('payloadNow reads the payload clock and falls back to the wall clock', () => {
	assert.equal(payloadNow(payload()).getTime(), NOW.getTime());
	assert.ok(Math.abs(payloadNow({}).getTime() - Date.now()) < 5000);
});

test('flags come from the shared row: sample floors and partial line coverage', () => {
	assert.deepEqual(rowFlags({ turnSampleSufficient: false, editSampleSufficient: false, tokensWithoutTurns: true, cacheContractViolated: true, linesMeasuredBy: ['A'], linesNotMeasuredBy: ['B'] }),
		['few turns', 'few edit turns', 'tokens but no turns', 'cached > input', 'lines not measured by B']);
	assert.deepEqual(rowFlags({ turnSampleSufficient: true, editSampleSufficient: true, linesMeasuredBy: [], linesNotMeasuredBy: ['B'] }), []);
});

test('the Markdown report renders every section and takes the lines caveat from the data', () => {
	const markdown = renderComparisonMarkdown(build());
	for (const heading of ['## Per kind of harness', '## Per editor', '## Same model, different harness', '## Skills per harness']) {
		assert.ok(markdown.includes(heading), heading);
	}
	assert.ok(markdown.includes('| Copilot CLI | cli |'));
	assert.ok(markdown.includes('recorded in this window by Claude Code, Copilot CLI. Not measured in this window: Claude Desktop.'));
	assert.ok(!markdown.includes('only for Copilot CLI and VS Code Copilot Chat'), 'the stale fixed list is gone');
	assert.ok(markdown.includes('| Claude Desktop | desktop |') && markdown.includes('not measured'));
	assert.ok(markdown.includes('a\\|b (4)'), 'a pipe in a skill name is escaped');
	assert.ok(markdown.includes('### model-a: Claude Code (A) vs Copilot CLI (B)'));
});

test('a window with no measuring editor says so instead of listing editors', () => {
	const markdown = renderComparisonMarkdown(buildComparison({ modelDaily: [{ date: '2026-03-11', editor: 'Claude Desktop', modelEfficiency: { 'model-b': entry({ ...BASE, cost: 5 }) } }] }, { window: 'last30', now: NOW }));
	assert.ok(markdown.includes('No harness in this window records lines changed'));
});
