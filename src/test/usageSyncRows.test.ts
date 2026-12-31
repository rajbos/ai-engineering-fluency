import test from 'node:test';
import * as assert from 'node:assert/strict';

import { parseUsageSyncFile, serializeUsageSyncFile } from '../usageSync';
import { buildSessionUsageRows, type SyncableSession } from '../usageSyncRows';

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
