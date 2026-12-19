/**
 * The shared "does this session count in window W" rule (src/sessionCounting.ts) and the
 * aggregations built on it (#2767): Details (`aggregatePeriodStats`), Chart (`buildChartData`)
 * and Efficiency (`computeCostAttribution`, `monthVolumeTotals`) report the same distinct count.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	countDistinctSessions, isSubAgentTranscriptPath, sessionContributesToTotals, lastActiveDayKey, last30DaysStartKey, opaqueSessionId,
	projectSliceCounting, sessionCountsAsSession, sessionCountsInWindow,
} from '../sessionCounting';
import { aggregatePeriodStats, addSessionToDailyStats, computeUtcDateRanges, sortedDailyStats, type SessionAggregateInput } from '../statsHelpers';
import { buildChartData } from '../chartDataBuilder';
import { computeCostAttribution, type EfficiencyDeps } from '../efficiencyAnalysis';
import { monthVolumeTotals } from '../efficiencyViewBuilder';
import { getTimeWindowStartDayKey } from '../timeWindows';
import type { DailyRollupEntry, DailyTokenStats, SessionFileCache } from '../types';

const NOW = new Date(2026, 5, 15, 12);
const RANGES = computeUtcDateRanges(NOW);
const MODEL = { m: { inputTokens: 60, outputTokens: 40, sessions: 0 } };
const chartDeps = {
	getRepoDisplayName: (r: string) => r,
	calculateEstimatedCost: () => 1,
	backendConfigured: false,
	compactNumbers: false,
	now: NOW,
};
const effDeps: EfficiencyDeps = { calculateEstimatedCost: () => 1, now: NOW };

function rollup(): DailyRollupEntry {
	return { tokens: 100, actualTokens: 0, thinkingTokens: 0, interactions: 1, modelUsage: structuredClone(MODEL) };
}

function session(file: string, days: string[], overrides: Partial<SessionFileCache> = {}): SessionAggregateInput {
	const dailyRollups: Record<string, DailyRollupEntry> = {};
	for (const day of days) { dailyRollups[day] = rollup(); }
	return {
		editorType: 'VS Code',
		mtime: NOW.getTime(), // every file was touched just now, whatever its events say
		sessionFile: file,
		sessionData: { tokens: 100 * days.length, actualTokens: 0, thinkingTokens: 0, interactions: days.length, modelUsage: structuredClone(MODEL), mtime: NOW.getTime(), dailyRollups, ...overrides } as SessionFileCache,
	};
}

/** The fixture: multi-day, single-day, zero-interaction, sub-agent transcript. */
function fixture(): SessionAggregateInput[] {
	return [
		session('/p/multi.jsonl', ['2026-06-05', '2026-06-10', '2026-06-14']),
		session('/p/single.jsonl', ['2026-06-15']),
		session('/p/empty.jsonl', ['2026-06-12'], { interactions: 0 }),
		session('/p/multi/subagents/agent-1.jsonl', ['2026-06-14']),
	];
}

test('sessionCountsAsSession: needs tokens, interactions and a non-sub-agent file', () => {
	assert.equal(sessionCountsAsSession({ tokens: 1, interactions: 1, file: '/p/s.jsonl' }), true);
	assert.equal(sessionCountsAsSession({ tokens: 0, interactions: 1 }), false);
	assert.equal(sessionCountsAsSession({ tokens: 1, interactions: 0 }), false);
	assert.equal(sessionCountsAsSession({ tokens: 1, interactions: 1, file: 'C:\\p\\s\\subagents\\a.jsonl' }), false);
	assert.equal(isSubAgentTranscriptPath('/p/subagents-notes/a.jsonl'), false);
});

test('sessionContributesToTotals: a sub-agent transcript with tokens feeds totals but is never a session (#2834)', () => {
	const sub = { tokens: 500, interactions: 0, file: '/p/s1/subagents/agent-1.jsonl' };
	assert.equal(sessionContributesToTotals(sub), true);
	assert.equal(sessionCountsAsSession(sub), false);
	assert.equal(sessionContributesToTotals({ ...sub, tokens: 0 }), false);
	assert.equal(sessionContributesToTotals({ tokens: 500, interactions: 0, file: '/p/s1.jsonl' }), false);
	assert.equal(sessionContributesToTotals({ tokens: 500, interactions: 2, file: '/p/s1.jsonl' }), true);
});

test('sessionCountsInWindow: decided by event days, not file mtime', () => {
	const start = last30DaysStartKey(NOW);
	assert.equal(start, '2026-05-17');
	assert.equal(start, getTimeWindowStartDayKey('last30', NOW), 'the same 30-date window every view uses');
	const base = { tokens: 1, interactions: 1 };
	assert.equal(sessionCountsInWindow({ ...base, activeDayKeys: ['2026-03-01', '2026-06-01'] }, start), true);
	assert.equal(sessionCountsInWindow({ ...base, activeDayKeys: ['2026-03-01'] }, start), false, 'old events, recently touched file');
	assert.equal(sessionCountsInWindow({ ...base, activeDayKeys: ['2026-05-16'] }, start), false, 'one day before the window');
	assert.equal(lastActiveDayKey(['2026-06-01', '2026-06-03', '2026-06-02']), '2026-06-03');
});

test('opaqueSessionId is stable, short and does not contain the path', () => {
	assert.equal(opaqueSessionId('/p/a.jsonl'), opaqueSessionId('/p/a.jsonl'));
	assert.notEqual(opaqueSessionId('/p/a.jsonl'), opaqueSessionId('/p/b.jsonl'));
	assert.doesNotMatch(opaqueSessionId('/p/a.jsonl'), /[/.]/);
});

test('Details, Chart and Efficiency report the same distinct session count for the window', () => {
	const result = aggregatePeriodStats(fixture(), RANGES);
	// Details: multi-day once + single-day; zero-interaction and sub-agent are not sessions.
	assert.equal(result.last30DaysStats.sessions, 2);

	const days = sortedDailyStats(result.dailyStatsMap);
	assert.equal(countDistinctSessions(days), 2, 'distinct sessions across the days');
	assert.equal(days.reduce((sum, d) => sum + d.sessions, 0), 4, 'the per-day series keeps active sessions per day (3 days + 1)');

	const chart = buildChartData(days, chartDeps);
	assert.equal(chart.periods.day.totalSessions, 2, 'Chart total is the distinct count, not the sum of per-day counts');
	assert.equal(chart.periods.day.sessionsData.reduce((a, b) => a + b, 0), 4);

	const attribution = computeCostAttribution(days, days, effDeps);
	assert.equal(attribution?.cur.sessions, 2, 'Efficiency Cost Attribution');
	assert.equal(monthVolumeTotals(days, '2026-06', effDeps).sessions, 2, 'Efficiency month volume');
});

test('addSessionToDailyStats counts a multi-day session once in the window and skips non-sessions', () => {
	const map = new Map<string, DailyTokenStats>();
	const common = { editorType: 'CLI', modelUsage: structuredClone(MODEL) };
	addSessionToDailyStats(map, { ...common, tokens: 100, interactions: 2, dailyFractions: { '2026-06-14': 0.5, '2026-06-15': 0.5 }, file: '/p/a.jsonl' });
	addSessionToDailyStats(map, { ...common, tokens: 50, interactions: 1, dailyFractions: { '2026-06-15': 1 }, file: '/p/a/subagents/x.jsonl' });
	const days = sortedDailyStats(map);
	assert.equal(countDistinctSessions(days), 1);
	assert.equal(days[1].tokens, 100, 'the sub-agent transcript still adds its tokens (50 + half of the parent)');
	assert.equal(days[1].sessions, 1);
});

test('countDistinctSessions falls back to per-day counts for stats without session ids', () => {
	assert.equal(countDistinctSessions([{ sessions: 2 }, { sessions: 3 }]), 5);
	assert.equal(countDistinctSessions([{ sessions: 2, sessionIds: ['a', 'b'] }, { sessions: 1, sessionIds: ['b'] }]), 2);
});

test('projectSliceCounting: a slice is judged by the whole session, so a token-only or turn-only day still counts', () => {
	const lifetime = { tokens: 10_000, interactions: 3 };
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 400, interactions: 0 }), { contributes: true, countsAsSession: false }, 'calls that ran past midnight: usage counts, no session');
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 0, interactions: 2 }), { contributes: true, countsAsSession: true }, 'turns with no recorded tokens');
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 400, interactions: 1 }), { contributes: true, countsAsSession: true });
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 0, interactions: 0 }), { contributes: false, countsAsSession: false });
	assert.deepEqual(projectSliceCounting({ tokens: 0, interactions: 3 }, { tokens: 0, interactions: 3 }), { contributes: false, countsAsSession: false }, 'a session without tokens is not one');
	assert.deepEqual(projectSliceCounting({ tokens: 500, interactions: 1, file: '/h/.claude/projects/p/s/subagents/agent-1.jsonl' }, { tokens: 500, interactions: 1 }).countsAsSession, false, 'a sub-agent transcript never counts as a session');
});

test('projectSliceCounting: a slice with only a charge contributes it, without counting a session', () => {
	const lifetime = { tokens: 10_000, interactions: 3 };
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 0, interactions: 0, exactCostDollars: 0.09 }), { contributes: true, countsAsSession: false });
	assert.deepEqual(projectSliceCounting(lifetime, { tokens: 0, interactions: 0, exactCostDollars: 0 }), { contributes: false, countsAsSession: false });
});
