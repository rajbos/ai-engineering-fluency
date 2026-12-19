/**
 * GitHub Copilot app Project sessions in the CLI's usage analysis: a Project session is counted per
 * period from its own days (src/sessionWindowSlice.ts), every other session exactly as before.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateUsageAnalysisStats } from '../helpers';
import { disableCache } from '../cliCache';
import { dailyRollupsFromCliData, dailyRollupsFromCliDataWithSource, emptyCopilotProjectSources, hasCopilotCliSessionId } from '../copilotProjectSessions';
import type { CopilotProjectMembership, CopilotProjectRecord } from '../../../src/types';

// HOME/USERPROFILE point at a scratch dir, so nothing reads the developer's real ~/.copilot stores.
const fakeHome = fs.mkdtempSync(path.join(__dirname, '..', 'project-home-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

const COORD = 'c0000000-0000-4000-8000-0000000000aa';

/** A Copilot CLI event log with one turn 10 days ago and one turn today (both at local noon). */
function writeTwoDaySession(root: string): string {
	const file = path.join(root, '.copilot', 'session-state', COORD, 'events.jsonl');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const today = new Date(); today.setHours(12, 0, 0, 0);
	const earlier = new Date(today.getTime() - 10 * 86_400_000);
	const turn = (at: Date, n: number) => [
		{ type: 'user.message', data: { content: `turn ${n}` }, id: `u${n}`, timestamp: at.toISOString() },
		{ type: 'assistant.message', data: { model: 'claude-sonnet-4.5', outputTokens: 500, content: 'done' }, id: `a${n}`, timestamp: new Date(at.getTime() + 1000).toISOString() },
	];
	const events = [
		{ type: 'session.start', data: { sessionId: COORD, selectedModel: 'claude-sonnet-4.5', startTime: earlier.toISOString() }, id: 's', timestamp: earlier.toISOString() },
		...turn(earlier, 1),
		{ type: 'session.compaction_complete', data: { success: true, outcome: 'applied', messagesRemoved: 12 }, id: 'c1', timestamp: new Date(earlier.getTime() + 2000).toISOString() },
		...turn(today, 2),
	];
	fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
	return file;
}

const membership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: COORD, projectName: 'Long project' };
const record: CopilotProjectRecord = {
	sessionId: COORD, name: 'Long project', createdAt: null, lastActivity: new Date().toISOString(), archived: false, running: false,
	onboardingState: null, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, handoffs: 0, activeSubscriptions: 0,
	children: [{ sessionId: 'a0000000-0000-4000-8000-0000000000bb', title: 'Newest child', sessionType: 'project', createdAt: null, lastActivity: new Date().toISOString(), archived: false }],
};

test('calculateUsageAnalysisStats: a Project coordinator shows only today\'s slice under Today', async () => {
	disableCache();
	{
		const file = writeTwoDaySession(fakeHome);
		const whole = await calculateUsageAnalysisStats([file], { loadCopilotProjectSources: emptyCopilotProjectSources });
		assert.equal(whole.todaySessions?.[0]?.interactions, 2, 'without Project data the whole session is counted today, as before');
		assert.equal(whole.todaySessions?.[0]?.project, undefined);

		const sliced = await calculateUsageAnalysisStats([file], {
			loadCopilotProjectSources: async () => ({ memberships: new Map([[COORD, membership]]), records: [record] }),
		});
		const row = sliced.todaySessions?.[0];
		assert.ok(row, 'the coordinator is listed today');
		assert.equal(row.interactions, 1, 'only today\'s turn');
		assert.deepEqual(row.project, membership);
		assert.equal(row.latestChild?.name, 'Newest child', 'the CLI also links a coordinator to its newest child');
		assert.equal(sliced.recentSessions?.last30[0]?.latestChild?.name, 'Newest child', 'in the lookbacks too');
		assert.equal(row.periodSlice?.activeDays, 1);
		assert.equal(row.periodSlice?.lifetimeActiveDays, 2);
		assert.equal(row.periodSlice?.lifetimeInteractions, 2);
		assert.equal(sliced.today.sessions, 1);
		assert.equal(sliced.last30Days.sessions, 1, 'still one session over 30 days');
		assert.equal(sliced.recentSessions?.last30[0]?.interactions, 2, 'the 30-day lookback shows both days');
		assert.equal(sliced.copilotProjects?.[0]?.name, 'Long project');
		assert.equal(sliced.copilotProjects?.[0]?.activeDays, 2);
		assert.equal(sliced.copilotProjects?.[0]?.sessionFile, file);
		assert.equal(sliced.copilotProjects?.[0]?.compactions, 1, 'Copilot CLI compactions are counted');
	}
});

test('dailyRollupsFromCliData: one rollup per attributed day; hasCopilotCliSessionId matches only Copilot CLI paths', () => {
	const rollups = dailyRollupsFromCliData({
		dailyFractions: { '2026-12-01': 0.75, '2026-12-18': 0.25, '2026-12-02': 0 }, tokens: 400, actualTokens: 400, thinkingTokens: 0, interactions: 4,
		modelUsage: { m: { inputTokens: 300, outputTokens: 100, sessions: 1 } },
	});
	assert.deepEqual(Object.keys(rollups).sort(), ['2026-12-01', '2026-12-18']);
	const counted = dailyRollupsFromCliData({
		dailyFractions: { '2026-12-01': 0.99, '2026-12-18': 0.01 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 100,
		modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 1 } }, dailyInteractions: { '2026-12-01': 1, '2026-12-18': 99 },
	});
	assert.equal(counted['2026-12-18'].interactions, 99, 'token-share fractions (oversized logs) use the counted turns per day');
	assert.equal(counted['2026-12-01'].interactions, 1);
	assert.equal(rollups['2026-12-01'].interactions, 3);
	assert.equal(rollups['2026-12-18'].tokens, 100);
	assert.equal(hasCopilotCliSessionId(path.join('/h/.copilot/session-state', COORD, 'events.jsonl')), true);
	assert.equal(hasCopilotCliSessionId('/h/.claude/projects/p/x.jsonl'), false);
});

test('dailyRollupsFromCliDataWithSource treats an empty imported map as absent', () => {
	const result = dailyRollupsFromCliDataWithSource({
		dailyFractions: { '2026-12-18': 1 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 2,
		modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 1 } }, dailyRollups: {},
	}, 0.1);

	assert.equal(result.dated, false);
	assert.equal(result.rollups['2026-12-18'].modelUsage.m.inputTokens, 900);
	assert.equal(result.rollups['2026-12-18'].copilotExactCostDollars, 0.1);
});

test('dailyRollupsFromCliDataWithSource ignores imported rollups that miss part of the session', () => {
	const result = dailyRollupsFromCliDataWithSource({
		dailyFractions: { '2026-12-18': 1 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 2,
		modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 1 } },
		dailyRollups: { '2026-12-18': { tokens: 400, actualTokens: 400, thinkingTokens: 0, interactions: 2, copilotExactCostDollars: 0.04, modelUsage: { m: { inputTokens: 360, outputTokens: 40, sessions: 0 } } } },
	}, 0.1);
	assert.equal(result.dated, false, '400 of 1,000 tokens: not a dated split of the session');
	assert.equal(result.rollups['2026-12-18'].modelUsage.m.inputTokens, 900, 'the session\'s own models, not the partial rollup\'s');
	assert.equal(result.rollups['2026-12-18'].copilotExactCostDollars, 0.1);
});

test('import to project-slice rollups: imported turns never add up to more than the session\'s', async () => {
	const { convertExtensionSessionEntry } = await import('../../../src/extensionSessionCache');
	const usage = { m: { inputTokens: 450, outputTokens: 50, sessions: 0 } };
	const { data } = convertExtensionSessionEntry({
		tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 3, mtime: 1, size: 1,
		modelUsage: { m: { inputTokens: 900, outputTokens: 100, sessions: 0 } },
		usageAnalysis: {} as never,
		dailyRollups: {
			'2026-12-01': { tokens: 500, actualTokens: 500, thinkingTokens: 0, interactions: 4, modelUsage: usage },
			'2026-12-02': { tokens: 500, actualTokens: 500, thinkingTokens: 0, interactions: 2, modelUsage: usage },
		},
	} as never, new Date(2026, 11, 20, 12));
	const rollups = dailyRollupsFromCliData(data);
	assert.equal(Object.values(rollups).reduce((sum, r) => sum + r.interactions, 0), 3, 'three turns, not the snapshot\'s six');
	assert.equal(rollups['2026-12-01'].interactions, 2);
});

test('usageRecordsSplitTheTotal: the records\' day split is kept when they account for the chosen total, whatever source won', async () => {
	const { usageRecordsSplitTheTotal } = await import('../../../src/cliUsageRecords');
	const days = { '2026-12-01': { actualTokens: 9_000 }, '2026-12-18': { actualTokens: 1_000 } };
	assert.equal(usageRecordsSplitTheTotal(days, 10_000), true, 'outside billing with the same total keeps the split');
	assert.equal(usageRecordsSplitTheTotal(days, 10_050), true, 'within rounding');
	assert.equal(usageRecordsSplitTheTotal(days, 40_000), false, 'records covering a quarter would misplace the rest');
	assert.equal(usageRecordsSplitTheTotal({}, 10_000), false);
});
