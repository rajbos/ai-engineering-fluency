'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildComparison, renderComparisonMarkdown, indicators } = require('./compare-harnesses');

const NOW = new Date('2026-03-14T12:00:00Z');

function counters(overrides) {
	return { calls: 0, toolCalls: 0, editTurns: 0, oneShotEditTurns: 0, retries: 0, selfCorrections: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0, sessions: 0, linesAdded: 0, linesRemoved: 0, ...overrides };
}

function payload() {
	return {
		behaviorWindowDays: 84,
		modelDaily: [
			{ date: '2026-03-10', editor: 'Copilot CLI', modelEfficiency: { 'model-a': counters({ calls: 40, toolCalls: 200, editTurns: 20, oneShotEditTurns: 10, retries: 30, inputTokens: 1_000_000, outputTokens: 500_000, cachedReadTokens: 600_000, cost: 20, sessions: 10, linesAdded: 1500, linesRemoved: 500 }) } },
			{ date: '2026-03-11', editor: 'Claude Desktop', modelEfficiency: { 'model-a': counters({ calls: 50, toolCalls: 400, editTurns: 25, oneShotEditTurns: 20, retries: 5, inputTokens: 2_000_000, outputTokens: 500_000, cachedReadTokens: 1_900_000, cost: 25, sessions: 10 }) } },
			{ date: '2026-03-11', editor: 'OpenCode', modelEfficiency: { 'model-b': counters({ calls: 30, inputTokens: 1000, outputTokens: 5000, cachedReadTokens: 90_000, cost: 1, sessions: 6 }) } },
			// Outside the window and unattributed rows are ignored.
			{ date: '2025-01-01', editor: 'Copilot CLI', modelEfficiency: { 'model-a': counters({ calls: 999, cost: 999, inputTokens: 5_000_000 }) } },
			{ date: '2026-03-11', modelEfficiency: { 'model-a': counters({ calls: 7, cost: 7 }) } },
		],
		sessionSamples: [
			{ editor: 'Copilot CLI', interactions: 10, skillCalls: { graphify: 2, review: 1 } },
			{ editor: 'Copilot CLI', interactions: 10 },
			{ editor: 'Claude Desktop', interactions: 20 },
			{ interactions: 5, skillCalls: { graphify: 9 } },
		],
	};
}

test('per-editor indicators are ratios of the window\'s counters', () => {
	const c = buildComparison(payload(), { days: 30, now: NOW });
	const cli = c.editors.find((e) => e.editor === 'Copilot CLI');
	assert.equal(cli.turns, 40);
	assert.equal(cli.costPerTurn, 0.5);
	assert.equal(cli.costPer1kLines, 10);
	assert.equal(cli.costPerOneShotEdit, 2);
	assert.equal(cli.oneShotRate, 0.5);
	assert.equal(cli.retriesPerEditTurn, 1.5);
	assert.equal(cli.freshInputPerTurn, 10_000);
	assert.equal(cli.kind, 'CLI');
	assert.equal(c.unattributedRows, 1);
});

test('an editor that records no lines has no cost per line, not a zero', () => {
	const c = buildComparison(payload(), { days: 30, now: NOW });
	const desktop = c.editors.find((e) => e.editor === 'Claude Desktop');
	assert.equal(desktop.costPer1kLines, null);
	assert.ok(desktop.flags.includes('no lines recorded'));
});

test('cached tokens above input are flagged and yield no fresh-input figure', () => {
	const c = buildComparison(payload(), { days: 30, now: NOW });
	const openCode = c.editors.find((e) => e.editor === 'OpenCode');
	assert.equal(openCode.freshInputPerTurn, null);
	assert.equal(openCode.cacheReadShare, null);
	assert.ok(openCode.flags.includes('cached > input'));
});

test('kinds aggregate their editors and same-model needs two harnesses', () => {
	const c = buildComparison(payload(), { days: 30, now: NOW });
	const cliKind = c.kinds.find((k) => k.kind === 'CLI');
	assert.equal(cliKind.turns, 70);
	assert.deepEqual(c.sameModel.map((m) => m.model), ['model-a']);
	assert.deepEqual(c.sameModel[0].sides.map((s) => s.editor).sort(), ['Claude Desktop', 'Copilot CLI']);
});

test('skill usage is per editor and skips unattributed sessions', () => {
	const c = buildComparison(payload(), { days: 30, now: NOW });
	const cli = c.skills.find((s) => s.editor === 'Copilot CLI');
	assert.equal(cli.sessionsWithSkill, 1);
	assert.equal(cli.skillSessionShare, 0.5);
	assert.equal(cli.skillCalls, 3);
	assert.equal(cli.skillCallsPer100Turns, 15);
	assert.equal(cli.distinctSkills, 2);
	assert.equal(c.skills.length, 2);
});

test('tokens without turns are flagged rather than divided', () => {
	const ind = indicators(counters({ inputTokens: 1000, outputTokens: 10, cost: 3 }));
	assert.equal(ind.costPerTurn, null);
	assert.equal(ind.tokensWithoutTurns, true);
});

test('the Markdown report renders every section', () => {
	const markdown = renderComparisonMarkdown(buildComparison(payload(), { days: 30, now: NOW }));
	for (const heading of ['## Per kind of harness', '## Per editor', '## Same model, different harness', '## Skills per harness']) {
		assert.ok(markdown.includes(heading), heading);
	}
	assert.ok(markdown.includes('| Copilot CLI | CLI |'));
});
