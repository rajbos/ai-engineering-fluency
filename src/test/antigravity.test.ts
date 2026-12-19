import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { AntigravityDataAccess, parseAntigravitySystemMessage } from '../antigravity';
import { AntigravityAdapter } from '../adapters/antigravityAdapter';
import { getEditorTypeFromPath } from '../workspaceHelpers';
import type { UsageAnalysisAdapterContext } from '../ecosystemAdapter';
import { attachEstimatedTurnCosts, calculateEstimatedCost } from '../tokenEstimation';
import { getModelDisplayName, getModelLookupCandidates } from '../webview/shared/modelUtils';
import { computeSessionTotalTokens, reconcileModelUsageToActualTokens } from '../statsHelpers';
import { getModelEnvironmentalScale } from '../environmentalImpact';
import type { ModelPricing } from '../types';
import modelPricingData from '../modelPricing.json';

const PRICING = (modelPricingData as unknown as { pricing: Record<string, ModelPricing> }).pricing;

// Synthetic fixtures only; no real session data.
const PARENT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const LEGACY = '33333333-3333-4333-8333-333333333333';

const CTX = { modelPricing: {} } as unknown as UsageAnalysisAdapterContext;

function sysMessage(step: number, sender: string, content: string): object {
	return {
		step_index: step, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: `2026-12-19T14:4${step % 10}:00Z`,
		content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n'
			+ `[Message] timestamp=2026-12-19T14:40:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}</SYSTEM_MESSAGE>`,
	};
}

function planner(step: number, extra: object): object {
	return { step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: `2026-12-19T14:1${step % 10}:00Z`, ...extra };
}

function userInput(step: number, text: string): object {
	return {
		step_index: step, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: `2026-12-19T14:1${step % 10}:00Z`,
		content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>`,
	};
}

/** Builds `<tmp>/.gemini/<product>/brain/` with the given transcripts and returns paths plus cleanup. */
function makeBrain(product: 'antigravity' | 'antigravity-cli', sessions: Record<string, object[]>): {
	brainDir: string; transcript: (id: string) => string; cleanup: () => void;
} {
	const root = fs.mkdtempSync(path.join(process.cwd(), 'antigravity-test-')); // not the OS temp dir: the reader refuses it
	const brainDir = path.join(root, '.gemini', product, 'brain');
	const transcript = (id: string) => path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
	for (const [id, entries] of Object.entries(sessions)) {
		fs.mkdirSync(path.dirname(transcript(id)), { recursive: true });
		fs.writeFileSync(transcript(id), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
	}
	return { brainDir, transcript, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const parentEntries = [
	userInput(0, 'check the repo'),
	planner(1, { model: 'gemini-helium-high', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 100, content: 'Looking.', tool_calls: [{ name: 'start_subagent' }] }),
	sysMessage(2, `${PARENT}/task-1`, 'Task finished'),
	planner(3, { model: 'gemini-helium-high', input_tokens: 200, cache_read_tokens: 1000, output_tokens: 50 }),
	sysMessage(4, CHILD, 'Done. Fixed the typo.'),
	userInput(5, 'thanks, now summarize'),
	planner(6, { model: 'gemini-helium-low', input_tokens: 300, cache_read_tokens: 1200, output_tokens: 80, content: 'Summary.' }),
];

const childEntries = [
	sysMessage(0, PARENT, 'Fix the duplicated-path typo in .gitignore.'),
	planner(1, { model: 'gemini-helium-high', input_tokens: 500, cache_read_tokens: 0, output_tokens: 40, thinking: 'reading the file' }),
	sysMessage(2, `${CHILD}/task-3`, 'Task finished with result: ok'),
	planner(3, { model: 'gemini-helium-high', input_tokens: 100, cache_read_tokens: 500, output_tokens: 30, content: 'Done.' }),
	sysMessage(4, 'system', 'The subagent encountered an error'),
	sysMessage(5, PARENT, 'Also check the rest of the file.'),
	planner(6, { model: 'gemini-helium-high', input_tokens: 50, cache_read_tokens: 600, output_tokens: 20 }),
];

// A legacy session resumed after an Antigravity upgrade: the first turn has no counts.
const mixedEntries = [
	userInput(0, 'hello there'),
	planner(1, { content: 'Hi! How can I help?', thinking: 'greeting' }),
	userInput(2, 'now do it'),
	planner(3, { model: 'gemini-helium-high', input_tokens: 400, cache_read_tokens: 600, output_tokens: 70, content: 'Done.' }),
];

const legacyEntries = [
	userInput(0, 'hello there'),
	planner(1, { content: 'Hi! How can I help?', thinking: 'greeting' }),
];

const countChars = (text: string) => text.length;

test('parseAntigravitySystemMessage: reads sender and strips the closing tag', () => {
	const entry = sysMessage(0, `${PARENT}/task-9`, 'line one\nline two') as { content: string };
	assert.deepEqual(parseAntigravitySystemMessage(entry.content), { sender: `${PARENT}/task-9`, text: 'line one\nline two' });
	assert.equal(parseAntigravitySystemMessage('no header here'), undefined);
});

test('reported counts: totals include cache reads and are marked actual', async () => {
	const brain = makeBrain('antigravity', { [PARENT]: parentEntries });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(PARENT);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		// (1000+0+100) + (200+1000+50) + (300+1200+80)
		assert.equal(tokens.tokens, 3930);
		assert.equal(tokens.actual, true);

		const usage = await da.getAntigravityModelUsage(file);
		assert.deepEqual(usage['gemini-helium-high'], { inputTokens: 2200, outputTokens: 150, cachedReadTokens: 1000, sessions: 0 });
		assert.deepEqual(usage['gemini-helium-low'], { inputTokens: 1500, outputTokens: 80, cachedReadTokens: 1200, sessions: 0 });

		const adapter = new AntigravityAdapter(da, countChars);
		assert.deepEqual(await adapter.getTokens(file), { tokens: 3930, thinkingTokens: 0, actualTokens: 3930 });
	} finally { brain.cleanup(); }
});

test('parent session: only the user inputs are interactions, not subagent or task messages', async () => {
	const brain = makeBrain('antigravity', { [PARENT]: parentEntries });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(PARENT);
		assert.equal(await da.countAntigravityInteractions(file), 2);

		const { turns, actualTokens } = await da.buildAntigravityTurns(file);
		assert.equal(turns.length, 2);
		assert.equal(turns[0].userMessage, 'check the repo');
		assert.equal(turns[0].model, 'gemini-helium-high');
		assert.equal(turns[0].inputTokensEstimate, 1000 + 200 + 1000);
		assert.equal(turns[0].outputTokensEstimate, 150);
		assert.equal(turns[1].model, 'gemini-helium-low');
		assert.equal(actualTokens, 3930);
		assert.deepEqual(turns[0].actualUsage, { promptTokens: 2200, completionTokens: 150 });
		assert.deepEqual(turns[0].modelUsage, { 'gemini-helium-high': { inputTokens: 2200, outputTokens: 150, cachedReadTokens: 1000, sessions: 0 } });

		const meta = await da.getAntigravitySessionMeta(file);
		assert.equal(meta.title, 'check the repo');

		const analysis = await new AntigravityAdapter(da).analyzeUsage(file, CTX);
		assert.equal(analysis.modeUsage.cli, 2);
		assert.deepEqual(analysis.modelSwitching.uniqueModels, ['gemini-helium-high', 'gemini-helium-low']);
		assert.equal(analysis.modelSwitching.switchCount, 1);
	} finally { brain.cleanup(); }
});

test('subagent session: parent messages are its prompts; role and workspace come from the parent', async () => {
	const brain = makeBrain('antigravity', { [PARENT]: parentEntries, [CHILD]: childEntries });
	try {
		const workspace = path.join(os.tmpdir(), 'some-repo');
		const descriptorDir = path.join(brain.brainDir, PARENT, '.system_generated', 'subagents');
		fs.mkdirSync(descriptorDir, { recursive: true });
		fs.writeFileSync(path.join(descriptorDir, `${CHILD}.json`), JSON.stringify({
			conversationId: CHILD, subagentDescriptor: { typeName: 'self', role: 'Gitignore Fixer' },
			state: 'SUBAGENT_STATE_ALIVE', spawnStepIndex: 1, workspaceUris: [pathToFileURL(workspace).href],
		}));

		const da = new AntigravityDataAccess();
		const file = brain.transcript(CHILD);
		const session = await da.readAntigravitySession(file);
		assert.equal(session.parentSessionId, PARENT);
		// Two parent messages; the task notification and the `system` error are not prompts.
		assert.equal(await da.countAntigravityInteractions(file), 2);

		const meta = await da.getAntigravitySessionMeta(file);
		assert.equal(meta.title, 'Gitignore Fixer');
		assert.equal(meta.workspacePath, workspace);
		assert.equal(meta.firstInteraction, '2026-12-19T14:40:00Z');

		const { turns } = await da.buildAntigravityTurns(file);
		assert.equal(turns.length, 2);
		assert.equal(turns[0].userMessage, 'Fix the duplicated-path typo in .gitignore.');
		assert.equal(turns[0].inputTokensEstimate, 500 + 100 + 500);
		assert.equal(turns[1].userMessage, 'Also check the rest of the file.');

		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		assert.equal(tokens.tokens, 540 + 630 + 670);
		// Recorded output carries no separate thinking count: none is estimated on top.
		assert.equal(tokens.thinkingTokens, 0);
		const usage = Object.values(await da.getAntigravityModelUsage(file));
		const input = usage.reduce((sum, u) => sum + u.inputTokens, 0);
		const output = usage.reduce((sum, u) => sum + u.outputTokens, 0);
		assert.equal(computeSessionTotalTokens(input, output, tokens.thinkingTokens), tokens.tokens, 'summary total equals the recorded total');
	} finally { brain.cleanup(); }
});

test('subagent without a parent descriptor falls back to its first prompt as title', async () => {
	const brain = makeBrain('antigravity', { [CHILD]: childEntries });
	try {
		const meta = await new AntigravityDataAccess().getAntigravitySessionMeta(brain.transcript(CHILD));
		assert.equal(meta.title, 'Fix the duplicated-path typo in .gitignore.');
		assert.equal(meta.workspacePath, undefined);
	} finally { brain.cleanup(); }
});

test('legacy transcript without counts: estimates from text, no model usage, not actual', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: legacyEntries });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(LEGACY);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		assert.equal(tokens.actual, false);
		assert.equal(tokens.tokens, 'hello there'.length + 'Hi! How can I help?'.length + 'greeting'.length);
		assert.deepEqual(await da.getAntigravityModelUsage(file), {});
		assert.equal((await new AntigravityAdapter(da, countChars).getTokens(file)).actualTokens, 0);
		const { turns, actualTokens } = await da.buildAntigravityTurns(file);
		assert.equal(turns.length, 1);
		assert.equal(turns[0].model, null);
		assert.equal(actualTokens, undefined);
	} finally { brain.cleanup(); }
});

test('Antigravity CLI folder: recognised, discovered and labelled Antigravity', async () => {
	const cli = makeBrain('antigravity-cli', { [PARENT]: parentEntries });
	const ide = makeBrain('antigravity', { [LEGACY]: legacyEntries });
	try {
		class TestAccess extends AntigravityDataAccess {
			getAntigravityBrainDirs(): string[] { return [ide.brainDir, cli.brainDir]; }
		}
		const da = new TestAccess();
		const cliFile = cli.transcript(PARENT);
		assert.equal(da.isAntigravitySessionFile(cliFile), true);
		assert.equal(da.getSessionIdFromPath(cliFile), PARENT);
		assert.equal(da.getBrainDirForSession(cliFile), cli.brainDir);
		assert.equal(getEditorTypeFromPath(cliFile), 'Antigravity');

		const files = await da.getAntigravitySessionFiles();
		assert.deepEqual(files.sort(), [ide.transcript(LEGACY), cliFile].sort());
	} finally { cli.cleanup(); ide.cleanup(); }
});

test('isAntigravitySessionFile rejects lookalike paths', () => {
	const da = new AntigravityDataAccess();
	assert.equal(da.isAntigravitySessionFile('/home/u/.gemini/antigravity-other/brain/x/transcript.jsonl'), false);
	assert.equal(da.isAntigravitySessionFile('/home/u/.gemini/tmp/brain/x/transcript.jsonl'), false);
});

test('mixed transcript: unrecorded calls keep their estimate and the session is not marked actual', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: mixedEntries });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(LEGACY);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		// Turn 1 estimated (prompt + reply + thinking); turn 2 reported (prompt is inside input_tokens).
		assert.equal(tokens.tokens, 'hello there'.length + 'Hi! How can I help?'.length + 'greeting'.length + 1070);
		assert.equal(tokens.actual, false);
		assert.equal((await new AntigravityAdapter(da, countChars).getTokens(file)).actualTokens, 0);

		const { turns, actualTokens } = await da.buildAntigravityTurns(file);
		assert.equal(actualTokens, undefined);
		assert.equal(turns[0].actualUsage, undefined);
		assert.deepEqual(turns[1].actualUsage, { promptTokens: 1000, completionTokens: 70 });

		// The estimated part sits under `unknown`, so the per-model sum is the session total and
		// the analyzer's reconciliation leaves the recorded model's counts untouched.
		const usage = await new AntigravityAdapter(da, countChars).getModelUsage(file);
		assert.deepEqual(usage['gemini-helium-high'], { inputTokens: 1000, outputTokens: 70, cachedReadTokens: 600, sessions: 0 });
		assert.deepEqual(usage['unknown'], {
			inputTokens: 'hello there'.length, outputTokens: 'Hi! How can I help?'.length + 'greeting'.length,
			thinkingTokens: 'greeting'.length, sessions: 0,
		});
		assert.deepEqual(reconcileModelUsageToActualTokens(usage, tokens.tokens), usage);

		// Usage Analysis summary = input + output + session thinkingTokens: thinking is already
		// inside the unknown output, so it must not be added again.
		assert.equal(tokens.thinkingTokens, 0);
		const input = Object.values(usage).reduce((sum, u) => sum + u.inputTokens, 0);
		const output = Object.values(usage).reduce((sum, u) => sum + u.outputTokens, 0);
		assert.equal(computeSessionTotalTokens(input, output, tokens.thinkingTokens), tokens.tokens);
	} finally { brain.cleanup(); }
});

test('unanswered final prompt in a recorded session: adds nothing and the session stays actual', async () => {
	const brain = makeBrain('antigravity', { [PARENT]: [...parentEntries, userInput(7, 'one more thing')] });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(PARENT);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		assert.equal(tokens.tokens, 3930);
		assert.equal(tokens.actual, true);
		const { turns, actualTokens } = await da.buildAntigravityTurns(file);
		assert.equal(turns.length, 3);
		assert.equal(turns[2].actualUsage, undefined);
		assert.equal(actualTokens, 3930);
		assert.equal(Object.hasOwn(await new AntigravityAdapter(da, countChars).getModelUsage(file), 'unknown'), false);
	} finally { brain.cleanup(); }
});

test('legacy session: an unanswered prompt is still estimated, as before', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: [...legacyEntries, userInput(2, 'are you there')] });
	try {
		const tokens = await new AntigravityDataAccess().estimateTokensFromAntigravitySession(brain.transcript(LEGACY), countChars);
		assert.equal(tokens.tokens, 'hello there'.length + 'Hi! How can I help?'.length + 'greeting'.length + 'are you there'.length);
		assert.equal(tokens.actual, false);
	} finally { brain.cleanup(); }
});

test('turn costs: priced per model with cache reads, and effort variants resolve to base pricing', async () => {
	const brain = makeBrain('antigravity', { [PARENT]: [
		userInput(0, 'go'),
		planner(1, { model: 'gemini-helium-high', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 100 }),
		planner(2, { model: 'gemini-helium-low', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 }),
	] });
	try {
		const da = new AntigravityDataAccess();
		const { turns } = await da.buildAntigravityTurns(brain.transcript(PARENT));
		attachEstimatedTurnCosts(turns, PRICING, 'provider');
		const sessionCost = calculateEstimatedCost(await da.getAntigravityModelUsage(brain.transcript(PARENT)), PRICING, 'provider');
		assert.ok(sessionCost > 0, 'helium effort variants must resolve to a price');
		assert.ok(Math.abs((turns[0].estimatedCost ?? 0) - sessionCost) < 1e-12, 'turn cost equals the cache-aware per-model cost');
		// Pricing every input token at the uncached rate would cost more.
		const uncached = calculateEstimatedCost({ 'gemini-helium': { inputTokens: 10500, outputTokens: 150, sessions: 0 } }, PRICING, 'provider');
		assert.ok((turns[0].estimatedCost ?? 0) < uncached);
	} finally { brain.cleanup(); }
});

test('effort suffix: pricing fallback is tried last and display keeps the effort', () => {
	assert.deepEqual(getModelLookupCandidates('gemini-helium-high'), ['gemini-helium-high', 'gemini-helium']);
	assert.deepEqual(getModelLookupCandidates('claude-opus-4-8'), ['claude-opus-4-8', 'claude-opus-4.8']);
	const names = { 'gemini-helium': 'Gemini Helium', 'some-model-high': 'Some Model High' };
	assert.equal(getModelDisplayName('gemini-helium-high', names), 'Gemini Helium (High)');
	assert.equal(getModelDisplayName('gemini-helium-low', names), 'Gemini Helium (Low)');
	assert.equal(getModelDisplayName('gemini-helium', names), 'Gemini Helium');
	assert.equal(getModelDisplayName('some-model-high', names), 'Some Model High');
});

test('effort-suffixed ids naming inherited object keys get no price', () => {
	const usage = {
		'gemini-helium-high': { inputTokens: 1000, outputTokens: 100, sessions: 1 },
		'__proto__-high': { inputTokens: 1000, outputTokens: 100, sessions: 1 },
		'constructor-high': { inputTokens: 1000, outputTokens: 100, sessions: 1 },
		'toString-low': { inputTokens: 1000, outputTokens: 100, sessions: 1 },
	};
	const all = calculateEstimatedCost(usage, PRICING, 'provider');
	const known = calculateEstimatedCost({ 'gemini-helium-high': usage['gemini-helium-high'] }, PRICING, 'provider');
	assert.ok(Number.isFinite(all), 'aggregate cost stays a number');
	assert.ok(all >= known);
	assert.equal(getModelEnvironmentalScale('constructor-high', PRICING), getModelEnvironmentalScale('no-such-model', PRICING));
	assert.equal(typeof getModelDisplayName('constructor-high', {}), 'string');
});

test('oversized subagent descriptor is ignored, not parsed', async () => {
	const brain = makeBrain('antigravity', { [CHILD]: childEntries });
	try {
		const descriptorDir = path.join(brain.brainDir, PARENT, '.system_generated', 'subagents');
		fs.mkdirSync(descriptorDir, { recursive: true });
		const padding = 'x'.repeat(70 * 1024);
		fs.writeFileSync(path.join(descriptorDir, `${CHILD}.json`), JSON.stringify({ subagentDescriptor: { role: 'Too Big' }, padding }));
		const meta = await new AntigravityDataAccess().getAntigravitySessionMeta(brain.transcript(CHILD));
		assert.equal(meta.title, 'Fix the duplicated-path typo in .gitignore.');
	} finally { brain.cleanup(); }
});

test('a turn mixing recorded and unrecorded responses is not labelled actual', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: [
		userInput(0, 'go'),
		planner(1, { model: 'gemini-helium-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 }),
		planner(2, { content: 'later reply without counts' }),
	] });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(LEGACY);
		const { turns, actualTokens } = await da.buildAntigravityTurns(file);
		assert.equal(turns[0].actualUsage, undefined);
		assert.ok(turns[0].modelUsage?.['gemini-helium-high'], 'recorded call is still priced');
		assert.equal(actualTokens, undefined);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		assert.equal(tokens.actual, false);
		assert.equal(tokens.tokens, 110 + 'later reply without counts'.length);
		// With the estimator, the turn includes the unrecorded reply's estimate, as the session does.
		const estimated = await da.buildAntigravityTurns(file, countChars);
		const t = estimated.turns[0];
		assert.equal(t.inputTokensEstimate + t.outputTokensEstimate, tokens.tokens);
		assert.equal(t.actualUsage, undefined);
		assert.equal(estimated.actualTokens, undefined);
		assert.equal(t.modelUsage?.['unknown']?.outputTokens, 'later reply without counts'.length);
		assert.equal(t.modelUsage?.['gemini-helium-high']?.inputTokens, 100, 'recorded usage is not rescaled');
	} finally { brain.cleanup(); }
});

test('turns of a recorded session add up to the session total, unrecorded turns included', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: [
		userInput(0, 'first'),
		planner(1, { content: 'old reply' }),
		userInput(2, 'second'),
		planner(3, { model: 'gemini-helium-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 }),
	] });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(LEGACY);
		const { turns } = await da.buildAntigravityTurns(file, countChars);
		const session = await da.estimateTokensFromAntigravitySession(file, countChars);
		const sum = turns.reduce((n, t) => n + t.inputTokensEstimate + t.outputTokensEstimate, 0);
		assert.equal(sum, session.tokens);
		assert.equal(turns[0].inputTokensEstimate, 'first'.length, 'an unrecorded turn estimates its prompt');
		assert.ok(turns[0].modelUsage?.['unknown'], 'an unrecorded turn is priced as unknown');
		assert.ok(turns[1].actualUsage, 'a fully recorded turn stays actual');
	} finally { brain.cleanup(); }
});

test('legacy turns stay at 0 even when an estimator is passed', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: [userInput(0, 'go'), planner(1, { content: 'reply' })] });
	try {
		const { turns } = await new AntigravityDataAccess().buildAntigravityTurns(brain.transcript(LEGACY), countChars);
		assert.equal(turns[0].inputTokensEstimate + turns[0].outputTokensEstimate, 0);
		assert.equal(turns[0].modelUsage, undefined);
	} finally { brain.cleanup(); }
});

test('a tool-only response without counts keeps the session from being actual', async () => {
	const brain = makeBrain('antigravity', { [LEGACY]: [
		userInput(0, 'go'),
		planner(1, { model: 'gemini-helium-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 }),
		planner(2, { tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] }),
	] });
	try {
		const da = new AntigravityDataAccess();
		const file = brain.transcript(LEGACY);
		const tokens = await da.estimateTokensFromAntigravitySession(file, countChars);
		assert.equal(tokens.tokens, 110);
		assert.equal(tokens.actual, false);
		const { actualTokens } = await da.buildAntigravityTurns(file, countChars);
		assert.equal(actualTokens, undefined);
	} finally { brain.cleanup(); }
});
