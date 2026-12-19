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
import { dailyRollupsFromCliData, emptyCopilotProjectSources, hasClaudeCodeSessionId, hasCopilotCliSessionId, loadProjectSourcesFor } from '../copilotProjectSessions';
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

/** A Claude Code transcript with one turn 10 days ago and one turn today (both at local noon). */
function writeTwoDayClaudeSession(root: string, id: string): string {
	const file = path.join(root, '.claude', 'projects', '-work-demo', `${id}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const today = new Date(); today.setHours(12, 0, 0, 0);
	const earlier = new Date(today.getTime() - 10 * 86_400_000);
	const base = { sessionId: id, cwd: '/work/demo', isSidechain: false };
	const turn = (at: Date, n: number) => [
		{ ...base, type: 'user', uuid: `u${n}`, timestamp: at.toISOString(), message: { role: 'user', content: `turn ${n}` } },
		{
			...base, type: 'assistant', uuid: `a${n}`, requestId: `req_${n}`, timestamp: new Date(at.getTime() + 1000).toISOString(),
			message: { id: `msg_${n}`, role: 'assistant', model: 'claude-sonnet-4.5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1000, output_tokens: 500 } },
		},
	];
	const lines = [
		...turn(earlier, 1),
		{ ...base, type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: new Date(earlier.getTime() + 2000).toISOString(), compactMetadata: { trigger: 'auto' } },
		...turn(today, 2),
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

test('usageRecordsSplitTheTotal: the records\' day split is kept when they account for the chosen total, whatever source won', async () => {
	const { usageRecordsSplitTheTotal } = await import('../sessionProcessing');
	const scan = { dailyActualTokens: { '2026-12-01': 9_000, '2026-12-18': 1_000 } };
	assert.equal(usageRecordsSplitTheTotal(scan, 10_000), true, 'outside billing with the same total keeps the split');
	assert.equal(usageRecordsSplitTheTotal(scan, 10_050), true, 'within rounding');
	assert.equal(usageRecordsSplitTheTotal(scan, 40_000), false, 'records covering a quarter would misplace the rest');
	assert.equal(usageRecordsSplitTheTotal({ dailyActualTokens: {} }, 10_000), false);
});
