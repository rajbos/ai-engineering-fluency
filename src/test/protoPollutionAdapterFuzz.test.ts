/**
 * PA-03 (docs/SECURITY-TESTING.md): prototype-pollution fuzz through every per-editor adapter.
 *
 * Each adapter in `src/adapters/*Adapter.ts` turns untrusted session data into keyed count maps
 * (`toolCalls.byTool`, `mcpTools.byServer`, `mcpTools.byTool`, ...) and per-model usage. These
 * tests seed tool names, MCP server names, MCP tool names and model ids drawn from the classic
 * gadget keys (`__proto__`, `constructor`, `prototype`) and from inherited members of a plain
 * object (`toString`, `hasOwnProperty`) through each adapter's `analyzeUsage` / `getModelUsage`,
 * and assert that:
 *   - `Object.prototype`, `Object`, `Function.prototype` and the functions `Object.prototype`
 *     carries (`toString`, `hasOwnProperty`, ...) gain no own properties;
 *   - no returned map has an own `__proto__` / `constructor` / `prototype` key;
 *   - every count is a finite number and every model-usage entry holds finite token numbers;
 *   - an inherited name such as `toString` is counted from zero as an own numeric key;
 *   - a normal name is still counted, so the fixture really reached the counting code.
 *
 * Data access is stubbed where a session lives in SQLite or a binary format: the real data-access
 * class is constructed and only its lowest-level reader is replaced, so its own parsing and
 * model-usage accumulation still run. Claude Code / Claude Desktop / JetBrains read synthetic files
 * written next to the compiled tests (session reads refuse OS temp paths). All data is synthetic.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import type { ModelUsage, SessionUsageAnalysis } from '../types';
import type { UsageAnalysisAdapterContext } from '../ecosystemAdapter';
import { isMcpTool, extractMcpServerName } from '../workspaceHelpers';
import { getModelUsageFromSession } from '../sessionModelUsage';
import { AntigravityAdapter } from '../adapters/antigravityAdapter';
import { AntigravityDataAccess } from '../antigravity';
import { ClaudeCodeAdapter } from '../adapters/claudeCodeAdapter';
import { ClaudeCodeDataAccess } from '../claudecode';
import { ClaudeDesktopAdapter } from '../adapters/claudeDesktopAdapter';
import { ClaudeDesktopDataAccess } from '../claudedesktop';
import { ClineAdapter } from '../adapters/clineAdapter';
import { ClineDataAccess } from '../cline';
import { CodexCliAdapter } from '../adapters/codexCliAdapter';
import { CodexCliDataAccess } from '../codexcli';
import { ContinueAdapter } from '../adapters/continueAdapter';
import { ContinueDataAccess } from '../continue';
import { CopilotChatAdapter } from '../adapters/copilotChatAdapter';
import { CopilotCliAdapter } from '../adapters/copilotCliAdapter';
import { CrushAdapter } from '../adapters/crushAdapter';
import { CrushDataAccess } from '../crush';
import { CursorAdapter } from '../adapters/cursorAdapter';
import { CursorDataAccess } from '../cursor';
import { DevinCliAdapter } from '../adapters/devinCliAdapter';
import { DevinCliDataAccess } from '../devinCli';
import { EclipseAdapter } from '../adapters/eclipseAdapter';
import { EclipseDataAccess } from '../eclipse';
import { GeminiCliAdapter } from '../adapters/geminiCliAdapter';
import { GeminiCliDataAccess } from '../geminicli';
import { HermesAdapter } from '../adapters/hermesAdapter';
import { HermesDataAccess } from '../hermes';
import { JetBrainsAdapter } from '../adapters/jetbrainsAdapter';
import { parseJetBrainsPartition } from '../jetbrains';
import { KiloAdapter } from '../adapters/kiloAdapter';
import { KiloDataAccess } from '../kilo';
import { KiroAdapter } from '../adapters/kiroAdapter';
import { KiroDataAccess } from '../kiro';
import { KiroCliAdapter } from '../adapters/kiroCliAdapter';
import { KiroCliDataAccess } from '../kirocli';
import { MistralVibeAdapter } from '../adapters/mistralVibeAdapter';
import { MistralVibeDataAccess } from '../mistralvibe';
import { OpenCodeAdapter } from '../adapters/openCodeAdapter';
import { OpenCodeDataAccess } from '../opencode';
import { PiAdapter } from '../adapters/piAdapter';
import { PiDataAccess } from '../pi';
import { VisualStudioAdapter } from '../adapters/visualStudioAdapter';
import { VisualStudioDataAccess } from '../visualstudio';

const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/** Inherited members of a plain object: safe to store, but must not be read as a starting value. */
const INHERITED_KEYS = ['toString', 'hasOwnProperty'] as const;
const NORMAL_TOOL = 'normal_tool';
const NORMAL_MODEL = 'normal-model';
/** Every hostile name plus one normal one, used as tool names, MCP names and model ids. */
const TOOL_NAMES: string[] = [...UNSAFE_KEYS, ...INHERITED_KEYS, NORMAL_TOOL];
const MODEL_IDS: string[] = [...UNSAFE_KEYS, ...INHERITED_KEYS, NORMAL_MODEL];
/** Model ids an adapter keeps raw must come back as own keys with numeric usage. */
const EXPECTED_MODELS: string[] = [...INHERITED_KEYS, NORMAL_MODEL];

const CTX: UsageAnalysisAdapterContext = {
	modelPricing: {},
	toolNameMap: { mapped_tool: 'Mapped Tool', 'mapped-server': 'Mapped Server' },
} as unknown as UsageAnalysisAdapterContext;

// ── Pollution and shape assertions ───────────────────────────────────────────────────────

/** Objects a gadget key could reach: the shared prototypes and the functions they carry. */
function pollutionTargets(): Array<[string, object]> {
	const targets: Array<[string, object]> = [
		['Object.prototype', Object.prototype],
		['Object', Object],
		['Function.prototype', Function.prototype],
	];
	for (const key of Object.getOwnPropertyNames(Object.prototype)) {
		const desc = Object.getOwnPropertyDescriptor(Object.prototype, key);
		if (typeof desc?.value === 'function') { targets.push([`Object.prototype.${key}`, desc.value as object]); }
	}
	return targets;
}

/**
 * Snapshot the own property names of every pollution target, run `fn`, then assert nothing was
 * added. Added properties are removed so one failure cannot cascade into later tests.
 */
async function assertNoPollution<T>(fn: () => Promise<T>): Promise<T> {
	const targets = pollutionTargets();
	const before = targets.map(([, t]) => new Set(Reflect.ownKeys(t)));
	let result: T;
	try {
		result = await fn();
	} finally {
		const polluted: string[] = [];
		targets.forEach(([name, t], i) => {
			const added = Reflect.ownKeys(t).filter(k => !before[i].has(k));
			for (const k of added) { delete (t as Record<PropertyKey, unknown>)[k]; }
			if (added.length > 0) { polluted.push(`${name} gained ${added.map(String).join(', ')}`); }
		});
		assert.deepEqual(polluted, [], 'shared prototypes must not gain properties');
	}
	return result!;
}

function assertNoUnsafeOwnKeys(label: string, map: object): void {
	for (const key of UNSAFE_KEYS) {
		assert.equal(Object.hasOwn(map, key), false, `${label} must not have an own "${key}" key`);
	}
}

/** No own unsafe key, and every value is a finite number. Absent maps are skipped. */
function assertCleanCountMap(label: string, map: Record<string, unknown> | undefined): void {
	if (map === undefined) { return; }
	assertNoUnsafeOwnKeys(label, map);
	for (const [key, value] of Object.entries(map)) {
		assert.equal(typeof value, 'number', `${label}["${key}"] must be a number, got ${typeof value}`);
		assert.ok(Number.isFinite(value as number), `${label}["${key}"] must be finite`);
	}
}

function assertCleanLatencyMap(label: string, map: Record<string, unknown> | undefined): void {
	if (map === undefined) { return; }
	assertNoUnsafeOwnKeys(label, map);
	for (const [key, value] of Object.entries(map)) {
		const h = value as { count?: unknown; sumMs?: unknown } | undefined;
		assert.equal(typeof h, 'object', `${label}["${key}"] must be a histogram object`);
		assert.ok(Number.isFinite(h?.count) && Number.isFinite(h?.sumMs), `${label}["${key}"] must hold finite counts`);
	}
}

function assertCleanAnalysis(label: string, analysis: SessionUsageAnalysis): void {
	const { toolCalls, mcpTools } = analysis;
	assertCleanCountMap(`${label} toolCalls.byTool`, toolCalls.byTool);
	assertCleanCountMap(`${label} toolCalls.outputTokensByTool`, toolCalls.outputTokensByTool);
	assertCleanCountMap(`${label} toolCalls.completedByTool`, toolCalls.completedByTool);
	assertCleanCountMap(`${label} toolCalls.failuresByTool`, toolCalls.failuresByTool);
	assertCleanLatencyMap(`${label} toolCalls.latencyByTool`, toolCalls.latencyByTool);
	assertCleanCountMap(`${label} mcpTools.byServer`, mcpTools.byServer);
	assertCleanCountMap(`${label} mcpTools.byTool`, mcpTools.byTool);
	assertCleanCountMap(`${label} mcpTools.completedByServer`, mcpTools.completedByServer);
	assertCleanCountMap(`${label} mcpTools.failuresByServer`, mcpTools.failuresByServer);
	assertCleanLatencyMap(`${label} mcpTools.latencyByServer`, mcpTools.latencyByServer);
	assertCleanCountMap(`${label} skillCalls.byName`, analysis.skillCalls?.byName);
	for (const [key, n] of Object.entries(toolCalls.byTool)) {
		assert.notEqual(typeof n, 'function', `${label} byTool["${key}"] resolved to a function`);
	}
}

function assertCleanModelUsage(label: string, usage: ModelUsage): void {
	assertNoUnsafeOwnKeys(label, usage);
	for (const [model, entry] of Object.entries(usage)) {
		assert.equal(typeof entry, 'object', `${label}["${model}"] must be an object, got ${typeof entry}`);
		assert.ok(Number.isFinite(entry.inputTokens), `${label}["${model}"].inputTokens must be finite, got ${entry.inputTokens}`);
		assert.ok(Number.isFinite(entry.outputTokens), `${label}["${model}"].outputTokens must be finite, got ${entry.outputTokens}`);
	}
}

/** `count` occurrences of an inherited name must be an own numeric key, counted from zero. */
function assertInheritedCounted(label: string, map: Record<string, number>, count: number, keys: readonly string[] = INHERITED_KEYS): void {
	for (const key of keys) {
		assert.ok(Object.hasOwn(map, key), `${label} should count "${key}" as an own key`);
		assert.equal(map[key], count, `${label}["${key}"]`);
	}
}

// ── Per-adapter fixtures ─────────────────────────────────────────────────────────────────

interface Outcome {
	analysis?: SessionUsageAnalysis;
	/** One entry per getModelUsage call (single-model-per-session adapters are run once per model). */
	modelUsage?: ModelUsage[];
	/** Extra keyed count maps an adapter exposes outside SessionUsageAnalysis. */
	extraCountMaps?: Array<[string, Record<string, number>]>;
	/** How often each inherited tool name occurs in the fixture, for adapters that keep raw names. */
	inheritedToolCount?: number;
	/** Normal tool key that must be counted in `analysis.toolCalls.byTool`. */
	normalTool?: string;
	/** Inherited MCP server names that must be counted in `analysis.mcpTools.byServer`. */
	inheritedServerCount?: number;
	/** Model ids that must come back as own keys across the model-usage results. */
	expectModels?: string[];
}

/** Replace a method on one instance (data-access stubbing), leaving the rest of the class real. */
function stub(target: object, method: string, fn: (...args: never[]) => unknown): void {
	(target as Record<string, unknown>)[method] = fn;
}

/** A directory next to the compiled tests (session reads refuse OS temp paths), removed afterwards. */
async function withTestDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(__dirname, 'proto-adapter-'));
	try { return await fn(dir); }
	finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Claude-family MCP tool names: hostile server names and hostile tool names. */
const CLAUDE_MCP_TOOLS = [...TOOL_NAMES.map(s => `mcp__${s}__read`), 'mcp__normal-server__toString'];

/** A Claude JSONL session: tool_use for every hostile name, matching tool_results, skills, MCP. */
function claudeSessionLines(): string[] {
	const usage = { input_tokens: 10, output_tokens: 20 };
	const ts = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
	const events: unknown[] = [{ type: 'user', timestamp: ts(0), message: { role: 'user', content: 'first prompt' } }];
	const blocks = [
		...TOOL_NAMES.map(name => ({ name, input: {} })),
		...CLAUDE_MCP_TOOLS.map(name => ({ name, input: {} })),
		...['toString', '__proto__', 'normal-skill'].map(skill => ({ name: 'Skill', input: { skill } })),
	];
	let second = 1;
	blocks.forEach((b, i) => {
		const model = MODEL_IDS[i % MODEL_IDS.length];
		events.push({
			type: 'assistant', timestamp: ts(second++), requestId: `req-${i}`,
			message: { id: `msg-${i}`, role: 'assistant', model, usage, stop_reason: 'tool_use',
				content: [{ type: 'tool_use', id: `tu-${i}`, name: b.name, input: b.input }] },
		});
		events.push({
			type: 'user', timestamp: ts(second++),
			message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${i}`, content: 'some tool output text', is_error: i % 4 === 3 }] },
		});
	});
	return events.map(e => JSON.stringify(e));
}

async function withClaudeSession<T>(fn: (file: string) => Promise<T>): Promise<T> {
	return withTestDir(async dir => {
		const projectDir = path.join(dir, 'projects', 'proj');
		fs.mkdirSync(projectDir, { recursive: true });
		const file = path.join(projectDir, 'session.jsonl');
		fs.writeFileSync(file, claudeSessionLines().join('\n') + '\n');
		const previous = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = dir;
		try { return await fn(file); }
		finally {
			if (previous === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = previous; }
		}
	});
}

/** OpenCode-family messages: one user/assistant pair per model; tool parts on the first assistant. */
function openCodeFamilyMessages(): unknown[] {
	return MODEL_IDS.flatMap((modelID, i) => [
		{ id: `u${i}`, role: 'user' },
		{ id: `a${i}`, role: 'assistant', parentID: `u${i}`, modelID, tokens: { total: 15, input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } },
	]);
}
const openCodeFamilyParts = async (id: string) => id === 'a0' ? TOOL_NAMES.map(tool => ({ type: 'tool', tool })) : [];

const toolCallsOf = (names: string[]) => names.map(toolName => ({ toolName }));

const ADAPTERS: Array<{ name: string; run: () => Promise<Outcome> }> = [
	{
		name: 'antigravity',
		run: async () => {
			const access = new AntigravityDataAccess();
			stub(access, 'readAntigravitySession', async () => ({ userEntries: [{}], modelEntries: [{ tool_calls: TOOL_NAMES.map(name => ({ name })) }] }));
			const adapter = new AntigravityAdapter(access);
			const file = '/home/u/.gemini/antigravity/brain/s1/transcript.jsonl';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL,
			};
		},
	},
	{
		name: 'claudeCode',
		run: () => withClaudeSession(async file => {
			const adapter = new ClaudeCodeAdapter(new ClaudeCodeDataAccess());
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, inheritedServerCount: 1,
				expectModels: EXPECTED_MODELS,
			};
		}),
	},
	{
		name: 'claudeDesktop',
		run: () => withClaudeSession(async file => {
			const adapter = new ClaudeDesktopAdapter(new ClaudeDesktopDataAccess(() => []), isMcpTool, n => extractMcpServerName(n, CTX.toolNameMap), () => 0);
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, inheritedServerCount: 1,
				expectModels: EXPECTED_MODELS,
			};
		}),
	},
	{
		name: 'cline',
		run: async () => {
			const access = new ClineDataAccess();
			const say = (subtype: string, text: unknown, modelId?: string) => ({
				type: 'say', say: subtype, ts: 1_767_225_600_000, text: typeof text === 'string' ? text : JSON.stringify(text),
				...(modelId ? { modelInfo: { modelId, mode: 'act' } } : {}),
			});
			const messages = [
				say('task', 'do it', NORMAL_MODEL),
				...MODEL_IDS.map(m => say('api_req_started', { tokensIn: 10, tokensOut: 5 }, m)),
				...TOOL_NAMES.map(tool => say('tool', { tool })),
				...[...TOOL_NAMES, 'mapped-server'].map(serverName => say('use_mcp_server', { serverName, toolName: serverName })),
			];
			stub(access, 'readUiMessages', async () => messages);
			const adapter = new ClineAdapter(access);
			const file = '/home/u/.cline/data/tasks/1/ui_messages.json';
			const analysis = await adapter.analyzeUsage(file, CTX);
			assert.equal(analysis.mcpTools.byServer['Mapped Server'], 1, 'cline: the toolNameMap server mapping applies');
			return {
				analysis, modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, inheritedServerCount: 1,
				expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'codexCli',
		run: async () => {
			const access = new CodexCliDataAccess();
			const ts = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
			const lines: unknown[] = [{ kind: 'session_meta', timestamp: ts(0), payload: { id: 's1', cwd: '/repo' } }];
			MODEL_IDS.forEach((model, i) => {
				lines.push(
					{ kind: 'turn_context', timestamp: ts(10 * i + 1), payload: { model } },
					{ kind: 'response_item', timestamp: ts(10 * i + 2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
					{ kind: 'response_item', timestamp: ts(10 * i + 3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi there' }] } },
					{ kind: 'event_msg', timestamp: ts(10 * i + 4), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100 * (i + 1), output_tokens: 10 * (i + 1) } } } },
				);
			});
			for (const name of [...TOOL_NAMES, 'mapped_tool']) {
				lines.push({ kind: 'response_item', timestamp: ts(99), payload: { type: 'function_call', name } });
			}
			stub(access, 'readRolloutLines', async () => lines);
			const adapter = new CodexCliAdapter(access);
			const file = '/home/u/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-0000.jsonl';
			const analysis = await adapter.analyzeUsage(file, CTX);
			assert.equal(analysis.toolCalls.byTool['Mapped Tool'], 1, 'codex: the toolNameMap mapping applies');
			return {
				analysis, modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'continue',
		run: async () => {
			const access = new ContinueDataAccess();
			stub(access, 'buildContinueTurns', async () => [{ userText: 'q', assistantText: 'a', model: NORMAL_MODEL, toolCalls: toolCallsOf(TOOL_NAMES), inputTokens: 1, outputTokens: 1 }]);
			stub(access, 'readSessionFile', async () => ({
				mode: 'agent', chatModelTitle: NORMAL_MODEL,
				history: MODEL_IDS.map(modelTitle => ({ message: { role: 'assistant', content: 'a' }, promptLogs: [{ modelTitle, prompt: 'prompt text', completion: 'completion text' }] })),
			}));
			const adapter = new ContinueAdapter(access);
			const file = '/home/u/.continue/sessions/s1.json';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		// The adapter defers parsing to the shared parser (handles() is false); drive that parser.
		name: 'copilotChat',
		run: async () => {
			const adapter = new CopilotChatAdapter();
			const session = {
				version: 3,
				requests: MODEL_IDS.map(modelId => ({ modelId, message: { parts: [{ text: 'hello world' }] }, response: [{ value: 'an answer' }] })),
			};
			const deps = { warn: () => { /* ignore */ }, tokenEstimators: {}, modelPricing: {}, ecosystems: [] };
			return {
				modelUsage: [
					await adapter.getModelUsage('/x/chatSessions/s.json'),
					await getModelUsageFromSession(deps as never, '/x/workspaceStorage/h/chatSessions/s.json', JSON.stringify(session)),
				],
				expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		// analyzeUsage reads only turn counts from session-store.db; events.jsonl model usage goes
		// through the shared parser, so that is fed hostile model ids here.
		name: 'copilotCli',
		run: async () => {
			const adapter = new CopilotCliAdapter();
			(adapter as unknown as { store: unknown }).store = {
				isCliStoreSession: () => true,
				getTurns: async () => [{ user_message: 'hi', turn_index: 0 }],
				getSessionId: () => 'sid',
			};
			const events = MODEL_IDS.flatMap(model => [
				{ type: 'user.message', data: { content: 'hello there', model } },
				{ type: 'assistant.message', data: { content: 'general kenobi', model } },
				{ type: 'assistant.message', data: { outputTokens: 7, model } },
			]);
			const deps = { warn: () => { /* ignore */ }, tokenEstimators: {}, modelPricing: {}, ecosystems: [] };
			return {
				analysis: await adapter.analyzeUsage('copilotcli-store://db#sid', CTX),
				modelUsage: [await getModelUsageFromSession(deps as never, '/x/s.jsonl', events.map(e => JSON.stringify(e)).join('\n'))],
				expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'crush',
		run: async () => {
			const access = new CrushDataAccess(null as never);
			stub(access, 'readCrushSession', async () => ({ prompt_tokens: 600, completion_tokens: 60 }));
			stub(access, 'getCrushMessages', async () => [
				{ role: 'user' },
				...MODEL_IDS.map((model, i) => ({ role: 'assistant', model, parts: i === 0 ? TOOL_NAMES.map(name => ({ type: 'tool_call', data: { name } })) : [] })),
			]);
			const adapter = new CrushAdapter(access);
			const file = '/home/u/.crush/crush.db#s1';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		// One model per composer: run once per hostile model id.
		name: 'cursor',
		run: async () => {
			const modelUsage: ModelUsage[] = [];
			let analysis: SessionUsageAnalysis | undefined;
			for (const modelName of MODEL_IDS) {
				const access = new CursorDataAccess(null as never);
				stub(access, 'readComposerData', async () => ({ fullConversationHeadersOnly: [{ type: 1 }, { type: 2 }], modelConfig: { modelName }, contextTokensUsed: 100 }));
				const adapter = new CursorAdapter(access);
				const file = '/x/state.vscdb#composer1';
				analysis = await adapter.analyzeUsage(file, CTX);
				assertCleanAnalysis(`cursor(${modelName})`, analysis);
				modelUsage.push(await adapter.getModelUsage(file));
			}
			return { analysis, modelUsage, expectModels: EXPECTED_MODELS };
		},
	},
	{
		name: 'devinCli',
		run: async () => {
			const modelUsage: ModelUsage[] = [];
			let analysis: SessionUsageAnalysis | undefined;
			for (const model of MODEL_IDS) {
				const access = new DevinCliDataAccess();
				stub(access, 'readSession', async () => ({ model, main_chain_id: null }));
				stub(access, 'getMessageNodes', async () => [
					{ node_id: 1, parent_node_id: null, created_at: 1, chat_message: JSON.stringify({ role: 'user', content: 'question text' }) },
					{ node_id: 2, parent_node_id: 1, created_at: 2, chat_message: JSON.stringify({ role: 'assistant', content: 'answer text' }) },
				]);
				stub(access, 'getToolCalls', async () => TOOL_NAMES.map(name => ({ tool_call_json: JSON.stringify({ name }) })));
				const adapter = new DevinCliAdapter(access);
				const file = '/home/u/.local/share/devin/cli/sessions.db#s1';
				analysis = await adapter.analyzeUsage(file, CTX);
				assertCleanAnalysis(`devinCli(${model})`, analysis);
				modelUsage.push(await adapter.getModelUsage(file));
			}
			return { analysis, modelUsage, inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS };
		},
	},
	{
		name: 'eclipse',
		run: async () => {
			const access = new EclipseDataAccess();
			stub(access, 'buildEclipseTurns', async () => [{ userText: 'q', assistantText: 'a', model: NORMAL_MODEL, mode: 'agent', toolCalls: toolCallsOf(TOOL_NAMES), inputTokens: 1, outputTokens: 1, thinkingTokens: 0 }]);
			stub(access, 'readSession', async () => ({
				turns: MODEL_IDS.flatMap((model, i) => [
					{ role: 'user', turnId: `t${i}`, model, message: 'question' },
					{ role: 'copilot', turnId: `t${i}`, reply: { modelName: model } },
				]),
			}));
			const adapter = new EclipseAdapter(access);
			const file = '/ws/.metadata/.plugins/com.microsoft.copilot.eclipse.core/conversations/u/c1.json';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'geminiCli',
		run: async () => {
			const access = new GeminiCliDataAccess();
			stub(access, 'readGeminiCliSession', async () => ({
				header: null, userRecords: [{}],
				assistantRecords: MODEL_IDS.map((model, i) => ({ model, tokens: { input: 10, output: 5 }, toolCalls: i === 0 ? TOOL_NAMES.map(name => ({ name })) : [] })),
			}));
			const adapter = new GeminiCliAdapter(access);
			const file = '/home/u/.gemini/tmp/p/chats/session-1.jsonl';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'hermes',
		run: async () => {
			const access = new HermesDataAccess();
			stub(access, 'readSession', async () => ({ model: 'toString' }));
			stub(access, 'getMessages', async () => [{ role: 'user', content: 'q' }, ...TOOL_NAMES.map(tool_name => ({ role: 'tool', tool_name }))]);
			stub(access, 'getModelUsageRows', async () => MODEL_IDS.map(model => ({ model, input_tokens: 10, output_tokens: 5 })));
			const adapter = new HermesAdapter(access);
			const file = '/home/u/.hermes/state.db#s1';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		// No analyzeUsage: getModelUsage and getToolCounts read a real partition file.
		name: 'jetbrains',
		run: () => withTestDir(async dir => {
			const adapter = new JetBrainsAdapter();
			const modelUsage: ModelUsage[] = [];
			const extraCountMaps: Array<[string, Record<string, number>]> = [];
			for (const [i, model] of MODEL_IDS.entries()) {
				const events = [
					{ type: 'partition.created', data: { conversationId: 'c', partitionId: 1 }, timestamp: '2026-04-30T12:28:50.000Z' },
					{ type: 'assistant.turn_start', data: { turnId: 't1', model }, timestamp: '2026-04-30T12:28:50.500Z' },
					{ type: 'user.message', data: { content: 'please read the file', turnId: 't1' }, timestamp: '2026-04-30T12:28:51.000Z' },
					...TOOL_NAMES.map((toolName, j) => ({ type: 'tool.execution_start', data: { toolCallId: `x_${j}`, toolName, arguments: {} }, timestamp: '2026-04-30T12:28:52.000Z' })),
					{ type: 'assistant.message', data: { text: 'here is the answer', messageId: 'm1' }, timestamp: '2026-04-30T12:28:53.000Z' },
					{ type: 'assistant.turn_end', data: { turnId: 't1', status: 'success' }, timestamp: '2026-04-30T12:28:54.000Z' },
				];
				const content = events.map(e => JSON.stringify(e)).join('\n') + '\n';
				const parsed = parseJetBrainsPartition(content);
				modelUsage.push(parsed.modelUsage);
				extraCountMaps.push([`parseJetBrainsPartition(${model}).toolCounts`, parsed.toolCounts]);
				const file = path.join(dir, `partition-${i}.jsonl`);
				fs.writeFileSync(file, content);
				modelUsage.push(await adapter.getModelUsage(file));
				extraCountMaps.push([`getToolCounts(${model})`, await adapter.getToolCounts(file)]);
			}
			for (const [label, counts] of extraCountMaps) {
				assertInheritedCounted(`jetbrains ${label}`, counts, 1);
				assert.equal(counts[NORMAL_TOOL], 1, `jetbrains ${label} counts the normal tool`);
			}
			return { modelUsage, extraCountMaps, expectModels: EXPECTED_MODELS };
		}),
	},
	{
		name: 'kilo',
		run: async () => {
			const access = new KiloDataAccess(null as never);
			stub(access, 'getKiloMessagesForSession', async () => openCodeFamilyMessages());
			stub(access, 'getKiloPartsForMessage', openCodeFamilyParts);
			const adapter = new KiloAdapter(access);
			const file = '/home/u/.local/share/kilo/kilo.db#ses_1';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'kiro',
		run: async () => {
			const access = new KiroDataAccess();
			stub(access, 'buildKiroTurns', async () => [{ userText: 'q', assistantText: 'a', model: NORMAL_MODEL, toolCalls: toolCallsOf(TOOL_NAMES), inputTokens: 1, outputTokens: 1, timestampMs: null, executionIds: [] }]);
			stub(access, 'readExecutionRecordsForSession', async () => []);
			stub(access, 'readSessionFile', async () => ({
				history: MODEL_IDS.map(modelTitle => ({ message: { role: 'user', content: 'q' }, promptLogs: [{ modelTitle, prompt: 'prompt text', completion: 'completion text' }] })),
			}));
			const adapter = new KiroAdapter(access);
			const file = '/x/kiro.kiroagent/workspace-sessions/d3M/s1.json';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		// One model per session: run once per hostile model id.
		name: 'kiroCli',
		run: async () => {
			const modelUsage: ModelUsage[] = [];
			let analysis: SessionUsageAnalysis | undefined;
			for (const modelId of MODEL_IDS) {
				const access = new KiroCliDataAccess();
				stub(access, 'buildKiroCliTurns', async () => [{ userText: 'q', assistantText: 'a', toolCalls: toolCallsOf(TOOL_NAMES), inputTokens: 1, outputTokens: 1, timestampMs: null }]);
				stub(access, 'readSessionMetadata', async () => ({ modelId }));
				stub(access, 'estimateSessionTokens', async () => ({ inputTokens: 10, outputTokens: 5 }));
				const adapter = new KiroCliAdapter(access);
				const file = '/home/u/.kiro/sessions/cli/s1.json';
				analysis = await adapter.analyzeUsage(file, CTX);
				assertCleanAnalysis(`kiroCli(${modelId})`, analysis);
				modelUsage.push(await adapter.getModelUsage(file));
			}
			return { analysis, modelUsage, inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS };
		},
	},
	{
		// One model per session: run once per hostile model id.
		name: 'mistralVibe',
		run: async () => {
			const modelUsage: ModelUsage[] = [];
			let analysis: SessionUsageAnalysis | undefined;
			for (const model of MODEL_IDS) {
				const access = new MistralVibeDataAccess();
				stub(access, 'readSessionMessages', async () => [
					{ role: 'user', content: 'q' },
					{ role: 'assistant', tool_calls: TOOL_NAMES.map((name, i) => ({ id: `c${i}`, function: { name, arguments: '{}' } })) },
					...TOOL_NAMES.map((_, i) => ({ role: 'tool', tool_call_id: `c${i}`, content: 'ok' })),
				]);
				stub(access, 'getSessionMeta', async () => ({ model, firstInteraction: null, lastInteraction: null }));
				stub(access, 'getSessionStats', async () => ({}));
				stub(access, 'readSessionMeta', async () => ({ config: { active_model: model } }));
				stub(access, 'sessionTokenTotals', async () => ({ promptTokens: 10, completionTokens: 5, cachedTokens: 0 }));
				const adapter = new MistralVibeAdapter(access);
				const file = '/home/u/.vibe/logs/session/s1/meta.json';
				analysis = await adapter.analyzeUsage(file, CTX);
				assertCleanAnalysis(`mistralVibe(${model})`, analysis);
				modelUsage.push(await adapter.getModelUsage(file));
			}
			return { analysis, modelUsage, inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS };
		},
	},
	{
		name: 'openCode',
		run: async () => {
			const access = new OpenCodeDataAccess(null as never);
			stub(access, 'getOpenCodeMessagesForSession', async () => openCodeFamilyMessages());
			stub(access, 'getOpenCodePartsForMessage', openCodeFamilyParts);
			const adapter = new OpenCodeAdapter(access);
			const file = '/home/u/.local/share/opencode/opencode.db#ses_1';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'pi',
		run: async () => {
			const access = new PiDataAccess();
			stub(access, 'getMessages', async () => [
				{ message: { role: 'user', content: 'q' } },
				...MODEL_IDS.map((model, i) => ({ message: { role: 'assistant', model, usage: { input: 10, output: 5 }, content: i === 0 ? TOOL_NAMES.map(name => ({ type: 'toolCall', name })) : [] } })),
			]);
			const adapter = new PiAdapter(access);
			const file = '/home/u/.pi/agent/sessions/p/s1.jsonl';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, expectModels: EXPECTED_MODELS,
			};
		},
	},
	{
		name: 'visualStudio',
		run: async () => {
			const access = new VisualStudioDataAccess();
			const fn = (Name: string) => [0, { Function: { Name } }];
			const objects: unknown[] = [{ TimeCreated: '2026-01-01T00:00:00Z' }];
			MODEL_IDS.forEach((m, i) => {
				objects.push([0, { Content: [[0, { Content: 'a question' }]], Model: { ModelId: m } }]);
				objects.push([0, {
					Content: [[0, { Content: 'an answer' }], ...(i === 0 ? [...TOOL_NAMES, ...TOOL_NAMES.map(s => `mcp__${s}__toString`)].map(fn) : [])],
					Model: [0, { Id: m }],
				}]);
			});
			stub(access, 'decodeSessionFile', async () => objects);
			const adapter = new VisualStudioAdapter(access, () => 1);
			const file = 'C:/repo/.vs/repo/copilot-chat/s1/sessions/s1';
			return {
				analysis: await adapter.analyzeUsage(file, CTX),
				modelUsage: [await adapter.getModelUsage(file)],
				inheritedToolCount: 1, normalTool: NORMAL_TOOL, inheritedServerCount: 1,
				expectModels: EXPECTED_MODELS,
			};
		},
	},
];

for (const { name, run } of ADAPTERS) {
	test(`PA-03 adapter fuzz: ${name} keeps gadget tool/MCP/model names out of shared prototypes and count maps`, async () => {
		const outcome = await assertNoPollution(run);
		const { analysis, modelUsage = [], extraCountMaps = [] } = outcome;

		if (analysis) {
			assertCleanAnalysis(name, analysis);
			if (outcome.inheritedToolCount !== undefined) {
				assertInheritedCounted(`${name} toolCalls.byTool`, analysis.toolCalls.byTool, outcome.inheritedToolCount);
			}
			if (outcome.normalTool) {
				assert.ok((analysis.toolCalls.byTool[outcome.normalTool] ?? 0) > 0, `${name}: the normal tool "${outcome.normalTool}" is counted`);
			}
			if (outcome.inheritedServerCount !== undefined) {
				assertInheritedCounted(`${name} mcpTools.byServer`, analysis.mcpTools.byServer, outcome.inheritedServerCount);
			}
		}
		for (const [label, map] of extraCountMaps) { assertCleanCountMap(`${name} ${label}`, map); }

		const models = new Set<string>();
		modelUsage.forEach((usage, i) => {
			assertCleanModelUsage(`${name} getModelUsage#${i}`, usage);
			for (const model of Object.keys(usage)) { models.add(model); }
		});
		for (const model of outcome.expectModels ?? []) {
			assert.ok(models.has(model), `${name}: model "${model}" should be reported as an own key (got ${[...models].join(', ') || 'none'})`);
		}

		// Not vacuous: the fixture reached the counting code.
		const counted = Object.keys(analysis?.toolCalls.byTool ?? {}).length + extraCountMaps.length + models.size;
		assert.ok(counted > 0, `${name}: the fixture produced no tool counts and no model usage`);
	});
}
