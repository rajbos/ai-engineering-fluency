import test, { type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { calculateEstimatedCost } from '../../../src/tokenEstimation';
import modelPricingData from '../../../src/modelPricing.json';
import type { ModelPricing } from '../../../src/types';
import { aggregateIntoPeriod, createEmptyPeriodStats, type SessionData } from '../analysis';
import { calculateDetailedStats } from '../helpers';
import { disableCache } from '../cliCache';

const modelPricing = modelPricingData.pricing as Record<string, ModelPricing>;

// HOME/USERPROFILE point at a scratch dir, so the developer's own Copilot quota readings are not added to the costs.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-groups-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
test.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

function recentSessionRoot(t: TestContext): string {
	// The size-guarded session reader refuses os.tmpdir().
	const root = fs.mkdtempSync(path.join(__dirname, 'billing-groups-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

function useClaudeConfig(t: TestContext, root: string): void {
	const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = path.join(root, '.claude');
	t.after(() => {
		if (previousClaudeConfigDir === undefined) { delete process.env.CLAUDE_CONFIG_DIR; }
		else { process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir; }
	});
}

function writeVsCodeSession(root: string, id: string): string {
	const file = path.join(root, 'workspaceStorage', 'synthetic', 'chatSessions', `${id}.json`);
	const now = new Date();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ requests: [{
		requestId: 'r1', timestamp: now.getTime(), modelId: 'copilot/gpt-4o',
		message: { text: 'Write a test', parts: [{ text: 'Write a test' }] },
		response: [], result: { promptTokens: 100, outputTokens: 20 },
	}] }));
	fs.utimesSync(file, now, now);
	return file;
}

function writeClaudeCodeSession(root: string, id: string, model = 'claude-sonnet-4.5'): string {
	const file = path.join(root, '.claude', 'projects', '-work-demo', `${id}.jsonl`);
	const now = new Date().toISOString();
	const events = [
		{ type: 'user', sessionId: id, cwd: '/work/demo', timestamp: now, isSidechain: false, message: { role: 'user', content: 'Add a README' } },
		{ type: 'assistant', sessionId: id, cwd: '/work/demo', timestamp: now, isSidechain: false, requestId: 'req_1', message: { id: 'msg_1', role: 'assistant', model, content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 100, output_tokens: 20 } } },
	];
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
	const nowDate = new Date();
	fs.utimesSync(file, nowDate, nowDate);
	return file;
}

test('aggregateIntoPeriod tracks scaled per-editor model usage without mutating the session', () => {
	const data: SessionData = {
		file: 'session.jsonl', tokens: 120, thinkingTokens: 0, actualTokens: 0, interactions: 1,
		modelUsage: { 'gpt-4o': { inputTokens: 100, outputTokens: 20, sessions: 0 } },
		copilotNanoAiu: 0, lastModified: new Date(), editorSource: 'VS Code', dailyFractions: {},
	};
	const originalUsage = structuredClone(data.modelUsage);
	const period = createEmptyPeriodStats();

	aggregateIntoPeriod(period, data, 0.25);
	assert.equal(period.editorModelUsage?.['VS Code']['gpt-4o'].inputTokens, 25);
	assert.equal(period.editorModelUsage?.['VS Code']['gpt-4o'].outputTokens, 5);
	aggregateIntoPeriod(period, data, 0.75);
	assert.equal(period.editorModelUsage?.['VS Code']['gpt-4o'].inputTokens, 100);
	assert.equal(period.editorModelUsage?.['VS Code']['gpt-4o'].outputTokens, 20);
	assert.deepEqual(data.modelUsage, originalUsage);
});

test('calculateDetailedStats populates billing-group costs for Copilot and provider sessions', async t => {
	disableCache();
	const root = recentSessionRoot(t);
	useClaudeConfig(t, root);
	const files = [
		writeVsCodeSession(root, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
		writeClaudeCodeSession(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
	];

	const stats = await calculateDetailedStats(files);
	const editorModelUsage = stats.month.editorModelUsage ?? {};
	const claudeEditor = Object.keys(editorModelUsage).find(editor => editor.startsWith('Claude'));
	assert.ok(claudeEditor, `the Claude Code session must retain its editor attribution; editors: ${Object.keys(editorModelUsage).join(', ')}; sessions: ${stats.month.sessions}`);
	assert.ok(editorModelUsage['VS Code'], 'the VS Code session must retain its editor attribution');
	const billingGroupCosts = stats.month.billingGroupCosts;
	assert.ok(billingGroupCosts);
	assert.ok((billingGroupCosts['GitHub Copilot'] ?? 0) > 0);
	assert.ok((billingGroupCosts.Anthropic ?? 0) > 0);

	const expectedCopilot = calculateEstimatedCost(editorModelUsage['VS Code'], modelPricing, 'copilot');
	const expectedAnthropic = calculateEstimatedCost(editorModelUsage[claudeEditor], modelPricing, 'provider');
	assert.ok(Math.abs(billingGroupCosts['GitHub Copilot'] - expectedCopilot) < 1e-12);
	assert.ok(Math.abs(billingGroupCosts.Anthropic - expectedAnthropic) < 1e-12);
});

test('calculateDetailedStats does not invent Copilot charges for direct-provider sessions', async t => {
	disableCache();
	const root = recentSessionRoot(t);
	useClaudeConfig(t, root);
	const stats = await calculateDetailedStats([
		writeClaudeCodeSession(root, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
	]);

	assert.equal(stats.month.estimatedCostCopilot, 0);
	assert.equal(stats.month.billingGroupCosts?.['GitHub Copilot'], undefined);
	assert.ok((stats.month.billingGroupCosts?.Anthropic ?? 0) > 0);
});

test('calculateDetailedStats counts the tokens of a model without a price, and nothing when all are priced', async t => {
	disableCache();
	const root = recentSessionRoot(t);
	useClaudeConfig(t, root);
	const priced = writeClaudeCodeSession(root, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
	assert.equal((await calculateDetailedStats([priced, writeVsCodeSession(root, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')])).month.unpricedTokens, undefined);

	const stats = await calculateDetailedStats([priced, writeClaudeCodeSession(root, 'ffffffff-ffff-4fff-8fff-ffffffffffff', 'claude-unlisted-99')]);
	assert.deepEqual(stats.month.unpricedTokens, { copilot: 0, other: 120 });
	assert.deepEqual(stats.today.unpricedTokens, { copilot: 0, other: 120 });
});
