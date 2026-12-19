/**
 * GitHub Copilot app Project sessions in the CLI's usage analysis: a Project session is counted per
 * period from its own days (src/sessionWindowSlice.ts), every other session exactly as before.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateDetailedStats, calculateRecentSessionSummaries, calculateUsageAnalysisStats } from '../helpers';
import { disableCache } from '../cliCache';
import { dailyRollupsFromCliData, dailyRollupsFromCliDataWithSource, emptyCopilotProjectSources, hasCopilotCliSessionId, hasProjectSessionId, projectSliceRow } from '../copilotProjectSessions';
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

test('usageRecordsSplitTheTotal: the records\' day split is kept when they account for the chosen total, whatever source won', async () => {
	const { usageRecordsSplitTheTotal } = await import('../../../src/cliUsageRecords');
	const days = { '2026-12-01': { actualTokens: 9_000 }, '2026-12-18': { actualTokens: 1_000 } };
	assert.equal(usageRecordsSplitTheTotal(days, 10_000), true, 'outside billing with the same total keeps the split');
	assert.equal(usageRecordsSplitTheTotal(days, 10_050), true, 'within rounding');
	assert.equal(usageRecordsSplitTheTotal(days, 40_000), false, 'records covering a quarter would misplace the rest');
	assert.equal(usageRecordsSplitTheTotal({}, 10_000), false);
});

// ── Mistral Vibe desktop coordinators (src/vibeProjects.ts) ──────────────────

const VIBE_COORD = 'b0000000-0000-4000-8000-0000000000c1';
const VIBE_CHILD = 'b0000000-0000-4000-8000-0000000000c2';

/** A synthetic Vibe unified-store session with entries on the given local-noon dates. */
function writeVibeSession(vibeHome: string, id: string, meta: Record<string, unknown>, days: Date[], tokens: number): string {
	const dir = path.join(vibeHome, 'logs', 'session', 'unified', id);
	fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
	fs.mkdirSync(path.join(dir, 'chunks'));
	fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, config: { active_model: 'mistral-medium-3-5' }, start_time: days[0].toISOString(), end_time: days[days.length - 1].toISOString(), ...meta }));
	const entries = days.flatMap((at, n) => [
		{ id: `${id}-u${n}`, type: 'message', role: 'user', source: 'turn_start', createdAt: at.getTime(), content: [{ type: 'text', text: `turn ${n}` }] },
		{ id: `${id}-a${n}`, type: 'message', role: 'assistant', source: 'harness', createdAt: at.getTime() + 1000, content: [{ type: 'text', text: 'done' }] },
	]);
	fs.writeFileSync(path.join(dir, 'chunks', 'c1.json'), JSON.stringify(entries));
	const usage = { inputTokens: tokens - 100, outputTokens: 100, cachedInputTokens: 0, totalTokens: tokens };
	fs.writeFileSync(path.join(dir, 'journal', '0000000000000001.jsonl'), JSON.stringify({ type: 'projection_delta', payload: { delta: [{ op: 'set_envelope', state: { session: { contextUsage: usage } } }] } }) + '\n');
	return path.join(dir, 'meta.json');
}

test('calculateUsageAnalysisStats: a Vibe desktop coordinator shows only today\'s slice and links its child', async () => {
	disableCache();
	const vibeHome = path.join(fakeHome, '.vibe');
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = vibeHome;
	try {
		const today = new Date(); today.setHours(12, 0, 0, 0);
		const earlier = new Date(today.getTime() - 10 * 86_400_000);
		const coord = writeVibeSession(vibeHome, VIBE_COORD, { title: 'Vibe plan', started_session_ids: [VIBE_CHILD] }, [earlier, today], 10_000);
		const child = writeVibeSession(vibeHome, VIBE_CHILD, { title: 'Vibe child', started_by_session_id: VIBE_COORD }, [today], 2_000);
		assert.equal(hasProjectSessionId(coord), true);

		const stats = await calculateUsageAnalysisStats([coord, child]);
		const row = stats.todaySessions?.find(r => r.filePath === coord);
		assert.ok(row, 'the coordinator is listed today');
		assert.equal(row.interactions, 1, 'only today\'s turn');
		assert.equal(row.totalTokens, 5_000, 'half the coordinator\'s tokens: one of its two active days');
		assert.deepEqual(row.project, { role: 'coordinator', projectSessionId: VIBE_COORD, projectName: 'Vibe plan', source: 'mistralvibe' });
		assert.equal(row.latestChild?.sessionFile, child);
		assert.equal(row.periodSlice?.lifetimeActiveDays, 2);
		const childRow = stats.todaySessions?.find(r => r.filePath === child);
		assert.equal(childRow?.project?.role, 'child');
		const project = stats.copilotProjects?.find(p => p.source === 'mistralvibe');
		assert.equal(project?.name, 'Vibe plan');
		assert.equal(project?.childCount, 1);
		assert.equal(project?.activeDays, 2);
	} finally {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
	}
});

test('calculateRecentSessionSummaries: a Vibe coordinator row holds only its days inside the look-back, with badge and latest child', async () => {
	disableCache();
	const vibeHome = path.join(fakeHome, '.vibe-recent');
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = vibeHome;
	try {
		const today = new Date(); today.setHours(12, 0, 0, 0);
		const earlier = new Date(today.getTime() - 10 * 86_400_000);
		const old = new Date(today.getTime() - 120 * 86_400_000);
		const coord = writeVibeSession(vibeHome, VIBE_COORD, { title: 'Vibe plan', started_session_ids: [VIBE_CHILD] }, [old, earlier, today], 9_000);
		const child = writeVibeSession(vibeHome, VIBE_CHILD, { title: 'Vibe child', started_by_session_id: VIBE_COORD }, [today], 2_000);
		const rows = await calculateRecentSessionSummaries([coord, child], 'last90');
		const row = rows.find(r => r.filePath === coord);
		assert.ok(row, 'the coordinator is listed');
		assert.equal(row.interactions, 2, 'the turn 120 days ago is outside the look-back');
		assert.equal(row.totalTokens, 6_000, 'two of its three active days');
		assert.equal(row.project?.role, 'coordinator');
		assert.equal(row.periodSlice?.activeDays, 2);
		assert.equal(row.periodSlice?.lifetimeActiveDays, 3);
		assert.equal(row.latestChild?.sessionFile, child);
		assert.equal(rows.find(r => r.filePath === child)?.project?.role, 'child');
	} finally {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
	}
});

test('dailyRollupsFromCliData: counted turns keep a day without tokens; dated compactions go on their day', () => {
	const rollups = dailyRollupsFromCliData({
		dailyFractions: { '2026-11-02': 1 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 1, modelUsage: {},
		// One prompt on the 1st answered on the 2nd: one turn, not two.
		dailyInteractions: { '2026-11-01': 1 },
		dailyCompactions: { '2026-11-02': 1, '2026-11-05': 2 },
	});
	assert.equal(rollups['2026-11-01'].interactions, 1);
	assert.equal(rollups['2026-11-01'].tokens, 0);
	assert.equal(rollups['2026-11-02'].interactions, 0);
	assert.equal(rollups['2026-11-02'].tokens, 1000);
	assert.equal(rollups['2026-11-02'].compactions, 1);
	assert.equal(rollups['2026-11-05'].compactions, 2);
	assert.equal(Object.values(rollups).reduce((s, r) => s + r.interactions, 0), 1);
});

test('a Vibe coordinator with a prompt today and model work long ago: today keeps the turn in every view', async () => {
	disableCache();
	const vibeHome = path.join(fakeHome, '.vibe-prompt-only');
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = vibeHome;
	try {
		const today = new Date(); today.setHours(12, 0, 0, 0);
		const old = new Date(today.getTime() - 100 * 86_400_000);
		// Both turns have their answer on the old day; today only has a new prompt (no answer yet).
		const coord = writeVibeSession(vibeHome, VIBE_COORD, { title: 'Vibe plan', started_session_ids: [VIBE_CHILD] }, [old], 4_000);
		const chunk = path.join(path.dirname(coord), 'chunks', 'c1.json');
		const entries = JSON.parse(fs.readFileSync(chunk, 'utf8')) as unknown[];
		entries.push({ id: 'late-prompt', type: 'message', role: 'user', source: 'turn_start', createdAt: today.getTime(), content: [{ type: 'text', text: 'and now?' }] });
		fs.writeFileSync(chunk, JSON.stringify(entries));
		const child = writeVibeSession(vibeHome, VIBE_CHILD, { title: 'Vibe child', started_by_session_id: VIBE_COORD }, [old], 1_000);

		const rows = await calculateRecentSessionSummaries([coord, child], 'last90');
		const row = rows.find(r => r.filePath === coord);
		assert.ok(row, 'listed although its token day is outside the look-back');
		assert.equal(row.interactions, 1);
		assert.equal(row.totalTokens, 0);

		const usage = await calculateUsageAnalysisStats([coord, child]);
		assert.equal(usage.today.sessions, 1, 'the turn-only slice counts in Today');

		const detailed = await calculateDetailedStats([coord, child]);
		assert.equal(detailed.today.sessions, 1, 'Detailed Stats keep the prompt-only day');
		assert.equal(detailed.today.tokens, 0);
	} finally {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
	}
});

test('projectSliceRow: a window with only a compaction-only day gives no Recent Sessions row', () => {
	const cache = {
		tokens: 400, actualTokens: 400, thinkingTokens: 0, interactions: 4, modelUsage: {},
		dailyRollups: {
			'2026-11-01': { tokens: 400, actualTokens: 400, thinkingTokens: 0, interactions: 4, modelUsage: {} },
			'2026-11-02': { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: 1 },
		},
	} as unknown as Parameters<typeof projectSliceRow>[1];
	const project = { projectId: 'p1', role: 'coordinator' } as unknown as Parameters<typeof projectSliceRow>[2];
	const row = (startKey: string) => projectSliceRow('/x/session.json', cache, project, { startKey }, 'Mistral Vibe', '2026-11-02T10:00:00Z', {});
	assert.equal(row('2026-11-02'), null);
	assert.equal(row('2026-11-01')?.periodSlice?.activeDays, 1, 'the compaction-only day adds no active day');
});
