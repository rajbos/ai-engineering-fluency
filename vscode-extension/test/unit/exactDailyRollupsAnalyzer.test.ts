import test, { before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import tokenEstimatorsData from '../../../src/tokenEstimators.json';
import modelPricingData from '../../../src/modelPricing.json';
import toolNamesData from '../../../src/toolNames.json';
import type { ModelPricing, SessionFileCache, TokenEstimator } from '../../../src/types';
import { buildAdapterRegistry, createDataAccessInstances } from '../../../src/adapters';
import { estimateTokensFromText } from '../../../src/tokenEstimation';
import { isMcpTool, extractMcpServerName } from '../../../src/workspaceHelpers';
import { aggregatePeriodStats, type UtcDateRanges } from '../../../src/statsHelpers';
import { analyzeSessionFile, type SessionAnalyzerDeps } from '../../src/analysis/sessionFileAnalyzer';

/**
 * End to end: a Copilot CLI session whose `session.usage_record` events put 9M tokens on one day
 * and 1M on the next must have its daily rollups (and so the period totals) follow those records,
 * not the 1-turn / 2-turn split of its user messages.
 */
const EXTENSION_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const at = (day: number, hour = 12): string => new Date(2026, 11, day, hour).toISOString();
const YESTERDAY = '2026-12-17';
const TODAY = '2026-12-18';

let scratchDir: string;
const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

before(() => {
	scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-daily-rollups-'));
	// Keep the analyzer from reading the developer's real ~/.copilot billing store and OTel export.
	process.env.HOME = scratchDir;
	process.env.USERPROFILE = scratchDir;
});

after(() => {
	for (const key of ['HOME', 'USERPROFILE'] as const) {
		if (savedHome[key] === undefined) { delete process.env[key]; } else { process.env[key] = savedHome[key]; }
	}
	if (scratchDir) { fs.rmSync(scratchDir, { recursive: true, force: true }); }
});

function buildDeps(): SessionAnalyzerDeps {
	const tokenEstimators = tokenEstimatorsData.estimators as Record<string, TokenEstimator>;
	const toolNameMap = toolNamesData as { [key: string]: string };
	const extensionUri = { fsPath: EXTENSION_ROOT, path: EXTENSION_ROOT, scheme: 'file' };
	return {
		warn: () => undefined,
		tokenEstimators,
		modelPricing: modelPricingData.pricing as { [key: string]: ModelPricing },
		toolNameMap,
		ecosystems: buildAdapterRegistry({
			...createDataAccessInstances(extensionUri),
			estimateTokens: (text, model) => estimateTokensFromText(text, model ?? 'gpt-4', tokenEstimators),
			isMcpTool: (tool) => isMcpTool(tool),
			extractMcpServerName: (tool) => extractMcpServerName(tool, toolNameMap),
		}),
	};
}

const userMessage = (timestamp: string, content: string) => ({ type: 'user.message', timestamp, data: { content } });
const usageRecord = (usageId: string, timestamp: string, inputTokens: number, outputTokens: number, totalNanoAiu: number) => ({
	type: 'session.usage_record',
	timestamp,
	data: { usage: { model: 'claude-opus-5.5', inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { usageId }, copilotUsage: { totalNanoAiu } } },
});

function writeSession(events: object[]): string {
	const file = path.join(scratchDir, '.copilot', 'session-state', SESSION_ID, 'events.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
	return file;
}

async function analyze(events: object[]): Promise<SessionFileCache> {
	const file = writeSession(events);
	const stat = fs.statSync(file);
	return analyzeSessionFile(buildDeps(), file, stat.mtimeMs, stat.size);
}

function todayRanges(): UtcDateRanges {
	return {
		todayUtcKey: TODAY,
		monthUtcStartKey: '2026-12-01',
		lastMonthUtcStartKey: '2026-11-01',
		lastMonthUtcEndKey: '2026-11-30',
		last30DaysUtcStartKey: '2026-11-18',
		last30DaysStartMs: Date.UTC(2026, 10, 18),
		lastMonthStartMs: Date.UTC(2026, 10, 1),
	};
}

test('usage records place tokens, model usage and exact cost on the day they were used; turns stay per day', async () => {
	const session = await analyze([
		userMessage(at(17), 'refactor everything'),
		usageRecord('a', at(17, 13), 8_800_000, 200_000, 9_000_000_000),
		userMessage(at(18), 'fix a typo'),
		usageRecord('b', at(18, 13), 950_000, 50_000, 1_000_000_000),
		userMessage(at(18, 15), 'thanks'),
	]);
	const rollups = session.dailyRollups!;
	assert.deepEqual(Object.keys(rollups).sort(), [YESTERDAY, TODAY]);
	// Turn-weighted, yesterday would carry 1/3 of 10M; the records say 9M.
	assert.equal(rollups[YESTERDAY].actualTokens, 9_000_000);
	assert.equal(rollups[TODAY].actualTokens, 1_000_000);
	assert.equal(rollups[YESTERDAY].modelUsage['claude-opus-5.5'].inputTokens, 8_800_000);
	assert.equal(rollups[TODAY].modelUsage['claude-opus-5.5'].outputTokens, 50_000);
	assert.equal(rollups[YESTERDAY].interactions, 1);
	assert.equal(rollups[TODAY].interactions, 2);
	assert.ok(Math.abs(rollups[YESTERDAY].copilotExactCostDollars! - 0.09) < 1e-12);
	assert.ok(Math.abs(rollups[TODAY].copilotExactCostDollars! - 0.01) < 1e-12);

	const periods = aggregatePeriodStats([{ editorType: 'Copilot CLI', sessionData: session, mtime: Date.UTC(2026, 11, 18, 12) }], todayRanges());
	assert.equal(periods.todayStats.tokens, 1_000_000, 'today carries only today\'s tokens');
	assert.equal(periods.monthStats.tokens, 10_000_000);
	assert.ok(Math.abs(periods.todayStats.exactCopilotCostDollars - 0.01) < 1e-12);
});

test('without usage records the rollups keep the turn-weighted split', async () => {
	const session = await analyze([
		userMessage(at(17), 'one'),
		{ type: 'assistant.message', timestamp: at(17), data: { content: 'a reply' } },
		userMessage(at(18), 'two'),
		{ type: 'assistant.message', timestamp: at(18), data: { content: 'another reply' } },
		userMessage(at(18, 15), 'three'),
	]);
	const rollups = session.dailyRollups!;
	assert.equal(rollups[YESTERDAY].interactions, 1);
	assert.equal(rollups[TODAY].interactions, 2);
	assert.equal(rollups[TODAY].tokens, Math.round(session.tokens * 2 / 3));
});

test('user messages without timestamps: the records still place the exact cost, and the turns are spread by token share', async () => {
	const undated = (content: string) => ({ type: 'user.message', data: { content } });
	const session = await analyze([
		undated('refactor everything'),
		usageRecord('a', at(17, 13), 8_800_000, 200_000, 9_000_000_000),
		undated('fix a typo'),
		usageRecord('b', at(18, 13), 950_000, 50_000, 1_000_000_000),
		undated('thanks'),
	]);
	const rollups = session.dailyRollups!;
	assert.deepEqual(Object.keys(rollups).sort(), [YESTERDAY, TODAY]);
	assert.ok(Math.abs(rollups[YESTERDAY].copilotExactCostDollars! - 0.09) < 1e-12, 'the session-level billing, not a sum over empty turn rollups');
	assert.ok(Math.abs(rollups[TODAY].copilotExactCostDollars! - 0.01) < 1e-12);
	assert.equal(rollups[YESTERDAY].interactions + rollups[TODAY].interactions, 3, 'whole turns that add up to the session\'s three');
	assert.equal(rollups[YESTERDAY].interactions, 3, '3 x 0.9 = 2.7 rounds up; 3 x 0.1 = 0.3 gets none');
});
