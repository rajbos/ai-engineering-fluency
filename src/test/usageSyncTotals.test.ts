import test from 'node:test';
import * as assert from 'node:assert/strict';

import { aggregatePeriodStats, computeUtcDateRanges } from '../statsHelpers';
import type { DailyTokenStats } from '../types';
import type { UsageSyncEnvironment, UsageSyncRow } from '../usageSync';
import type { SyncedUsageCopy } from '../usageSyncReport';
import { addSyncedSessions, syncedSessionsElsewhere, withSyncedDays } from '../usageSyncTotals';

const LAPTOP: UsageSyncEnvironment = { id: 'laptop-1', name: 'Laptop', type: 'local' };
const BOX: UsageSyncEnvironment = { id: 'box-1', name: 'Box', type: 'container' };
const NOW = new Date(2026, 11, 20, 12);

function row(session: string, day: string, tokens: number, extra: Partial<UsageSyncRow> = {}): UsageSyncRow {
	return { session, day, editor: 'Claude Code', interactions: 1, tokens, costUsd: tokens / 100, models: { m: { inputTokens: tokens, outputTokens: 0, cachedReadTokens: 1 } }, ...extra };
}

function copyOf(...files: Array<[UsageSyncEnvironment, UsageSyncRow[]]>): SyncedUsageCopy {
	return {
		repository: 'o/r',
		files: Object.fromEntries(files.map(([environment, rows], i) => [`file-${i}`, { sha: String(i), file: { version: 1 as const, environment, month: '2026-12', updatedAt: '2026-12-20T00:00:00.000Z', rows } }])),
	};
}

const sessionsOf = (rows: UsageSyncRow[]) => syncedSessionsElsewhere(copyOf([BOX, rows]), new Set());
const emptyTotals = () => aggregatePeriodStats([], computeUtcDateRanges(NOW));

test('a session this machine has is left out, and one that two environments uploaded is counted once', () => {
	const copy = copyOf([LAPTOP, [row('mine', '2026-12-20', 10), row('shared', '2026-12-20', 5)]], [BOX, [row('shared', '2026-12-20', 7), row('theirs', '2026-12-19', 3)]]);
	const found = syncedSessionsElsewhere(copy, new Set(['mine']));
	assert.deepEqual(found.map(({ id, rows }) => [id, rows.map(r => r.tokens)]).sort(), [['shared', [7]], ['theirs', [3]]]);
});

test('sessions count once in each period they have a day in, and sub-agents only add usage', () => {
	const totals = emptyTotals();
	const added = addSyncedSessions(totals, sessionsOf([
		row('a', '2026-11-30', 1), row('a', '2026-12-19', 10), row('a', '2026-12-20', 100, { thinkingTokens: 40 }),
		row('agent', '2026-12-20', 1000, { parent: 'a' }), row('old', '2026-10-31', 5000),
	]), computeUtcDateRanges(NOW));
	assert.deepEqual(added, {
		today: { sessions: 1, tokens: 1100, costUsd: 11 }, month: { sessions: 1, tokens: 1110, costUsd: 11.1 },
		lastMonth: { sessions: 1, tokens: 1, costUsd: 0.01 }, last30Days: { sessions: 1, tokens: 1111, costUsd: added.last30Days.costUsd },
	});
	const { todayStats, last30DaysStats } = totals;
	assert.deepEqual([todayStats.tokens, todayStats.sessions, todayStats.thinkingTokens, todayStats.cachedTokens, todayStats.modelUsage.m.inputTokens], [1100, 1, 40, 2, 1100]);
	assert.deepEqual(last30DaysStats.editorUsage, { 'Claude Code': { tokens: 1111, sessions: 1, interactions: 4 } });
	assert.deepEqual([todayStats.estimatedTokens, todayStats.actualTokens], [0, 0], 'the service overhead stays a figure of this machine');
	assert.equal(totals.dailyStatsMap.size, 0, 'the days stay local');
});

test('Copilot keeps the uploaded cost; other tools are estimated from their models', () => {
	const totals = emptyTotals();
	addSyncedSessions(totals, sessionsOf([row('a', '2026-12-20', 100), row('b', '2026-12-20', 200, { editor: 'Copilot CLI' })]), computeUtcDateRanges(NOW));
	assert.equal(totals.todayStats.exactCopilotCostDollars, 2);
	assert.deepEqual(totals.todayStats.modelUsageNoExact, {}, 'no Copilot usage is estimated on top');
});

test('an uploaded name cannot reach the object prototype', () => {
	const found = sessionsOf([row('a', '2026-12-20', 1, { editor: '__proto__' })]);
	assert.equal(found[0].editor, 'Unknown');
});

test('days are added to a copy, under the repository name this machine uses, without a kind of task', () => {
	const local: DailyTokenStats[] = [{
		date: '2026-12-20', tokens: 50, sessions: 1, interactions: 2, modelUsage: {}, editorUsage: { 'Claude Code': { tokens: 50, sessions: 1 } },
		repositoryUsage: { 'https://github.com/Octo/App.git': { tokens: 50, sessions: 1 } }, taskCategoryUsage: { Testing: { tokens: 50, sessions: 1 } },
	}];
	const before = structuredClone(local);
	const days = withSyncedDays(local, sessionsOf([
		row('a', '2026-12-18', 5), row('a', '2026-12-20', 100, { repository: 'github.com/octo/app' }),
		row('agent', '2026-12-20', 7, { parent: 'a', repository: 'github.com/octo/other' }),
	]));
	assert.deepEqual(days.map(day => [day.date, day.tokens, day.sessions]), [['2026-12-18', 5, 1], ['2026-12-20', 157, 2]]);
	assert.deepEqual(days[1].repositoryUsage, { 'https://github.com/Octo/App.git': { tokens: 150, sessions: 2 }, 'github.com/octo/other': { tokens: 7, sessions: 0 } });
	assert.deepEqual(days[1].taskCategoryUsage, { Testing: { tokens: 50, sessions: 1 } });
	assert.deepEqual(local, before, 'the stored days are not changed');
	assert.equal(withSyncedDays(local, []), local);
});

test('kind of task is split over the days and lines land on the last one; without an upload the task stays unknown', () => {
	const days = withSyncedDays([], sessionsOf([
		row('a', '2026-12-18', 100), row('a', '2026-12-20', 300, { tasks: { Coding: 0.25, Testing: 0.75, 'Newer kind': 1 }, lines: { added: 8, removed: 3 }, repository: 'github.com/octo/app' }),
		row('old', '2026-12-20', 50),
	]));
	assert.deepEqual(days.map(day => [day.date, day.tokens, day.taskCategoryTokens, day.linesAdded, day.linesRemoved]), [
		['2026-12-18', 100, { Coding: 25, Testing: 75 }, undefined, undefined],
		['2026-12-20', 350, { Coding: 75, Testing: 225 }, 8, 3],
	]);
	assert.deepEqual(days[1].taskCategoryUsage, { Testing: { tokens: 300, sessions: 1 } });
	assert.equal(days[1].repositoryUsage['github.com/octo/app'].linesAdded, 8);
});
