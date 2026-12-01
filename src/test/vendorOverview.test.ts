import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildVendorOverview, toVendorOverviewSessionInput, type VendorOverviewDeps } from '../vendorOverviewBuilder';
import { summarizeVendorOverview, type VendorOverviewSessionInput } from '../vendorOverview';
import { buildEfficiencyViewData, NO_PR_VALUE_INPUTS, formatAttributionDateEnUs, type EfficiencyViewInputs } from '../efficiencyViewBuilder';
import { createRepoGroupResolver } from '../repoCostReport';
import type { ModelUsage } from '../types';
import type { WorkspaceGroupingProbes } from '../workspaceGrouping';

const NOW = new Date(2026, 6, 15, 12, 0, 0);
const probes: WorkspaceGroupingProbes = { platform: 'linux', pathExists: () => false };

/** $1 per million input or output tokens on either price list, so cost equals tokens / 1M. */
const calculateEstimatedCost = (modelUsage: ModelUsage): number =>
	Object.values(modelUsage).reduce((sum, u) => sum + (u.inputTokens + u.outputTokens) / 1_000_000, 0);

function deps(over: Partial<VendorOverviewDeps> = {}): VendorOverviewDeps {
	return { probes, calculateEstimatedCost, windowDays: 84, ...over };
}

function usage(model: string, tokens: number): ModelUsage {
	return { [model]: { inputTokens: tokens, outputTokens: 0, sessions: 1 } };
}

function session(over: Partial<VendorOverviewSessionInput>): VendorOverviewSessionInput {
	return { dayKey: '2026-07-10', editor: 'Claude Code', modelUsage: usage('claude-sonnet-4.5', 1_000_000), ...over };
}

const WIDGET = { workspacePath: '/home/u/widget', repository: 'git@github.com:acme/widget.git' };
const TOOLS = { workspacePath: '/home/u/tools', repository: 'https://github.com/acme/tools' };
const HOBBY = { workspacePath: '/home/u/hobby', repository: 'https://github.com/me/hobby' };
const RULES = [{ name: 'work', remotePrefix: 'github.com/acme/' }];

test('vendor is who bills: a Claude model on a Copilot surface is GitHub Copilot, on Claude Code it is Anthropic', () => {
	const data = buildVendorOverview([
		session({ editor: 'VS Code', ...WIDGET }),
		session({ editor: 'Claude Code', ...WIDGET }),
	], deps());
	assert.deepEqual(data.cells.map(c => [c.vendor, c.surface]).sort(), [['Anthropic', 'Claude Code'], ['GitHub Copilot', 'VS Code']]);
});

test('repo-group rules fold repositories into one group; unmatched repositories stay their own group', () => {
	const data = buildVendorOverview([session(WIDGET), session(TOOLS), session(HOBBY)], deps({ rules: RULES }));
	assert.equal(data.hasGroupRules, true);
	const summary = summarizeVendorOverview(data, { days: 30, now: NOW });
	const work = summary.byGroup.find(r => r.group === 'work');
	assert.ok(work);
	assert.equal(work.sessions, 2);
	assert.deepEqual([...work.repos].sort(), ['tools', 'widget']);
	assert.ok(summary.byGroup.some(r => r.group === 'github.com/me/hobby'));
	const vendor = summary.byVendor[0];
	assert.equal(vendor.vendor, 'Anthropic');
	assert.equal(vendor.sessions, 3);
	assert.deepEqual(vendor.topGroups.map(g => g.name), ['work', 'github.com/me/hobby']);
	assert.ok(Math.abs(vendor.topGroups[0].share - 2 / 3) < 1e-9);
});

test('without rules every repository is its own group, and worktree clones of one remote count once', () => {
	const data = buildVendorOverview([
		session(WIDGET),
		session({ workspacePath: '/home/u/clones/widget-copy', repository: 'https://github.com/acme/widget' }),
	], deps());
	assert.equal(data.hasGroupRules, false);
	const summary = summarizeVendorOverview(data, { days: 30, now: NOW });
	assert.equal(summary.byGroup.length, 1);
	assert.equal(summary.byGroup[0].group, 'github.com/acme/widget');
	assert.deepEqual(summary.byGroup[0].repos, ['widget']);
});

test('a session with no workspace and no remote lands in Unknown, and totals still add up', () => {
	const data = buildVendorOverview([session(WIDGET), session({})], deps());
	const summary = summarizeVendorOverview(data, { days: 30, now: NOW });
	assert.ok(summary.byGroup.some(r => r.group === 'Unknown' && r.sessions === 1));
	assert.equal(summary.byVendor[0].sessions, 2);
	assert.equal(summary.byGroup.reduce((s, r) => s + r.costUsd, 0), summary.byVendor[0].costUsd);
});

test('a session with a remote but no workspace folder is still placed by its remote', () => {
	const resolve = createRepoGroupResolver([], { probes, rules: RULES });
	assert.deepEqual(resolve({ repository: 'git@github.com:acme/widget.git' }), { bucket: 'work', displayName: 'widget', repositoryId: 'github.com/acme/widget', known: true });
	assert.deepEqual(resolve({}), { bucket: 'Unknown', displayName: 'Unknown', known: false });
});

test('lines: unmeasured sessions add no lines and no line cost; a row with none measured is null, never 0', () => {
	const data = buildVendorOverview([
		session({ ...WIDGET, linesAdded: 400, linesRemoved: 100 }),
		session({ ...WIDGET }),
		session({ editor: 'Claude Desktop', ...HOBBY }),
	], deps());
	const summary = summarizeVendorOverview(data, { days: 30, now: NOW });
	const code = summary.bySurface.find(r => r.surface === 'Claude Code');
	const desktop = summary.bySurface.find(r => r.surface === 'Claude Desktop');
	assert.ok(code && desktop);
	assert.equal(code.lines, 500);
	// $1 of the $2 was spent in the measured session: $1 / 500 lines = $2 per 1K lines.
	assert.equal(code.costUsd, 2);
	assert.equal(code.costPer1kLines, 2);
	assert.equal(code.linesGap, null);
	assert.equal(desktop.lines, null);
	assert.equal(desktop.costPer1kLines, null);
	assert.equal(desktop.linesGap, 'not-measured');
	assert.deepEqual(summary.linesMeasuredBy, ['Claude Code']);
	assert.deepEqual(summary.linesNotMeasuredBy, ['Claude Desktop']);
});

test('lines: a measured zero is "no-lines", distinct from not measured', () => {
	const data = buildVendorOverview([session({ ...WIDGET, linesAdded: 0, linesRemoved: 0 })], deps());
	const row = summarizeVendorOverview(data, { days: 30, now: NOW }).byVendor[0];
	assert.equal(row.lines, 0);
	assert.equal(row.costPer1kLines, null);
	assert.equal(row.linesGap, 'no-lines');
});

test('a mixed-vendor session adds cost to both vendors but is counted once, under the vendor with most tokens', () => {
	const data = buildVendorOverview([session({
		editor: 'OpenCode', ...WIDGET, linesAdded: 100, taskCategory: 'Debugging',
		modelUsage: { ...usage('claude-sonnet-4.5', 3_000_000), ...usage('gpt-5', 1_000_000) },
	})], deps());
	const summary = summarizeVendorOverview(data, { days: 30, now: NOW });
	const anthropic = summary.byVendor.find(r => r.vendor === 'Anthropic');
	const openai = summary.byVendor.find(r => r.vendor === 'OpenAI');
	assert.ok(anthropic && openai);
	assert.equal(anthropic.costUsd, 3);
	assert.equal(openai.costUsd, 1);
	assert.equal(anthropic.sessions, 1);
	assert.equal(openai.sessions, 0);
	assert.equal(anthropic.lines, 100);
	assert.equal(openai.lines, null);
	assert.deepEqual(anthropic.topTasks, [{ name: 'Debugging', share: 1 }]);
	assert.deepEqual(openai.topTasks, []);
	assert.ok(Math.abs(anthropic.costShare - 0.75) < 1e-9);
});

test('the window keeps exactly the trailing days, today included; the vendor filter narrows surfaces and groups only', () => {
	const data = buildVendorOverview([
		session({ dayKey: '2026-07-15', ...WIDGET }),
		session({ dayKey: '2026-07-09', ...WIDGET }),
		session({ dayKey: '2026-07-08', editor: 'VS Code', ...HOBBY }),
	], deps());
	const week = summarizeVendorOverview(data, { days: 7, now: NOW });
	assert.equal(week.startKey, '2026-07-09');
	assert.equal(week.endKey, '2026-07-15');
	assert.deepEqual(week.vendors, ['Anthropic']);
	assert.equal(week.byVendor[0].sessions, 2);

	const month = summarizeVendorOverview(data, { days: 30, now: NOW, vendor: 'GitHub Copilot' });
	assert.deepEqual([...month.vendors].sort(), ['Anthropic', 'GitHub Copilot']);
	assert.equal(month.byVendor.length, 2, 'the per-vendor table is never filtered');
	assert.deepEqual(month.bySurface.map(r => r.surface), ['VS Code']);
	assert.deepEqual(month.byGroup.map(r => r.group), ['github.com/me/hobby']);

	// An unknown vendor (no activity in the window) reads as "all vendors".
	assert.equal(summarizeVendorOverview(data, { days: 30, now: NOW, vendor: 'Nobody' }).bySurface.length, 2);
});

test('task mix is by share of sessions, largest first', () => {
	const data = buildVendorOverview([
		session({ ...WIDGET, taskCategory: 'Feature Dev' }),
		session({ ...WIDGET, taskCategory: 'Feature Dev' }),
		session({ ...WIDGET, taskCategory: 'Debugging' }),
		session({ ...WIDGET }),
	], deps());
	const row = summarizeVendorOverview(data, { days: 30, now: NOW }).byVendor[0];
	assert.deepEqual(row.topTasks.map(t => t.name), ['Feature Dev', 'Debugging']);
	assert.ok(Math.abs(row.topTasks[0].share - 2 / 3) < 1e-9);
});

test('toVendorOverviewSessionInput: lines fall back to the edit-scope analysis and absent fields stay absent', () => {
	const input = toVendorOverviewSessionInput({
		interactions: 3, modelUsage: usage('gpt-5', 10), repository: 'acme/widget', workspaceFolderPath: '/w', taskCategory: 'Testing',
		usageAnalysis: { editScope: { linesAdded: 0, linesRemoved: 7 } as never },
	}, '2026-07-10', 'Codex CLI');
	assert.deepEqual(input, {
		dayKey: '2026-07-10', editor: 'Codex CLI', modelUsage: usage('gpt-5', 10), interactions: 3,
		workspacePath: '/w', repository: 'acme/widget', linesAdded: 0, linesRemoved: 7, taskCategory: 'Testing',
	});
	const bare = toVendorOverviewSessionInput({ interactions: 1, modelUsage: {} }, '2026-07-10', 'Cursor');
	assert.deepEqual(Object.keys(bare).sort(), ['dayKey', 'editor', 'interactions', 'modelUsage']);
});

test('buildEfficiencyViewData: the vendor overview is built only when the host gathers it', () => {
	const period = {
		sessions: 0, toolCalls: { total: 0, byTool: {} }, applyUsage: { totalApplies: 0, totalCodeBlocks: 0 },
		modelSwitching: { lowCostRequests: 0, mediumCostRequests: 0, highCostRequests: 0 },
	};
	const inputs = (over: Partial<EfficiencyViewInputs> = {}): EfficiencyViewInputs => ({
		dailyStats: [],
		usage: { last30Days: period, month: period, lastMonth: period, locale: 'en-US' } as unknown as EfficiencyViewInputs['usage'],
		sessionInputs: [],
		now: NOW,
		calculateEstimatedCost,
		prValueInputs: NO_PR_VALUE_INPUTS,
		formatAttributionDate: formatAttributionDateEnUs,
		backendConfigured: false,
		compactNumbers: false,
		isDebugMode: false,
		ttftAvailable: false,
		...over,
	});
	assert.equal('vendorOverview' in buildEfficiencyViewData(inputs()), false);
	const built = buildEfficiencyViewData(inputs({ vendorOverview: { sessions: [session(WIDGET)], probes, rules: RULES } })).vendorOverview;
	assert.ok(built);
	assert.equal(built.windowDays, 84);
	assert.equal(built.hasGroupRules, true);
	assert.deepEqual(built.cells.map(c => [c.vendor, c.group, c.repo, c.costUsd]), [['Anthropic', 'work', 'widget', 1]]);
});
