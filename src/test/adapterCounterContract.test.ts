/**
 * Cross-adapter counter contract (see `ModelUsage` in types.ts): `inputTokens` includes cache
 * reads and cache creation, so `cachedReadTokens <= inputTokens` for every adapter, and the
 * Usage Analysis mode total of a Claude session equals its `interactions` (human turns only).
 * Fixtures are synthetic.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import type { ModelUsage } from '../types';
import { OpenCodeDataAccess } from '../opencode';
import { KiloDataAccess } from '../kilo';
import { ClaudeCodeDataAccess } from '../claudecode';
import { ClaudeDesktopDataAccess } from '../claudedesktop';
import { ClaudeCodeAdapter } from '../adapters/claudeCodeAdapter';
import { ClaudeDesktopAdapter } from '../adapters/claudeDesktopAdapter';
import { applyCliShutdownMetrics, createCliShutdownAccumulator, getCliShutdownTotals } from '../cliShutdownMetrics';
import { cacheContractViolated } from '../modelEfficiency';

function assertCacheContract(label: string, usage: ModelUsage): void {
	const models = Object.entries(usage);
	assert.ok(models.length > 0, `${label}: fixture produced no model usage`);
	for (const [model, u] of models) {
		assert.ok((u.cachedReadTokens ?? 0) > 0, `${label}/${model}: fixture should carry cache reads`);
		assert.ok((u.cachedReadTokens ?? 0) <= u.inputTokens, `${label}/${model}: cachedReadTokens ${u.cachedReadTokens} > inputTokens ${u.inputTokens}`);
		assert.equal(cacheContractViolated({ inputTokens: u.inputTokens, cachedReadTokens: u.cachedReadTokens ?? 0 }), false);
	}
}

const openCodeFamilyMessages = [
	{ id: 'u1', role: 'user' },
	{ id: 'a1', role: 'assistant', parentID: 'u1', modelID: 'm', tokens: { total: 10_050, input: 100, output: 50, reasoning: 0, cache: { read: 9_900, write: 0 } } },
	{ id: 'a2', role: 'assistant', parentID: 'u1', modelID: 'm', tokens: { total: 10_250, input: 100, output: 50, reasoning: 0, cache: { read: 10_100, write: 0 } } },
];

/** A Claude session: two human prompts, each followed by a tool_use/tool_result round trip. */
function claudeSessionLines(): string[] {
	const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 100 };
	const human = (text: string, ts: string) => ({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
	const toolResult = (id: string, ts: string) => ({
		type: 'user', timestamp: ts,
		message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
	});
	const assistant = (id: string, ts: string, toolId?: string) => ({
		type: 'assistant', timestamp: ts, requestId: `req-${id}`,
		message: { id: `msg-${id}`, role: 'assistant', model: 'claude-sonnet-4-5', usage, stop_reason: toolId ? 'tool_use' : 'end_turn',
			content: toolId ? [{ type: 'tool_use', id: toolId, name: 'Read', input: {} }] : [{ type: 'text', text: 'done' }] },
	});
	return [
		human('first prompt', '2026-01-01T00:00:00.000Z'),
		assistant('1', '2026-01-01T00:00:01.000Z', 't1'),
		toolResult('t1', '2026-01-01T00:00:02.000Z'),
		assistant('2', '2026-01-01T00:00:03.000Z', 't2'),
		toolResult('t2', '2026-01-01T00:00:04.000Z'),
		assistant('3', '2026-01-01T00:00:05.000Z'),
		// A harness-injected wrapper is not a human turn either.
		{ type: 'user', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: '<system-reminder>note</system-reminder>' } },
		human('second prompt', '2026-01-01T00:00:07.000Z'),
		assistant('4', '2026-01-01T00:00:08.000Z'),
	].map(e => JSON.stringify(e));
}

/**
 * Writes the session under a throwaway CLAUDE_CONFIG_DIR/projects so the adapters accept the path.
 * It lives next to the compiled tests, not in the OS temp dir: session reads refuse temp paths.
 */
async function withTempSession<T>(lines: string[], fn: (file: string) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(__dirname, 'counter-contract-'));
	const projectDir = path.join(dir, 'projects', 'proj');
	fs.mkdirSync(projectDir, { recursive: true });
	const file = path.join(projectDir, 'session.jsonl');
	fs.writeFileSync(file, lines.join('\n') + '\n');
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = dir;
	try { return await fn(file); }
	finally {
		if (previous === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = previous; }
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test('cache contract: OpenCode and Kilo report cache reads inside inputTokens', async () => {
	const openCode = new OpenCodeDataAccess(null as never);
	openCode.getOpenCodeMessagesForSession = async () => openCodeFamilyMessages;
	assertCacheContract('opencode', await openCode.getOpenCodeModelUsage('x'));
	const kilo = new KiloDataAccess(null as never);
	kilo.getKiloMessagesForSession = async () => openCodeFamilyMessages;
	assertCacheContract('kilo', await kilo.getKiloModelUsage('x'));
});

test('cache contract: Claude Code and Claude Desktop report cache reads inside inputTokens', async () => {
	await withTempSession(claudeSessionLines(), async file => {
		assertCacheContract('claudecode', await new ClaudeCodeDataAccess().getClaudeCodeModelUsage(file));
		assertCacheContract('claudedesktop', await new ClaudeDesktopDataAccess(() => []).getDesktopSessionModelUsage(file));
	});
});

test('cache contract: Copilot CLI shutdown metrics keep cache reads a subset of input', () => {
	const acc = createCliShutdownAccumulator();
	applyCliShutdownMetrics(acc, { 'model-x': { usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 50 } } });
	assertCacheContract('copilot-cli', getCliShutdownTotals(acc));
});

function modeTotal(m: Record<string, number | undefined>): number {
	return Object.values(m).reduce<number>((sum, v) => sum + (v ?? 0), 0);
}

test('Claude Code: interaction-mode total equals interactions even with tool results and injected wrappers', async () => {
	await withTempSession(claudeSessionLines(), async file => {
		const access = new ClaudeCodeDataAccess();
		const adapter = new ClaudeCodeAdapter(access);
		const interactions = await adapter.countInteractions(file);
		const analysis = await adapter.analyzeUsage(file, { modelPricing: {}, toolNameMap: {} } as never);
		assert.equal(interactions, 2);
		assert.equal(modeTotal(analysis.modeUsage as never), interactions);
	});
});

test('Claude Desktop: interaction-mode total equals interactions even with tool results and injected wrappers', async () => {
	await withTempSession(claudeSessionLines(), async file => {
		const access = new ClaudeDesktopDataAccess(() => []);
		const adapter = new ClaudeDesktopAdapter(access, () => false, () => '', () => 0);
		const interactions = await adapter.countInteractions(file);
		const analysis = await adapter.analyzeUsage(file, { modelPricing: {}, toolNameMap: {} } as never);
		assert.equal(interactions, 2);
		assert.equal(modeTotal(analysis.modeUsage as never), interactions);
	});
});
