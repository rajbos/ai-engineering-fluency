import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOpenCodeFamilyTurns } from '../adapters/openCodeFamilyTurns';
import { KiloAdapter } from '../adapters/kiloAdapter';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { KiloDataAccess } from '../kilo';
import { OpenCodeDataAccess } from '../opencode';
import { openCodeFamilyPartEditLines } from '../adapters/openCodeFamilyTurns';
import { EditScopeAccumulator } from '../editScopeFromToolCall';

// One session: two user prompts; the first has two assistant replies (text + tool),
// the second one reply. tokens.total is the total of that single API call (verified against
// real stores), so a turn's tokens are the sum over its assistant messages.
const messages = [
	{ id: 'u1', role: 'user', time: { created: Date.UTC(2026, 0, 1) } },
	{ id: 'a1', role: 'assistant', parentID: 'u1', modelID: 'model-a', tokens: { total: 100, output: 20, reasoning: 5 } },
	{ id: 'a2', role: 'assistant', parentID: 'u1', model: { modelID: 'model-b' }, tokens: { total: 160, output: 10, reasoning: 0 } },
	{ id: 'u2', role: 'user' },
	{ id: 'a3', role: 'assistant', parentID: 'u2', modelID: 'model-b', tokens: { total: 250, output: 30, reasoning: 10 } },
];
const parts: Record<string, any[]> = {
	u1: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }, { type: 'file' }],
	a1: [{ type: 'text', text: 'Hi. ' }, { type: 'tool', tool: 'read', state: { input: { path: 'a.ts' }, output: 'contents' } }],
	a2: [{ type: 'text', text: 'Done.' }, { type: 'tool', tool: 'bash', state: {} }],
	u2: [{ type: 'text', text: 'again' }],
	a3: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: 'Sure.' }],
};
const getParts = async (id: string) => parts[id] ?? [];

function assertExpectedTurns(turns: Awaited<ReturnType<typeof buildOpenCodeFamilyTurns>>): void {
	assert.equal(turns.length, 2);
	const [t1, t2] = turns;
	assert.equal(t1.turnNumber, 1);
	assert.equal(t1.timestamp, '2026-01-01T00:00:00.000Z');
	assert.equal(t1.mode, 'cli');
	assert.equal(t1.userMessage, 'hello\nworld');
	assert.equal(t1.assistantResponse, 'Hi. Done.');
	assert.equal(t1.model, 'model-a');
	assert.deepEqual(t1.toolCalls, [
		{ toolName: 'read', arguments: '{"path":"a.ts"}', result: 'contents' },
		{ toolName: 'bash', arguments: undefined, result: undefined },
	]);
	// Turn 1: per-call totals 100 + 160, output+reasoning 35 -> input 225, output 30, thinking 5.
	assert.equal(t1.inputTokensEstimate, 225);
	assert.equal(t1.outputTokensEstimate, 30);
	assert.equal(t1.thinkingTokensEstimate, 5);
	assert.equal(t2.turnNumber, 2);
	assert.equal(t2.timestamp, null);
	assert.equal(t2.assistantResponse, 'Sure.');
	assert.equal(t2.model, 'model-b');
	// Turn 2: per-call total 250, output+reasoning 40 -> input 210, output 30, thinking 10.
	assert.equal(t2.inputTokensEstimate, 210);
	assert.equal(t2.outputTokensEstimate, 30);
	assert.equal(t2.thinkingTokensEstimate, 10);
}

test('buildOpenCodeFamilyTurns: builds turns with text, tools and per-turn token deltas', async () => {
	assertExpectedTurns(await buildOpenCodeFamilyTurns(messages, getParts));
});

test('buildOpenCodeFamilyTurns: falls back to model.modelID and never lets input go negative', async () => {
	const turns = await buildOpenCodeFamilyTurns([
		{ id: 'u', role: 'user' },
		{ id: 'a', role: 'assistant', parentID: 'u', model: { modelID: 'nested' }, tokens: { output: 50 } },
	], async () => []);
	assert.equal(turns[0].model, 'nested');
	assert.equal(turns[0].inputTokensEstimate, 0);
	assert.equal(turns[0].outputTokensEstimate, 50);
});

test('buildOpenCodeFamilyTurns: no user messages gives no turns', async () => {
	assert.deepEqual(await buildOpenCodeFamilyTurns([{ id: 'a', role: 'assistant' }], getParts), []);
});

function kiloStub(): KiloDataAccess {
	const kilo = new KiloDataAccess(null as any);
	kilo.getKiloMessagesForSession = async () => messages;
	kilo.getKiloPartsForMessage = getParts;
	return kilo;
}

function openCodeStub(): OpenCodeDataAccess {
	const openCode = new OpenCodeDataAccess(null as any);
	openCode.getOpenCodeMessagesForSession = async () => messages;
	openCode.getOpenCodePartsForMessage = getParts;
	return openCode;
}

test('KiloAdapter.buildTurns: builds turns through the shared helper', async () => {
	assertExpectedTurns((await new KiloAdapter(kiloStub()).buildTurns('kilo.db#ses_1')).turns);
});

test('OpenCodeAdapter.buildTurns: builds turns through the shared helper', async () => {
	assertExpectedTurns((await new OpenCodeAdapter(openCodeStub()).buildTurns('opencode.db#ses_1')).turns);
});

const ctx = { modelPricing: {}, toolNameMap: {} };

test('KiloAdapter.analyzeUsage: fills model switching from assistant messages', async () => {
	const analysis = await new KiloAdapter(kiloStub()).analyzeUsage('kilo.db#ses_1', ctx);
	// a2 has no top-level modelID, so it is counted as "unknown".
	assert.deepEqual(analysis.modelSwitching.uniqueModels, ['model-a', 'unknown', 'model-b']);
	assert.equal(analysis.modelSwitching.totalRequests, 3);
	assert.equal(analysis.modelSwitching.switchCount, 2);
	assert.equal(analysis.modeUsage.cli, 2);
	assert.deepEqual(analysis.toolCalls.byTool, { read: 1, bash: 1 });
});

test('OpenCodeAdapter.analyzeUsage: fills model switching from assistant messages', async () => {
	const analysis = await new OpenCodeAdapter(openCodeStub()).analyzeUsage('opencode.db#ses_1', ctx);
	assert.deepEqual(analysis.modelSwitching.uniqueModels, ['model-a', 'unknown', 'model-b']);
	assert.equal(analysis.modelSwitching.totalRequests, 3);
	assert.equal(analysis.modelSwitching.switchCount, 2);
});

test('OpenCodeAdapter.analyzeUsage: leaves model switching empty when there are no assistant messages', async () => {
	const openCode = openCodeStub();
	openCode.getOpenCodeMessagesForSession = async () => [{ id: 'u', role: 'user' }];
	const analysis = await new OpenCodeAdapter(openCode).analyzeUsage('opencode.db#ses_1', ctx);
	assert.equal(analysis.modelSwitching.totalRequests, 0);
	assert.equal(analysis.modelSwitching.modelCount, 0);
});

// Cache fixture: input excludes cache; total = input + output + reasoning + cache.read + cache.write.
const cacheMessages = [
	{ id: 'cu1', role: 'user' },
	{ id: 'ca1', role: 'assistant', parentID: 'cu1', modelID: 'model-c', tokens: { total: 10_000, input: 100, output: 50, reasoning: 0, cache: { read: 9_800, write: 50 } } },
	{ id: 'ca2', role: 'assistant', parentID: 'cu1', modelID: 'model-c', tokens: { total: 10_400, input: 100, output: 50, reasoning: 0, cache: { read: 10_100, write: 150 } } },
];

test('OpenCode/Kilo model usage: inputTokens includes cache reads and writes, cachedReadTokens <= inputTokens', async () => {
	const openCode = new OpenCodeDataAccess(null as any);
	openCode.getOpenCodeMessagesForSession = async () => cacheMessages;
	const kilo = new KiloDataAccess(null as any);
	kilo.getKiloMessagesForSession = async () => cacheMessages;
	for (const usage of [await openCode.getOpenCodeModelUsage('x'), await kilo.getKiloModelUsage('x')]) {
		const u = usage['model-c'];
		assert.equal(u.inputTokens, 100 + 9_800 + 50 + 100 + 10_100 + 150);
		assert.equal(u.outputTokens, 100);
		assert.equal(u.cachedReadTokens, 19_900);
		assert.equal(u.cacheCreationTokens, 200);
		assert.ok((u.cachedReadTokens ?? 0) <= u.inputTokens);
	}
});

test('OpenCode/Kilo session tokens sum the per-call totals instead of taking the last one', async () => {
	const openCode = new OpenCodeDataAccess(null as any);
	openCode.getOpenCodeMessagesForSession = async () => cacheMessages;
	const kilo = new KiloDataAccess(null as any);
	kilo.getKiloMessagesForSession = async () => cacheMessages;
	assert.equal((await openCode.getTokensFromOpenCodeSession('x')).tokens, 20_400);
	assert.equal((await kilo.getTokensFromKiloSession('x')).tokens, 20_400);
});

test('OpenCode/Kilo messages that only report total still yield input = total - output', async () => {
	const messagesNoParts = [
		{ id: 'u', role: 'user' },
		{ id: 'a', role: 'assistant', parentID: 'u', modelID: 'm', tokens: { total: 500, output: 100, reasoning: 20 } },
	];
	const openCode = new OpenCodeDataAccess(null as any);
	openCode.getOpenCodeMessagesForSession = async () => messagesNoParts;
	const usage = await openCode.getOpenCodeModelUsage('x');
	assert.equal(usage['m'].inputTokens, 380);
	assert.equal(usage['m'].outputTokens, 120);
});

// ── Lines changed: measured vs not measured (#2779) ───────────────────────────


test('openCodeFamilyPartEditLines counts completed edit/write parts only', () => {
	const acc = new EditScopeAccumulator();
	const parts = [
		{ type: 'tool', tool: 'edit', state: { status: 'completed', input: { filePath: 'a.ts', oldString: 'a', newString: 'b\nc' } } },
		{ type: 'tool', tool: 'edit', state: { status: 'error', input: { filePath: 'a.ts', oldString: 'a', newString: 'zzz\nzzz\nzzz' } } },
		{ type: 'tool', tool: 'write', state: { status: 'completed', input: { filePath: 'b.ts', content: 'x\ny\nz' } } },
		{ type: 'tool', tool: 'read', state: { status: 'completed', input: { filePath: 'a.ts' } } },
		{ type: 'text', text: 'hi' },
	];
	for (const part of parts) {
		const lines = openCodeFamilyPartEditLines(part);
		if (lines) { acc.addLines(lines); }
	}
	const scope = acc.toEditScope();
	assert.equal(scope.linesAdded, 2 + 3);
	assert.equal(scope.linesRemoved, 1);
	assert.equal(scope.totalEditedFiles, 2);
});
