import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	buildCliJsonlTurns,
	buildDeltaJsonlTurns,
	buildJsonSessionTurns,
	extractActualUsageFromRequest,
	extractResponseData,
	type SessionLogTurnDeps,
} from '../sessionLogTurns';

/** Length-based estimator and a fixed MCP server name, so every estimate is predictable. */
const deps: SessionLogTurnDeps = {
	modelPricing: {},
	estimateTokens: (text: string) => text.length,
	extractMcpServerName: (toolName: string) => `server-of:${toolName}`,
};

const lines = (...events: unknown[]): string[] => events.map(e => JSON.stringify(e));

test('buildDeltaJsonlTurns: one turn per request with mode, model, text and estimates', async () => {
	const turns = await buildDeltaJsonlTurns(lines(
		{ kind: 0, v: { requests: [], inputState: { mode: { id: 'agent', kind: 'agent' }, selectedModel: { metadata: { id: 'claude-sonnet-4' } } } } },
		{ kind: 2, k: ['requests'], v: [{
			requestId: 'r1', timestamp: Date.UTC(2026, 0, 2, 3, 4, 5), message: { text: 'hello' },
			response: [{ kind: 'thinking', value: 'hmm' }, { value: 'world!' }],
		}] },
	), deps);

	assert.equal(turns.length, 1);
	const [turn] = turns;
	assert.equal(turn.turnNumber, 1);
	assert.equal(turn.timestamp, '2026-01-02T03:04:05.000Z');
	assert.equal(turn.mode, 'agent');
	assert.equal(turn.model, 'claude-sonnet-4', 'no per-request model: falls back to the selected model');
	assert.equal(turn.userMessage, 'hello');
	assert.equal(turn.assistantResponse, 'world!');
	assert.equal(turn.inputTokensEstimate, 5);
	assert.equal(turn.outputTokensEstimate, 6);
	assert.equal(turn.thinkingTokensEstimate, 3);
	assert.equal(turn.autoRouted, false);
	assert.equal(turn.actualUsage, undefined);
});

test('buildDeltaJsonlTurns: skips requests without a requestId and keeps turn numbers positional', async () => {
	const turns = await buildDeltaJsonlTurns(lines(
		{ kind: 0, v: { requests: [] } },
		{ kind: 2, k: ['requests'], v: [{ message: { text: 'no id' } }, { requestId: 'r2', modelId: 'copilot/gpt-5', message: { text: 'second' } }] },
	), deps);

	assert.equal(turns.length, 1);
	assert.equal(turns[0].turnNumber, 2);
	assert.equal(turns[0].mode, 'ask', 'no inputState mode: ask');
	assert.equal(turns[0].model, 'gpt-5', 'copilot/ prefix is stripped from the request model');
	assert.equal(turns[0].timestamp, null);
});

test('buildDeltaJsonlTurns: an Auto-routed request without a resolution keeps the auto sentinel', async () => {
	const turns = await buildDeltaJsonlTurns(lines(
		{ kind: 0, v: { requests: [], inputState: { mode: 'agent', selectedModel: { metadata: { id: 'gpt-4.1' } } } } },
		{ kind: 2, k: ['requests'], v: [{ requestId: 'r1', modelId: 'copilot/auto', message: { text: 'x' } }] },
	), deps);

	assert.equal(turns[0].model, 'auto');
	assert.equal(turns[0].autoRouted, true);
	assert.equal(turns[0].mode, 'agent');
});

test('buildDeltaJsonlTurns: falls back to usage found in the raw result lines', async () => {
	const turns = await buildDeltaJsonlTurns([
		JSON.stringify({ kind: 0, v: { requests: [{ requestId: 'r1', message: { text: 'q' } }] } }),
		// A result line that does not parse as JSON (bad escape) still yields its usage by regex.
		'{"kind":1,"k":["requests",0,"result"],"v":{"promptTokens":120,"outputTokens":30,"bad":"\\q"}}',
	], deps);

	assert.deepEqual(turns[0].actualUsage, { completionTokens: 30, promptTokens: 120 });
});

test('buildDeltaJsonlTurns: no requests gives no turns', async () => {
	assert.deepEqual(await buildDeltaJsonlTurns(lines({ kind: 0, v: {} }), deps), []);
});

test('buildJsonSessionTurns: builds turns from a JSON session and its response items', () => {
	const turns = buildJsonSessionTurns({
		mode: 'agent',
		requests: [
			{
				modelId: 'gpt-4o', timestamp: '2026-03-01T00:00:00.000Z',
				message: { parts: [{ text: 'line one' }, { kind: 'file' }, { text: 'line two' }] },
				response: [
					{ value: 'answer' },
					{ kind: 'toolInvocationSerialized', toolId: 'copilot_readFile', input: { path: 'a.ts' }, result: { ok: true } },
					{ kind: 'prepareToolInvocation', toolName: 'mcp_github_list_issues' },
					{ kind: 'mcpServersStarting', didStartServerIds: ['github'] },
				],
				result: { usage: { promptTokens: 10, completionTokens: 4, promptTokenDetails: [{ category: 'System', label: 'x', percentageOfPrompt: 1 }] }, details: 'GPT-4o • 1x' },
			},
			{ ts: '2026-03-02T00:00:00.000Z', agent: { id: 'github.copilot.editsAgent' }, message: { text: 'edit please' } },
		],
	}, deps);

	assert.equal(turns.length, 2);
	const [first, second] = turns;
	assert.equal(first.turnNumber, 1);
	assert.equal(first.mode, 'agent');
	assert.equal(first.userMessage, 'line one\nline two');
	assert.equal(first.assistantResponse, 'answer');
	assert.equal(first.model, 'gpt-4o');
	assert.equal(first.timestamp, '2026-03-01T00:00:00.000Z');
	assert.deepEqual(first.toolCalls, [{ toolName: 'copilot_readFile', arguments: '{"path":"a.ts"}', result: '{"ok":true}' }]);
	assert.deepEqual(first.mcpTools, [
		{ server: 'server-of:mcp_github_list_issues', tool: 'mcp_github_list_issues' },
		{ server: 'github', tool: 'start' },
	]);
	assert.deepEqual(first.actualUsage, {
		completionTokens: 4, promptTokens: 10,
		promptTokenDetails: [{ category: 'System', label: 'x', percentageOfPrompt: 1 }], details: 'GPT-4o • 1x',
	});
	assert.equal(first.inputTokensEstimate, 'line one\nline two'.length);
	assert.equal(first.outputTokensEstimate, 'answer'.length);

	assert.equal(second.turnNumber, 2);
	assert.equal(second.mode, 'agent', 'an agent id switches the turn to agent mode');
	assert.equal(second.timestamp, '2026-03-02T00:00:00.000Z', 'ts is the timestamp fallback');
	assert.equal(second.model, 'gpt-4', 'no model evidence: gpt-4 fallback');
	assert.equal(second.assistantResponse, '');
	assert.deepEqual(second.toolCalls, []);
});

test('buildJsonSessionTurns: ask mode by default, and no requests array gives no turns', () => {
	assert.deepEqual(buildJsonSessionTurns({}, deps), []);
	assert.deepEqual(buildJsonSessionTurns({ requests: 'nope' }, deps), []);
	const [turn] = buildJsonSessionTurns({ requests: [{ message: { text: 'hi' }, agent: { id: 'github.copilot.default' }, result: { timestamp: 7 } }] }, deps);
	assert.equal(turn.mode, 'ask');
	assert.equal(turn.timestamp, 7, 'result.timestamp is the last timestamp fallback');
});

test('extractResponseData: a sub-agent invocation becomes a sub-agent tool call', () => {
	const data = extractResponseData([
		null,
		'not an object',
		{
			kind: 'toolInvocationSerialized', toolId: 'runSubagent',
			toolSpecificData: { kind: 'subagent', agentName: 'Explorer', prompt: 'look around', modelName: 'Claude Sonnet 4' },
		},
		{ kind: 'toolInvocationSerialized', toolSpecificData: { kind: 'terminal' }, result: 'plain output' },
		{ kind: 'toolInvocationSerialized', toolSpecificData: { kind: 'subagent', prompt: 'p' } },
	], deps);

	assert.equal(data.toolCalls.length, 3);
	assert.equal(data.toolCalls[0].toolName, 'Explorer');
	assert.equal(data.toolCalls[0].isSubAgent, true);
	assert.equal(data.toolCalls[0].arguments, 'look around');
	assert.ok(data.toolCalls[0].subAgentModel, 'model name is kept');
	assert.deepEqual(data.toolCalls[1], { toolName: 'terminal', arguments: undefined, result: 'plain output' });
	assert.equal(data.toolCalls[2].toolName, 'Sub-Agent', 'no agent name: generic label');
	assert.equal(data.toolCalls[2].subAgentModel, undefined);
	assert.equal(data.responseText, '');
	assert.deepEqual(data.mcpTools, []);
});

test('extractResponseData: unknown tool name when the item names none', () => {
	const data = extractResponseData([{ kind: 'prepareToolInvocation' }], deps);
	assert.deepEqual(data.toolCalls, [{ toolName: 'unknown', arguments: undefined, result: undefined }]);
});

test('extractActualUsageFromRequest: result.usage, then flat result tokens, then metadata, then raw lines', () => {
	const raw = new Map([[3, { promptTokens: 9, outputTokens: 1 }]]);

	assert.deepEqual(extractActualUsageFromRequest({ result: { usage: {} } }, raw, 3),
		{ completionTokens: 0, promptTokens: 0, promptTokenDetails: undefined, details: undefined });
	assert.deepEqual(extractActualUsageFromRequest({ result: { promptTokens: 5, outputTokens: 2, details: 'd' } }, raw, 3),
		{ completionTokens: 2, promptTokens: 5, details: 'd' });
	assert.deepEqual(extractActualUsageFromRequest({ result: { metadata: { promptTokens: 6, outputTokens: 3 }, details: 42 as unknown as string } }, raw, 3),
		{ completionTokens: 3, promptTokens: 6, details: undefined });
	assert.deepEqual(extractActualUsageFromRequest({ result: { promptTokens: 5 } }, raw, 3), { completionTokens: 1, promptTokens: 9 });
	assert.equal(extractActualUsageFromRequest({}, raw, 0), undefined);
});

// ---- Copilot CLI / JetBrains event JSONL ----

const CLI_FILE = '/home/u/.copilot/session-state/abc/events.jsonl';
const JB_FILE = '/home/u/.copilot/jb/abc/partition-1.jsonl';

function cliTurns(file: string, ...events: unknown[]) {
	const ls = lines(...events);
	return buildCliJsonlTurns(ls, file, ls.join('\n'), deps);
}

test('buildCliJsonlTurns: the session model comes from the first event that names one', () => {
	const { turns, subAgentsStarted } = cliTurns(CLI_FILE,
		{ type: 'session.start', data: { selectedModel: 'gpt-4o', model: 'ignored' } },
		{ type: 'user.message', timestamp: '2026-01-02T03:04:05.000Z', data: { content: 'see #file please' } },
		{ type: 'assistant.message', data: { content: 'ok' } },
		{ type: 'user.message', model: 'claude-sonnet-4', data: { content: 'again' } },
		{ type: 'assistant.message', data: { content: 'sure!', model: 'claude-opus-4' } },
	);

	assert.equal(subAgentsStarted, undefined, 'no subagent.started events');
	assert.equal(turns.length, 2);
	const [first, second] = turns;
	assert.equal(first.turnNumber, 1);
	assert.equal(first.mode, 'cli');
	assert.equal(first.timestamp, '2026-01-02T03:04:05.000Z');
	assert.equal(first.model, 'gpt-4o');
	assert.equal(first.contextReferences.file, 1, 'context references are counted in the user message');
	assert.equal(first.inputTokensEstimate, 'see #file please'.length);
	assert.equal(first.assistantResponse, 'ok');
	assert.equal(first.outputTokensEstimate, 2);
	assert.equal(second.turnNumber, 2);
	assert.equal(second.timestamp, null);
	assert.equal(second.model, 'claude-opus-4', 'the event model, then the assistant message model');
});

test('buildCliJsonlTurns: model detection falls back through model_change, assistant events and unknown', () => {
	const fromChange = cliTurns(CLI_FILE,
		{ type: 'user.message', data: { content: 'a' } },
		{ type: 'session.model_change', data: { newModel: 'gpt-5' } },
	);
	assert.equal(fromChange.turns[0].model, 'gpt-5', 'detected before the first turn is built');

	const fromTurnStart = cliTurns(CLI_FILE,
		{ type: 'session.start', data: {} },
		{ type: 'assistant.turn_start', data: { model: 'o3' } },
		{ type: 'user.message', data: { content: 'a' } },
	);
	assert.equal(fromTurnStart.turns[0].model, 'o3', 'an empty session.start names no model');

	const none = cliTurns(CLI_FILE, { type: 'user.message', data: { content: 'a' } });
	assert.equal(none.turns[0].model, 'unknown');
});

test('buildCliJsonlTurns: JetBrains turns show the tool-call-id hint as a guess on turn one and ? after', () => {
	const { turns } = cliTurns(JB_FILE,
		{ type: 'session.start', data: { selectedModel: 'ignored-for-jetbrains' } },
		{ type: 'user.message', data: { content: 'one' } },
		{ type: 'tool.execution_start', data: { toolName: 'read_file', toolCallId: 'toolu_1' } },
		{ type: 'user.message', model: 'gpt-4o', data: { content: 'two' } },
	);

	assert.equal(turns.length, 2);
	assert.equal(turns[0].model, 'claude?');
	assert.equal(turns[0].mode, 'agent', 'a tool execution makes a JetBrains turn an agent turn');
	assert.equal(turns[1].model, '?', 'later turns have no per-turn model, even with one on the event');
	assert.equal(turns[1].mode, 'ask');

	const noHint = cliTurns(JB_FILE, { type: 'user.message', data: { content: 'one' } });
	assert.equal(noHint.turns[0].model, '?', 'no hint: a bare ?');
});

test('buildCliJsonlTurns: model and effort changes apply to later turns; a turn effort wins', () => {
	const { turns } = cliTurns(CLI_FILE,
		{ type: 'session.start', data: { selectedModel: 'gpt-4o' } },
		{ type: 'user.message', data: { content: 'a' } },
		{ type: 'session.model_change', data: { newModel: 'claude-sonnet-4', reasoningEffort: 'high' } },
		{ type: 'user.message', data: { content: 'b' } },
		{ type: 'user.message', data: { content: 'c', reasoningEffort: 'low' } },
		{ type: 'session.model_change', data: { reasoningEffort: 'medium' } },
		{ type: 'user.message', data: { content: 'd' } },
	);

	assert.deepEqual(turns.map(t => t.model), ['gpt-4o', 'claude-sonnet-4', 'claude-sonnet-4', 'claude-sonnet-4']);
	assert.deepEqual(turns.map(t => t.thinkingEffort), [undefined, 'high', 'low', 'medium']);
});

test('buildCliJsonlTurns: an auto session routed by Copilot Fusion is attributed to hydrafusion', () => {
	const { turns } = cliTurns(CLI_FILE,
		{ type: 'session.start', data: { selectedModel: 'auto' } },
		{ type: 'session.auto_mode_resolved', data: { selectionReason: 'Copilot Fusion selected GPT since the task is hard.' } },
		{ type: 'user.message', data: { content: 'a' } },
		{ type: 'session.model_change', data: { newModel: 'auto' } },
		{ type: 'user.message', data: { content: 'b' } },
	);
	assert.deepEqual(turns.map(t => t.model), ['hydrafusion', 'hydrafusion']);

	const plainAuto = cliTurns(CLI_FILE,
		{ type: 'session.start', data: { selectedModel: 'auto' } },
		{ type: 'user.message', data: { content: 'a' } },
	);
	assert.equal(plainAuto.turns[0].model, 'auto', 'auto without Fusion evidence stays auto');
});

test('buildCliJsonlTurns: tool calls pair by id and skip sub-agent and pre-turn events', () => {
	const { turns } = cliTurns(CLI_FILE,
		{ type: 'tool.execution_start', data: { toolName: 'before_any_turn', toolCallId: 'z' } },
		{ type: 'user.message', data: { content: 'go' } },
		{ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'a', arguments: { command: 'ls' } } },
		{ type: 'tool.result', data: { toolName: 'bash', toolCallId: 'a', output: 'duplicate of a' } },
		{ type: 'tool.result', data: { toolName: 'view', toolCallId: 'b', output: 'file text' } },
		{ type: 'tool.call', toolName: 'grep' },
		{ type: 'tool.call', toolName: 'grep' },
		{ type: 'tool.execution_start', data: { toolName: 'inside_subagent', parentToolCallId: 'x' } },
		{ type: 'tool.execution_complete', data: { toolName: 'not_a_call_event' } },
	);

	const [turn] = turns;
	assert.deepEqual(turn.toolCalls.map(c => c.toolName), ['bash', 'view', 'grep', 'grep'], 'calls without an id are never deduplicated');
	assert.equal(turn.toolCalls[0].arguments, JSON.stringify({ command: 'ls' }));
	assert.equal(turn.toolCalls[0].result, undefined);
	assert.equal(turn.toolCalls[1].arguments, undefined);
	assert.equal(turn.toolCalls[1].result, 'file text');
	assert.equal(turn.toolCalls[2].arguments, '{}');
});

test('buildCliJsonlTurns: MCP tools are split out of the tool calls', () => {
	const { turns } = cliTurns(CLI_FILE,
		{ type: 'mcp.tool.call', data: { mcpServer: 'early', toolName: 'dropped' } },
		{ type: 'user.message', data: { content: 'go' } },
		{ type: 'tool.execution_start', data: { toolName: 'mcp_github_search', toolCallId: 'm' } },
		{ type: 'mcp.tool.call', data: { mcpServer: 'linear', toolName: 'list_issues' } },
		{ type: 'mcp.tool.call', toolName: 'top_level' },
		{ type: 'other.event', data: { mcpServer: 'any' } },
	);

	const [turn] = turns;
	assert.deepEqual(turn.toolCalls, []);
	assert.deepEqual(turn.mcpTools, [
		{ server: 'server-of:mcp_github_search', tool: 'mcp_github_search' },
		{ server: 'linear', tool: 'list_issues' },
		{ server: 'unknown', tool: 'top_level' },
		{ server: 'any', tool: 'unknown' },
	]);
});

test('buildCliJsonlTurns: sub-agent calls get their prompt and child output tokens', () => {
	const { turns, subAgentsStarted } = cliTurns(CLI_FILE,
		{ type: 'session.start', data: { selectedModel: 'gpt-4o' } },
		{ type: 'user.message', data: { content: 'delegate' } },
		{ type: 'tool.execution_start', data: { toolName: 'task', toolCallId: 's1', arguments: { prompt: 'find it' } } },
		{ type: 'subagent.started', data: {} },
		{ type: 'assistant.message', data: { content: 'abc', parentToolCallId: 's1' } },
		{ type: 'assistant.message', data: { content: 'de', parentToolCallId: 's1' } },
		{ type: 'tool.execution_start', data: { toolName: 'read_agent', toolCallId: 's2', arguments: { id: 7 } } },
		{ type: 'tool.execution_start', data: { toolName: 'list_agents' } },
		{ type: 'subagent.started', data: {} },
		{ type: 'assistant.message', data: { content: 'parent reply' } },
	);

	assert.equal(subAgentsStarted, 2);
	const [turn] = turns;
	assert.equal(turn.assistantResponse, 'parent reply', 'child output is not part of the parent response');
	assert.deepEqual(turn.toolCalls.map(c => [c.toolName, c.isSubAgent]), [['task', true], ['read_agent', true], ['list_agents', true]]);
	assert.deepEqual(turn.toolCalls[0].subAgentTokens, { input: 'find it'.length, output: 5 });
	assert.deepEqual(turn.toolCalls[1].subAgentTokens, { input: JSON.stringify({ id: 7 }).length, output: 0 }, 'no prompt: the whole argument string');
	assert.equal(turn.toolCalls[2].subAgentTokens, undefined, 'no id, nothing to attach');
	assert.equal(turn.toolCalls[2].arguments, undefined);

	const noChildOutput = cliTurns(CLI_FILE,
		{ type: 'user.message', data: { content: 'x' } },
		{ type: 'tool.execution_start', data: { toolName: 'task', toolCallId: 's1', arguments: { prompt: 'p' } } },
	);
	assert.equal(noChildOutput.turns[0].toolCalls[0].subAgentTokens, undefined, 'no child output at all: nothing attached');
});

test('buildCliJsonlTurns: malformed lines and empty messages are skipped', () => {
	const ls = [
		'not json',
		'null',
		'42',
		JSON.stringify({ type: 'user.message', data: { content: '' } }),
		JSON.stringify({ type: 'user.message' }),
		JSON.stringify({ type: 'assistant.message', data: { content: 'orphan reply' } }),
		JSON.stringify({ type: 'user.message', data: { content: 'real' } }),
		'{"type": "assistant.message", "data": {',
		JSON.stringify({ type: 'assistant.message', data: { content: 'answer' } }),
	];
	const { turns } = buildCliJsonlTurns(ls, CLI_FILE, ls.join('\n'), deps);

	assert.equal(turns.length, 1);
	assert.equal(turns[0].turnNumber, 1);
	assert.equal(turns[0].userMessage, 'real');
	assert.equal(turns[0].assistantResponse, 'answer');
	assert.deepEqual(buildCliJsonlTurns([], CLI_FILE, '', deps), { turns: [], subAgentsStarted: undefined });
});
