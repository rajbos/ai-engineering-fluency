import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionLogReader, type SessionLogReaderHost } from '../../src/services/sessionLogReader';

/** A host that claims no ecosystem, so the reader parses the file itself. Tokens are one per character. */
function createHost(): SessionLogReaderHost {
	return {
		modelPricing: {},
		diagnosticsPanel: { diagnosticsCachedFiles: [] },
		findEcosystem: () => null,
		warn: message => assert.fail(message),
		getCachedSessionData: () => undefined,
		usageStats: { extractMcpServerName: () => 'GitHub' },
		getUsageAnalysisFromSessionCached: async () => undefined as never,
		getSessionFileDetails: async file => ({ file, size: 1, modified: new Date(0).toISOString(), editorSource: 'VS Code', interactions: 0 }) as never,
		isJsonlContent: () => false,
		isUuidPointerFile: () => false,
		estimateTokensFromText: text => text.length,
	};
}

async function readTurns(fileName: string, content: string) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'log-reader-shapes-'));
	try {
		const file = path.join(dir, fileName);
		await fs.writeFile(file, content, 'utf8');
		return (await new SessionLogReader(createHost()).getSessionLogData(file, true)).turns;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

test('CLI events: tool calls are paired by id, MCP tools split out and sub-agent tokens attached', async () => {
	const events = [
		{ type: 'session.start', data: { selectedModel: 'gpt-4o' } },
		{ type: 'user.message', timestamp: '2026-01-02T03:04:05.000Z', data: { content: 'hello' } },
		{ type: 'tool.execution_start', data: { toolName: 'bash', toolCallId: 'a', arguments: { command: 'ls' } } },
		{ type: 'tool.result', data: { toolName: 'bash', toolCallId: 'a', output: 'ignored duplicate' } },
		{ type: 'tool.execution_start', data: { toolName: 'task', toolCallId: 'b', arguments: { prompt: 'find' } } },
		{ type: 'assistant.message', data: { content: 'child', parentToolCallId: 'b' } },
		{ type: 'tool.execution_start', data: { toolName: 'mcp_search', toolCallId: 'c' } },
		{ type: 'assistant.message', data: { content: 'done' } },
	];

	const [turn, ...rest] = await readTurns('events.jsonl', events.map(e => JSON.stringify(e)).join('\n'));

	assert.equal(rest.length, 0);
	assert.equal(turn.userMessage, 'hello');
	assert.equal(turn.assistantResponse, 'done');
	assert.equal(turn.timestamp, '2026-01-02T03:04:05.000Z');
	assert.deepEqual(turn.toolCalls.map(c => c.toolName), ['bash', 'task']);
	assert.equal(turn.toolCalls[0].arguments, JSON.stringify({ command: 'ls' }));
	assert.equal(turn.toolCalls[0].result, undefined);
	assert.deepEqual((turn.toolCalls[1] as { subAgentTokens?: unknown }).subAgentTokens, { input: 4, output: 5 });
	assert.deepEqual(turn.mcpTools, [{ server: 'GitHub', tool: 'mcp_search' }]);
});

test('legacy JSON requests: message parts are joined, a stored epoch timestamp passes through and junk response items are skipped', async () => {
	const session = {
		requests: [{
			timestamp: 1767323045000,
			message: { parts: [{ text: 'one' }, {}, { text: 'two' }] },
			response: [null, 'junk', { kind: 'toolInvocationSerialized', toolId: 'read_file', result: { ok: true } }],
			result: { usage: { promptTokens: 7, completionTokens: 'n/a' } },
		}],
	};

	const [turn] = await readTurns('chat.json', JSON.stringify(session));

	assert.equal(turn.userMessage, 'one\ntwo');
	assert.equal(turn.timestamp as unknown, 1767323045000);
	assert.deepEqual(turn.toolCalls.map(c => c.toolName), ['read_file']);
	assert.equal(turn.actualUsage?.promptTokens, 7);
	assert.equal(turn.actualUsage?.completionTokens, 0);
});

const DAY = { tokens: 5, actualTokens: 5, thinkingTokens: 0, interactions: 1, modelUsage: {} };
const TWO_DAY_CACHE = { dailyRollups: { '2026-01-01': DAY, '2026-01-02': DAY } };

/** Reads an empty chat session whose Diagnostics details carry the given extra fields. */
async function readLogData(details: object, cache?: object) {
	const file = path.join('sessions', 'chat.json');
	const base = { file, size: 1, modified: new Date(0).toISOString(), editorSource: 'vscode', interactions: 0 };
	const host: SessionLogReaderHost = {
		...createHost(),
		findEcosystem: () => ({ buildTurns: async () => ({ turns: [] }) }) as never,
		diagnosticsPanel: { diagnosticsCachedFiles: [{ ...base, ...details }] as never },
		getCachedSessionData: () => cache as never,
	};
	return new SessionLogReader(host).getSessionLogData(file);
}

test('log data: a plain session carries no optional fields', async () => {
	const data = await readLogData({ editorName: 'VS Code' });

	assert.equal(data.editorName, 'VS Code');
	for (const key of ['editorNote', 'parentInfo', 'childInfo', 'totalChildCount', 'project', 'activeDays', 'subAgentsStarted']) {
		assert.equal(key in data, false, `${key} should be absent`);
	}
});

test('log data: only Cursor sessions get the editor note', async () => {
	assert.equal((await readLogData({ editorName: 'Cursor' })).editorNote?.items.length, 4);
});

test('log data: child sessions count as sub-agents, except the side sessions of a Claude Code project', async () => {
	const parentInfo = { uuid: 'p', name: 'Parent' };
	const childInfo = [{ uuid: 'c', name: 'Child' }];
	const related = { editorName: 'VS Code', parentInfo, childInfo, totalChildCount: 3 };

	const plain = await readLogData(related);
	assert.deepEqual(plain.parentInfo, parentInfo);
	assert.deepEqual(plain.childInfo, childInfo);
	assert.equal(plain.totalChildCount, 3);
	assert.equal(plain.subAgentsStarted, 3);

	const claude = await readLogData({ ...related, project: { source: 'claude-code' } });
	assert.equal(claude.totalChildCount, 3);
	assert.equal(claude.subAgentsStarted, undefined);
});

test('log data: a Project session reads its active days from the host cache when the adapter passed none', async () => {
	const project = { source: 'claude-code' };

	assert.equal((await readLogData({ editorName: 'VS Code', project }, TWO_DAY_CACHE)).activeDays, 2);
	assert.equal((await readLogData({ editorName: 'VS Code', project })).activeDays, undefined);
	assert.equal('activeDays' in await readLogData({ editorName: 'VS Code' }, TWO_DAY_CACHE), false);
});
