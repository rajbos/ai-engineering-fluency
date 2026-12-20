/**
 * GitHub Copilot app Project sessions in the CLI's usage analysis: a Project session is counted per
 * period from its own days (src/sessionWindowSlice.ts), every other session exactly as before.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { calculateDailyStats, calculateDetailedStats, calculateRecentSessionSummaries, calculateUsageAnalysisStats } from '../helpers';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { disableCache } from '../cliCache';
import { dailyRollupsFromCliData, dailyRollupsFromCliDataWithSource, exactDailyBreakdown, emptyCopilotProjectSources, exactDailyModelUsage, hasClaudeCodeSessionId, hasCopilotCliSessionId, hasProjectSessionId, loadProjectSourcesFor, projectSliceRow } from '../copilotProjectSessions';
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

const CLAUDE_COORD = 'c2000000-0000-4000-8000-0000000000aa';
const CLAUDE_CHILD = 'a2000000-0000-4000-8000-0000000000bb';

/**
 * A Claude Code transcript with one turn 10 days ago and one turn today (both at local noon). The
 * earlier turn can use far more tokens and another model, as a long-running coordinator's days do.
 */
function writeTwoDayClaudeSession(root: string, id: string, earlierUsage = { input: 1000, model: 'claude-sonnet-4.5' }): string {
	const file = path.join(root, '.claude', 'projects', '-work-demo', `${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const today = new Date(); today.setHours(12, 0, 0, 0);
	const earlier = new Date(today.getTime() - 10 * 86_400_000);
	const base = { sessionId: id, cwd: '/work/demo', isSidechain: false };
	const turn = (at: Date, n: number, input: number, model: string) => [
		{ ...base, type: 'user', uuid: `u${n}`, timestamp: at.toISOString(), message: { role: 'user', content: `turn ${n}` } },
		{
			...base, type: 'assistant', uuid: `a${n}`, requestId: `req_${n}`, timestamp: new Date(at.getTime() + 1000).toISOString(),
			message: { id: `msg_${n}`, role: 'assistant', model, content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: 500 } },
		},
	];
	const lines = [
		...turn(earlier, 1, earlierUsage.input, earlierUsage.model),
		{ ...base, type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: new Date(earlier.getTime() + 2000).toISOString(), compactMetadata: { trigger: 'auto' } },
		...turn(today, 2, 1000, 'claude-sonnet-4.5'),
	];
	fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	return file;
}

test('calculateUsageAnalysisStats: a Claude Code coordinator (a session that started side sessions) shows only today\'s slice', async () => {
	disableCache();
	const file = writeTwoDayClaudeSession(fakeHome, CLAUDE_COORD);
	const childFile = path.join(fakeHome, '.claude', 'projects', '-work-demo', `${CLAUDE_CHILD}.jsonl`);
	fs.writeFileSync(childFile, '');
	const whole = await calculateUsageAnalysisStats([file], { loadCopilotProjectSources: emptyCopilotProjectSources });
	assert.equal(whole.todaySessions?.[0]?.interactions, 2, 'without project data the whole session is counted today, as before');

	const claudeMembership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: CLAUDE_COORD, projectName: 'Release coordinator', source: 'claude-code' };
	const claudeRecord: CopilotProjectRecord = {
		...record, sessionId: CLAUDE_COORD, name: 'Release coordinator',
		children: [{ sessionId: CLAUDE_CHILD, title: 'Side session', sessionType: null, createdAt: null, lastActivity: new Date().toISOString(), archived: false }],
	};
	const sources = await loadProjectSourcesFor([file], {
		copilot: async () => { throw new Error('data.db must not be read without a Copilot CLI session'); },
		claude: async () => ({ memberships: new Map([[CLAUDE_COORD, claudeMembership]]), records: [claudeRecord], childFiles: new Map([[CLAUDE_CHILD, childFile]]) }),
	});
	const sliced = await calculateUsageAnalysisStats([file], { loadCopilotProjectSources: async () => sources });
	const row = sliced.todaySessions?.[0];
	assert.ok(row);
	assert.equal(row.interactions, 1, 'only today\'s turn');
	assert.deepEqual(row.project, claudeMembership);
	assert.equal(row.latestChild?.name, 'Side session');
	assert.equal(row.latestChild?.sessionFile, childFile, 'an unanalysed child links to its transcript');
	assert.equal(row.periodSlice?.lifetimeActiveDays, 2);
	assert.equal(sliced.last30Days.sessions, 1);
	assert.equal(sliced.copilotProjects, undefined, 'the "Copilot projects" insight stays Copilot-only');
});

const CLAUDE_SKEWED = 'c2000000-0000-4000-8000-0000000000cc';

test('calculateUsageAnalysisStats: a Claude Code project day keeps its own turns and models, not its token share', async () => {
	disableCache();
	// 99% of the tokens and another model on the earlier day: a token-share split would give today
	// a fraction of two turns and a mix of both models.
	const file = writeTwoDayClaudeSession(fakeHome, CLAUDE_SKEWED, { input: 200_000, model: 'claude-opus-4.5' });
	const membership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: CLAUDE_SKEWED, projectName: 'Skewed', source: 'claude-code' };
	const stats = await calculateUsageAnalysisStats([file], { loadCopilotProjectSources: async () => ({ memberships: new Map([[CLAUDE_SKEWED, membership]]), records: [] }) });
	const row = stats.todaySessions?.[0];
	assert.ok(row);
	assert.equal(row.interactions, 1, 'today\'s own turn');
	assert.deepEqual(row.models, ['claude-sonnet-4.5'], 'only the model used today');
	assert.equal(row.inputTokens, 1000);
	assert.equal(row.outputTokens, 500);
	assert.equal(row.periodSlice?.lifetimeInteractions, 2);
});

const CLAUDE_TWO_MODELS = 'c2000000-0000-4000-8000-0000000000ee';

test('calculateDetailedStats / calculateDailyStats: a day that dates every call reports only its own models', async () => {
	disableCache();
	// Opus 10 days ago, Sonnet today: neither the period totals nor the chart days may mix them.
	const file = writeTwoDayClaudeSession(fakeHome, CLAUDE_TWO_MODELS, { input: 200_000, model: 'claude-opus-4.5' });
	const detailed = await calculateDetailedStats([file]);
	assert.deepEqual(Object.keys(detailed.today.modelUsage), ['claude-sonnet-4.5'], 'today\'s period has only today\'s model');
	assert.equal(detailed.today.modelUsage['claude-sonnet-4.5'].inputTokens, 1000);
	assert.deepEqual(Object.keys(detailed.last30Days.modelUsage).sort(), ['claude-opus-4.5', 'claude-sonnet-4.5']);
	const days = await calculateDailyStats([file]);
	const today = days.find(d => d.date === toLocalDayKey(new Date()));
	assert.ok(today, 'today has a chart day');
	assert.deepEqual(Object.keys(today.modelUsage), ['claude-sonnet-4.5'], 'the chart day has only that day\'s model');
	const earlier = days.find(d => d.date !== today.date);
	assert.deepEqual(Object.keys(earlier!.modelUsage), ['claude-opus-4.5']);
});

const CLAUDE_WOKEN = 'c2000000-0000-4000-8000-0000000000dd';

test('calculateUsageAnalysisStats: a project day with usage but no typed turn keeps its usage and counts as a session', async () => {
	disableCache();
	// A coordinator woken today by its side sessions: assistant usage today, no human turn today.
	const file = path.join(fakeHome, '.claude', 'projects', '-work-demo', `${CLAUDE_WOKEN}.jsonl`);
	const today = new Date(); today.setHours(12, 0, 0, 0);
	const earlier = new Date(today.getTime() - 10 * 86_400_000);
	const base = { sessionId: CLAUDE_WOKEN, cwd: '/work/demo', isSidechain: false };
	const assistant = (n: number, at: Date) => ({
		...base, type: 'assistant', uuid: `a${n}`, requestId: `req_${n}`, timestamp: at.toISOString(),
		message: { id: `msg_${n}`, role: 'assistant', model: 'claude-sonnet-4.5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1000, output_tokens: 500 } },
	});
	const lines = [
		{ ...base, type: 'user', uuid: 'u1', timestamp: earlier.toISOString(), message: { role: 'user', content: 'start the side sessions' } },
		assistant(1, new Date(earlier.getTime() + 1000)),
		assistant(2, today),
	];
	fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	const membership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: CLAUDE_WOKEN, projectName: 'Woken', source: 'claude-code' };
	const stats = await calculateUsageAnalysisStats([file], { loadCopilotProjectSources: async () => ({ memberships: new Map([[CLAUDE_WOKEN, membership]]), records: [] }) });
	assert.equal(stats.today.sessions, 1, 'the coordinator was active today');
	const row = stats.todaySessions?.[0];
	assert.equal(row?.outputTokens, 500, 'today\'s usage is kept');
	assert.equal(row?.interactions, 0, 'no turn is invented');
});

test('calculateRecentSessionSummaries: the desktop app\'s longer look-backs slice project sessions and link the latest child', async () => {
	disableCache();
	const file = writeTwoDayClaudeSession(fakeHome, CLAUDE_COORD);
	const childFile = path.join(fakeHome, '.claude', 'projects', '-work-demo', `${CLAUDE_CHILD}.jsonl`);
	fs.writeFileSync(childFile, '');
	const membership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: CLAUDE_COORD, projectName: 'Release coordinator', source: 'claude-code' };
	const claudeRecord: CopilotProjectRecord = {
		...record, sessionId: CLAUDE_COORD, name: 'Release coordinator',
		children: [{ sessionId: CLAUDE_CHILD, title: 'Side session', sessionType: null, createdAt: null, lastActivity: new Date().toISOString(), archived: false }],
	};
	const sources = { memberships: new Map([[CLAUDE_COORD, membership]]), records: [], claudeRecords: [claudeRecord], claudeChildFiles: new Map([[CLAUDE_CHILD, childFile]]) };
	const last7 = await calculateRecentSessionSummaries([file], 'last7', new Date(), { loadCopilotProjectSources: async () => sources });
	assert.equal(last7[0]?.interactions, 1, 'the 10-day-old turn is outside the last 7 days');
	assert.equal(last7[0]?.project?.source, 'claude-code');
	assert.equal(last7[0]?.latestChild?.sessionFile, childFile);
	const last90 = await calculateRecentSessionSummaries([file], 'last90', new Date(), { loadCopilotProjectSources: async () => sources });
	assert.equal(last90[0]?.interactions, 2);
	assert.equal(last90[0]?.periodSlice?.activeDays, 2);
	const plain = await calculateRecentSessionSummaries([file], 'last7', new Date(), { loadCopilotProjectSources: emptyCopilotProjectSources });
	assert.equal(plain[0]?.interactions, 2, 'without project data the whole session is listed, as before');
	assert.equal(plain[0]?.project, undefined);
});

test('loadProjectSourcesFor: reads each tool\'s project data only when a session of that tool is in the set', async () => {
	let copilotReads = 0, claudeReads = 0;
	const loaders = {
		copilot: async () => { copilotReads++; return { memberships: new Map(), records: [] }; },
		claude: async () => { claudeReads++; return { memberships: new Map(), records: [], childFiles: new Map() }; },
	};
	await loadProjectSourcesFor([path.join('/h', '.vscode', 'x.json')], loaders);
	assert.deepEqual([copilotReads, claudeReads], [0, 0]);
	await loadProjectSourcesFor([path.join('/h', '.claude', 'projects', 'p', `${CLAUDE_COORD}.jsonl`)], loaders);
	assert.deepEqual([copilotReads, claudeReads], [0, 1]);
	await loadProjectSourcesFor([path.join('/h', '.copilot', 'session-state', COORD, 'events.jsonl')], loaders);
	assert.deepEqual([copilotReads, claudeReads], [1, 1]);
	assert.equal(hasClaudeCodeSessionId(path.join('/h', '.claude', 'projects', 'p', CLAUDE_COORD, 'subagents', `${CLAUDE_CHILD}.jsonl`)), false);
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

test('import to CLI rollups: partial per-day charges are not scaled up; the cost is spread by token share', async () => {
	const { convertExtensionSessionEntry } = await import('../../../src/extensionSessionCache');
	const day = (tokens: number, cost: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 1, copilotExactCostDollars: cost, modelUsage: { m: { inputTokens: tokens, outputTokens: 0, sessions: 0 } } });
	const { data } = convertExtensionSessionEntry({
		tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 2, mtime: 1, size: 1, copilotExactCostDollars: 0.1,
		modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0 } },
		usageAnalysis: {} as never,
		dailyRollups: { '2026-12-01': day(600, 0.01), '2026-12-02': day(400, 0.03) },
	} as never, new Date(2026, 11, 20, 12));
	const { rollups, dated } = dailyRollupsFromCliDataWithSource(data, data.copilotNanoAiu * 1e-11);
	assert.equal(dated, true, 'the dated models are kept');
	assert.ok(Math.abs(rollups['2026-12-01'].copilotExactCostDollars! - 0.06) < 1e-12, `not 0.025: ${rollups['2026-12-01'].copilotExactCostDollars}`);
	assert.ok(Math.abs(rollups['2026-12-02'].copilotExactCostDollars! - 0.04) < 1e-12, `not 0.075: ${rollups['2026-12-02'].copilotExactCostDollars}`);
});

test('imported rollups at the 99% boundary are scaled to the session, through daily and period aggregation', async () => {
	const { addSessionToDailyStats } = await import('../../../src/statsHelpers');
	const { aggregateIntoPeriod, createEmptyPeriodStats } = await import('../analysis');
	const day = (tokens: number, cost: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 1, copilotExactCostDollars: cost, modelUsage: { m: { inputTokens: tokens, outputTokens: 0, sessions: 0 } } });
	const data = {
		file: 'x.jsonl', editorSource: 'Copilot CLI', lastModified: new Date(), copilotNanoAiu: 10_000_000_000,
		dailyFractions: { '2026-12-17': 0.6, '2026-12-18': 0.4 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 2,
		modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 1 } },
		dailyInteractions: { '2026-12-17': 1, '2026-12-18': 1 },
		dailyRollups: { '2026-12-17': day(594, 0.0594), '2026-12-18': day(396, 0.0396) },
	};
	const { rollups, dated } = dailyRollupsFromCliDataWithSource(data, 0.1);
	assert.equal(dated, true, '990 of 1,000 tokens: accepted');
	const sum = (pick: (r: (typeof rollups)[string]) => number) => Object.values(rollups).reduce((s, r) => s + pick(r), 0);
	assert.equal(sum(r => r.actualTokens), 1000);
	assert.equal(sum(r => r.modelUsage.m.inputTokens), 1000);
	assert.ok(Math.abs(sum(r => r.copilotExactCostDollars ?? 0) - 0.1) < 1e-12);

	const period = createEmptyPeriodStats();
	aggregateIntoPeriod(period, data as never, 1, 2, { dailyRollups: rollups, useDailyModelUsage: true });
	assert.equal(period.tokens, 1000, 'the period gets the session\'s tokens, not 990');
	assert.equal(period.modelUsage.m.inputTokens, 1000);

	const daily = exactDailyBreakdown(data as never);
	const map = new Map();
	addSessionToDailyStats(map, { editorType: 'Copilot CLI', tokens: 1000, interactions: 2, modelUsage: data.modelUsage, dailyFractions: data.dailyFractions, dailyInteractions: data.dailyInteractions, ...daily, file: 'x.jsonl' });
	const days = [...map.values()] as Array<{ tokens: number; modelUsage: Record<string, { inputTokens: number }> }>;
	assert.equal(days.reduce((s, d) => s + d.modelUsage.m.inputTokens, 0), 1000, 'daily model maps add up to the session');
	assert.ok(Math.abs(Object.values(daily.dailyExactCostDollars ?? {}).reduce((s, c) => s + c, 0) - 0.1) < 1e-12, 'daily charges add up to $0.10');
});

test('import to CLI rollups and periods: rollups that date no turns still carry the session\'s turns', async () => {
	const { convertExtensionSessionEntry } = await import('../../../src/extensionSessionCache');
	const { aggregateIntoPeriod, createEmptyPeriodStats } = await import('../analysis');
	const day = (tokens: number) => ({ tokens, actualTokens: tokens, thinkingTokens: 0, interactions: 0, modelUsage: { m: { inputTokens: tokens, outputTokens: 0, sessions: 0 } } });
	const { data } = convertExtensionSessionEntry({
		tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 3, mtime: 1, size: 1,
		modelUsage: { m: { inputTokens: 1000, outputTokens: 0, sessions: 0 } },
		usageAnalysis: {} as never,
		dailyRollups: { '2026-12-01': day(900), '2026-12-02': day(100) },
	} as never, new Date(2026, 11, 20, 12));
	const rollups = dailyRollupsFromCliData(data);
	assert.equal(Object.values(rollups).reduce((sum, r) => sum + r.interactions, 0), 3, 'three turns, not 0');
	const period = createEmptyPeriodStats();
	aggregateIntoPeriod(period, { ...data, file: 'x.jsonl', editorSource: 'Copilot CLI', lastModified: new Date() } as never, 1, undefined, { dailyRollups: rollups, useDailyModelUsage: true });
	assert.equal(period.sessions, 1);
	assert.equal(period.avgInteractionsPerSession, 3);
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

test('exactDailyModelUsage keeps imported rollups without usage records, so a chart day shows only its own models', async () => {
	const { addSessionToDailyStats } = await import('../../../src/statsHelpers');
	const modelUsage = {
		'opus-x': { inputTokens: 800, outputTokens: 100, sessions: 1 },
		'sonnet-x': { inputTokens: 90, outputTokens: 10, sessions: 1 },
	};
	const data = {
		dailyFractions: { '2026-12-17': 0.9, '2026-12-18': 0.1 }, tokens: 1000, actualTokens: 1000, thinkingTokens: 0, interactions: 2,
		modelUsage, dailyInteractions: { '2026-12-17': 1, '2026-12-18': 1 },
		dailyRollups: {
			'2026-12-17': { tokens: 900, actualTokens: 900, thinkingTokens: 0, interactions: 1, modelUsage: { 'opus-x': modelUsage['opus-x'] } },
			'2026-12-18': { tokens: 100, actualTokens: 100, thinkingTokens: 0, interactions: 1, modelUsage: { 'sonnet-x': modelUsage['sonnet-x'] } },
		},
	};
	const daily = exactDailyModelUsage(data);
	assert.deepEqual(Object.keys(daily?.['2026-12-18'] ?? {}), ['sonnet-x']);

	const map = new Map();
	addSessionToDailyStats(map, {
		editorType: 'Claude Code', tokens: 1000, interactions: 2, modelUsage,
		dailyFractions: data.dailyFractions, dailyInteractions: data.dailyInteractions, dailyModelUsage: daily, file: 'x.jsonl',
	});
	assert.deepEqual(Object.keys(map.get('2026-12-18').modelUsage), ['sonnet-x']);
	assert.deepEqual(Object.keys(map.get('2026-12-17').modelUsage), ['opus-x']);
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

const CLAUDE_TURN_ONLY = 'c2000000-0000-4000-8000-0000000000cc';

test('a prompt today on an old session counts its turn in periods, chart days and the look-back; an undated turn is kept', async () => {
	disableCache();
	// Usage only 10 days ago; today a prompt with no reply yet, then a turn whose timestamp is missing.
	const file = path.join(fakeHome, '.claude', 'projects', '-work-demo', `${CLAUDE_TURN_ONLY}.jsonl`);
	const today = new Date(); today.setHours(12, 0, 0, 0);
	const earlier = new Date(today.getTime() - 10 * 86_400_000);
	const base = { sessionId: CLAUDE_TURN_ONLY, cwd: '/work/demo', isSidechain: false };
	const lines = [
		{ ...base, type: 'user', uuid: 'u1', timestamp: earlier.toISOString(), message: { role: 'user', content: 'start' } },
		{ ...base, type: 'assistant', uuid: 'a1', requestId: 'req_1', timestamp: new Date(earlier.getTime() + 1000).toISOString(), message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4.5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 500 } } },
		{ ...base, type: 'user', uuid: 'u2', timestamp: today.toISOString(), message: { role: 'user', content: 'one more thing' } },
		{ ...base, type: 'user', uuid: 'u3', message: { role: 'user', content: 'and this' } },
	];
	fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
	const detailed = await calculateDetailedStats([file]);
	assert.equal(detailed.today.sessions, 1, 'today\'s turns count the session in today\'s period');
	assert.equal(detailed.today.tokens, 0, 'no tokens are moved onto today');
	assert.equal(detailed.today.avgInteractionsPerSession, 2, 'today\'s dated turn and the undated one after it');
	const days = await calculateDailyStats([file]);
	const todayEntry = days.find(d => d.date === toLocalDayKey(today));
	assert.equal(todayEntry?.interactions, 2);
	assert.equal(days.reduce((sum, d) => sum + d.interactions, 0), 3, 'every turn is on a day');
	const membership: CopilotProjectMembership = { role: 'coordinator', projectSessionId: CLAUDE_TURN_ONLY, projectName: 'Old', source: 'claude-code' };
	const rows = await calculateRecentSessionSummaries([file], 'last7', new Date(), { loadCopilotProjectSources: async () => ({ memberships: new Map([[CLAUDE_TURN_ONLY, membership]]), records: [] }) });
	assert.equal(rows.length, 1, 'the project stays in the look-back');
	assert.equal(rows[0].interactions, 2);
	assert.equal(rows[0].outputTokens, 0);
});
