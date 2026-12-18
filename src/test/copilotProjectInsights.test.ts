import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCopilotProjectInsights, copilotSessionEventsPath, countSessionCompactions, latestProjectChild, resolveLatestChildFiles } from '../copilotProjectInsights';
import type { CopilotProjectRecord, SessionFileCache } from '../types';

const COORD = 'c0000000-0000-4000-8000-000000000001';
const CHILD_A = 'a0000000-0000-4000-8000-000000000001';
const CHILD_B = 'a0000000-0000-4000-8000-000000000002';

function record(overrides: Partial<CopilotProjectRecord> = {}): CopilotProjectRecord {
	return {
		sessionId: COORD, name: 'AI Fluency setup', createdAt: '2026-11-24T08:00:00Z', lastActivity: '2026-12-18T18:00:00Z',
		archived: false, running: false, onboardingState: null,
		inputTokens: 33_000_000, outputTokens: 46_000, cachedTokens: 0, reasoningTokens: 0, exactCostUsd: 4.49,
		handoffs: 3, activeSubscriptions: 1,
		children: [
			{ sessionId: CHILD_B, title: 'Local tool format verification', sessionType: 'project', createdAt: null, lastActivity: '2026-12-18T18:07:00Z', archived: false },
			{ sessionId: CHILD_A, title: 'Old child', sessionType: 'project', createdAt: null, lastActivity: '2026-12-01T00:00:00Z', archived: false },
		],
		...overrides,
	};
}

function session(input: number, output: number, extra: Partial<SessionFileCache> = {}): SessionFileCache {
	return { tokens: input + output, interactions: 5, mtime: 0, modelUsage: { m: { inputTokens: input, outputTokens: output, sessions: 1 } }, ...extra };
}

const NOW = new Date('2026-12-18T20:00:00Z');

test('buildCopilotProjectInsights: joins data.db with the coordinator and children logs', () => {
	const sessionsById = new Map([
		[COORD, { file: `/s/${COORD}/events.jsonl`, sessionData: session(1000, 100, {
			interactions: 97, truncationCount: 2, firstInteraction: '2026-11-24T08:00:00Z', lastInteraction: '2026-12-18T18:00:00Z',
			dailyRollups: { '2026-11-24': { tokens: 1, actualTokens: 1, thinkingTokens: 0, interactions: 1, modelUsage: {} }, '2026-12-18': { tokens: 1, actualTokens: 1, thinkingTokens: 0, interactions: 1, modelUsage: {} } },
		}) }],
		[CHILD_B, { file: `/s/${CHILD_B}/events.jsonl`, sessionData: session(500, 50, { truncationCount: 1, copilotExactCostDollars: 0.5 }) }],
	]);
	const [insight] = buildCopilotProjectInsights([record()], { sessionsById, sessionCost: d => d.copilotExactCostDollars ?? 0, compactions: countSessionCompactions, now: NOW });
	assert.equal(insight.name, 'AI Fluency setup');
	assert.equal(insight.sessionFile, `/s/${COORD}/events.jsonl`);
	assert.equal(insight.activeDays, 2);
	assert.equal(insight.spanMs, Date.parse('2026-12-18T18:00:00Z') - Date.parse('2026-11-24T08:00:00Z'));
	assert.equal(insight.interactions, 97);
	assert.equal(insight.totalTokens, 1100);
	assert.equal(insight.costUsd, 4.49, 'the app\'s exact nano-AIU cost wins');
	assert.equal(insight.compactions, 2);
	assert.equal(insight.childCount, 2);
	assert.equal(insight.childrenActiveLast7Days, 1);
	assert.equal(insight.childTokens, 550);
	assert.equal(insight.childCostUsd, 0.5);
	assert.equal(insight.childCompactions, 1);
	assert.equal(insight.handoffs, 3);
	assert.deepEqual(insight.latestChild, { uuid: CHILD_B, name: 'Local tool format verification', sessionFile: `/s/${CHILD_B}/events.jsonl`, lastActivity: '2026-12-18T18:07:00Z' });
});

test('buildCopilotProjectInsights: falls back to data.db totals when no log was analysed', () => {
	const [insight] = buildCopilotProjectInsights([record({ exactCostUsd: undefined })], { sessionsById: new Map(), sessionCost: () => 9, compactions: () => 9, now: NOW });
	assert.equal(insight.sessionFile, undefined);
	assert.equal(insight.totalTokens, 33_046_000);
	assert.equal(insight.costUsd, 0);
	assert.equal(insight.activeDays, 0);
	assert.equal(insight.childTokens, 0);
	assert.equal(insight.latestChild?.sessionFile, undefined);
});

test('buildCopilotProjectInsights: most recently active project first; latestProjectChild is undefined without children', () => {
	const older = record({ sessionId: 'old', name: 'Older', lastActivity: '2026-11-01T00:00:00Z', children: [] });
	const rows = buildCopilotProjectInsights([older, record()], { sessionsById: new Map(), sessionCost: () => 0, compactions: () => 0, now: NOW });
	assert.deepEqual(rows.map(r => r.name), ['AI Fluency setup', 'Older']);
	assert.equal(latestProjectChild(older, { sessionsById: new Map() }), undefined);
	assert.equal(rows[1].latestChild, undefined);
});

test('countSessionCompactions: Copilot CLI truncations plus Claude auto-compacts', () => {
	assert.equal(countSessionCompactions({ truncationCount: 2, usageAnalysis: { toolCalls: { total: 1, byTool: { __auto_compact__: 3 } } } as never }), 5);
	assert.equal(countSessionCompactions({}), 0);
});

test('countSessionCompactions: Copilot CLI compactions and the truncations inside them are not added up', () => {
	assert.equal(countSessionCompactions({ compactionCount: 3, truncationCount: 2 }), 3);
	assert.equal(countSessionCompactions({ truncationCount: 2 }), 2, 'older logs without compaction events still count truncations');
});

test('resolveLatestChildFiles: a latest child outside the analysed sessions links to its event log when it exists', async (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'latest-child-'));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const file = copilotSessionEventsPath(CHILD_B, home);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, '');
	const missing = record({ sessionId: 'other', children: [{ ...record().children[1], sessionId: 'gone' }] });
	const files = await resolveLatestChildFiles([record(), missing], new Map(), home);
	assert.deepEqual([...files.entries()], [[CHILD_B, file]]);
	assert.equal(latestProjectChild(record(), { sessionsById: new Map(), childFiles: files })?.sessionFile, file);
	const analysed = new Map([[CHILD_B, { file: '/analysed', sessionData: session(1, 1) }]]);
	assert.equal((await resolveLatestChildFiles([record()], analysed, home)).size, 0, 'an analysed child needs no lookup');
});
