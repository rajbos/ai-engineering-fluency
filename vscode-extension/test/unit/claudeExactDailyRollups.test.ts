import test, { before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import tokenEstimatorsData from '../../../src/tokenEstimators.json';
import modelPricingData from '../../../src/modelPricing.json';
import toolNamesData from '../../../src/toolNames.json';
import type { ModelPricing, SessionFileCache, TokenEstimator } from '../../../src/types';
import { buildAdapterRegistry, createDataAccessInstances } from '../../../src/adapters';
import { estimateTokensFromText } from '../../../src/tokenEstimation';
import { isMcpTool, extractMcpServerName } from '../../../src/workspaceHelpers';
import { analyzeSessionFile, type SessionAnalyzerDeps } from '../../src/analysis/sessionFileAnalyzer';

/**
 * End to end: a Claude Code session dates every assistant call, so its daily rollups follow each
 * day's own tokens, models and human turns, not the session scaled by each day's token share
 * (which split two turns 99%/1% into three and mixed both days' models into each).
 */
const EXTENSION_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const at = (day: number, hour = 12): string => new Date(2026, 11, day, hour).toISOString();
const YESTERDAY = '2026-12-17';
const TODAY = '2026-12-18';

let scratchDir: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };

before(() => {
	// Not under os.tmpdir(): the shared safe file reader refuses session files there.
	const outDir = path.join(EXTENSION_ROOT, 'out');
	fs.mkdirSync(outDir, { recursive: true });
	scratchDir = fs.mkdtempSync(path.join(outDir, 'claude-exact-daily-'));
	process.env.HOME = scratchDir;
	process.env.USERPROFILE = scratchDir;
	delete process.env.CLAUDE_CONFIG_DIR;
});

after(() => {
	for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const) {
		if (savedEnv[key] === undefined) { delete process.env[key]; } else { process.env[key] = savedEnv[key]; }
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

const base = { sessionId: SESSION_ID, cwd: '/work/demo', isSidechain: false };
const user = (n: number, timestamp: string) => ({ ...base, type: 'user', uuid: `u${n}`, timestamp, message: { role: 'user', content: `turn ${n}` } });
const assistant = (n: number, timestamp: string, model: string, input: number, output: number, cacheRead = 0) => ({
	...base, type: 'assistant', uuid: `a${n}`, requestId: `req_${n}`, timestamp,
	message: { id: `msg_${n}`, role: 'assistant', model, content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead } },
});

async function analyze(events: object[]): Promise<SessionFileCache> {
	const file = path.join(scratchDir, '.claude', 'projects', '-work-demo', `${SESSION_ID}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
	const stat = fs.statSync(file);
	return analyzeSessionFile(buildDeps(), file, stat.mtimeMs, stat.size);
}

test('Claude Code rollups place each day\'s own tokens, models and turns', async () => {
	const session = await analyze([
		user(1, at(17)),
		assistant(1, at(17, 13), 'claude-opus-4-5', 980_000, 10_000, 500_000),
		user(2, at(18)),
		assistant(2, at(18, 13), 'claude-sonnet-4-5', 9_000, 1_000),
	]);
	const rollups = session.dailyRollups!;
	assert.deepEqual(Object.keys(rollups).sort(), [YESTERDAY, TODAY]);
	assert.equal(rollups[YESTERDAY].interactions, 1);
	assert.equal(rollups[TODAY].interactions, 1, 'a token-share split gave the 1% day one turn and the 99% day two');
	assert.deepEqual(Object.keys(rollups[TODAY].modelUsage), ['claude-sonnet-4.5'], 'only the model used that day');
	assert.deepEqual(Object.keys(rollups[YESTERDAY].modelUsage), ['claude-opus-4.5']);
	assert.equal(rollups[TODAY].actualTokens, 10_000);
	assert.equal(rollups[YESTERDAY].actualTokens, 1_490_000, 'input includes cache reads, as the session total does');
	assert.equal(rollups[YESTERDAY].cachedReadTokens, 500_000);
	assert.equal(rollups[TODAY].cachedReadTokens, 0);
});
