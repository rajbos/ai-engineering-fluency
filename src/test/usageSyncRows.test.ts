import test from 'node:test';
import * as assert from 'node:assert/strict';

import { classifySessionTurns } from '../taskClassification';
import type { SessionUsageAnalysis } from '../types';
import { parseUsageSyncFile, serializeUsageSyncFile, type UsageSyncRow } from '../usageSync';
import { buildSessionUsageRows, syncActivity, type SyncableSession } from '../usageSyncRows';

const HOME = '/home/user';

function session(days: Record<string, number>, lastActivity?: string): SyncableSession {
	return {
		file: `${HOME}/.local/share/opencode/opencode.db#ses_1`, editorSource: 'OpenCode', tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 2,
		modelUsage: { 'gpt-5.5': { inputTokens: 100, outputTokens: 0, sessions: 1 } }, copilotNanoAiu: 0, dailyFractions: days, syncDetails: lastActivity ? { lastActivity } : {},
	};
}
const daysOf = (data: SyncableSession): string[] => buildSessionUsageRows(data, undefined, HOME, true).map(row => row.day);

test('a session that only has the day its database changed is put on the day of its last activity', () => {
	assert.deepEqual(daysOf(session({ '2026-12-28': 1 }, '2026-10-05T12:00:00.000Z')), ['2026-10-05']);
	assert.deepEqual(daysOf(session({ '2026-12-28': 1 })), ['2026-12-28']);
	assert.deepEqual(daysOf(session({ '2026-12-28': 1 }, 'not a date')), ['2026-12-28']);
});

test('dated usage keeps its days', () => {
	assert.deepEqual(daysOf(session({ '2026-10-01': 1 }, '2026-10-05T12:00:00.000Z')), ['2026-10-01']);
	assert.deepEqual(daysOf(session({ '2026-10-01': 0.5, '2026-10-06': 0.5 }, '2026-10-05T12:00:00.000Z')), ['2026-10-01', '2026-10-06']);
});

test('reasoning tokens and one-hour cache writes are uploaded, and left out when there are none', () => {
	const [plain] = buildSessionUsageRows(session({ '2026-10-01': 1 }), undefined, HOME, true);
	assert.ok(!('thinkingTokens' in plain) && !('cacheCreation1hTokens' in plain.models['gpt-5.5']));
	const [row] = buildSessionUsageRows({
		...session({ '2026-10-01': 1 }), thinkingTokens: 30,
		modelUsage: { m: { inputTokens: 100, outputTokens: 0, cacheCreationTokens: 60, cacheCreation1hTokens: 45, sessions: 1 } },
	}, undefined, HOME, true);
	assert.equal(row.thinkingTokens, 30);
	assert.deepEqual(row.models.m, { inputTokens: 100, outputTokens: 0, cacheCreationTokens: 60, cacheCreation1hTokens: 45 });
	const file = { version: 1 as const, environment: { id: 'box-1', name: 'Box', type: 'container' }, month: '2026-10', updatedAt: '2026-10-02T00:00:00.000Z', rows: [row] };
	assert.deepEqual(parseUsageSyncFile(serializeUsageSyncFile(file)).rows, [row]);
	assert.throws(() => parseUsageSyncFile(serializeUsageSyncFile({ ...file, rows: [{ ...row, thinkingTokens: -1 }] })));
});

const analysis = (toolCalls: Record<string, number>, mcpCalls: Record<string, number>, extra: object = {}): SessionUsageAnalysis => ({
	toolCalls: { total: 0, byTool: toolCalls }, mcpTools: { total: 0, byServer: {}, byTool: mcpCalls }, ...extra,
}) as unknown as SessionUsageAnalysis;

test('what a session did: shares per kind of task, lines, and calls per tool without slash commands', () => {
	const classified = { ...classifySessionTurns([{ messageText: 'fix the bug' }, { messageText: 'fix the error' }, { toolNames: ['task'] }]) };
	assert.deepEqual(syncActivity(analysis({ Edit: 2, Bash: 3, '__slash__secret-client': 1, __auto_compact__: 1, none: 0, 'a\nb': 1 }, { mcp__srv__run: 4, Bash: 1 }, {
		taskClassification: classified, editScope: { linesAdded: 12, linesRemoved: 0, languageUsage: { '.ts': { linesAdded: 12, linesRemoved: 0 } } },
	})), {
		tasks: { Debugging: 0.667, Delegation: 0.333 }, lines: { added: 12, removed: 0 }, tools: { Bash: 4, Edit: 2, 'a b': 1, mcp__srv__run: 4 },
	});
	// Lines that were not measured are not the same as 0, and no analysis is not "Conversation".
	assert.deepEqual(syncActivity(analysis({}, {})), { tasks: { Conversation: 1 } });
	assert.deepEqual(syncActivity(undefined), {});
});

test('what a session did is on the row of its last day, and survives being stored', () => {
	const activity = { tasks: { Coding: 1 }, lines: { added: 0, removed: 0 }, tools: { Bash: 2 } };
	const data = session({ '2026-10-01': 0.5, '2026-10-06': 0.5 });
	const rows = buildSessionUsageRows({ ...data, syncDetails: { activity } }, undefined, HOME, true);
	assert.deepEqual(rows.map(({ tasks, lines, tools }) => ({ tasks, lines, tools })), [{ tasks: undefined, lines: undefined, tools: undefined }, activity]);
	const file = { version: 1 as const, environment: { id: 'box-1', name: 'Box', type: 'container' }, month: '2026-10', updatedAt: '2026-10-06T00:00:00.000Z', rows };
	assert.deepEqual(parseUsageSyncFile(serializeUsageSyncFile(file)).rows, rows);
	for (const bad of [{ tasks: { Coding: -1 } }, { tools: ['Bash'] }, { lines: { added: 1 } }]) {
		assert.throws(() => parseUsageSyncFile(serializeUsageSyncFile({ ...file, rows: [{ ...rows[0], ...bad } as UsageSyncRow] })), JSON.stringify(bad));
	}
});
