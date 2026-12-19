import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import tokenEstimatorsData from '../../../src/tokenEstimators.json';
import modelPricingData from '../../../src/modelPricing.json';
import toolNamesData from '../../../src/toolNames.json';
import type { ModelPricing, TokenEstimator } from '../../../src/types';
import { MistralVibeDataAccess } from '../../../src/mistralvibe';
import { MistralVibeAdapter } from '../../../src/adapters/mistralVibeAdapter';
import { sessionDataForSlice, sliceSessionToWindow } from '../../../src/sessionWindowSlice';
import { toLocalDayKey } from '../../../src/utils/dayKeys';
import { analyzeSessionFile, type SessionAnalyzerDeps } from '../../src/analysis/sessionFileAnalyzer';

// Synthetic Vibe unified-store sessions only: no real session data.
const COORD = 'f0000000-0000-4000-8000-000000000001';
const CHILD = 'f0000000-0000-4000-8000-000000000002';
const noon = (day: string) => Date.parse(`${day}T12:00:00Z`);
const day = (d: string) => toLocalDayKey(new Date(noon(d)));

test('analyzeSessionFile: a Vibe project session takes its turns and compactions per day from the adapter', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-rollups-'));
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = home;
	try {
		const write = (id: string, meta: Record<string, unknown>, entries: unknown[]) => {
			const dir = path.join(home, 'logs', 'session', 'unified', id);
			fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
			fs.mkdirSync(path.join(dir, 'chunks'));
			fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, config: { active_model: 'mistral-medium-3-5' }, ...meta }));
			fs.writeFileSync(path.join(dir, 'chunks', 'c1.json'), JSON.stringify(entries));
			const usage = { inputTokens: 900, outputTokens: 100, cachedInputTokens: 400, totalTokens: 1000 };
			fs.writeFileSync(path.join(dir, 'journal', '0000000000000001.jsonl'), JSON.stringify({ type: 'projection_delta', payload: { delta: [{ op: 'set_envelope', state: { session: { contextUsage: usage } } }] } }) + '\n');
			return path.join(dir, 'meta.json');
		};
		const coord = write(COORD, { title: 'Plan', started_session_ids: [CHILD] }, [
			// Asked on the 1st, answered on the 2nd; compactions on the 2nd and the 5th.
			{ id: 'u1', type: 'message', role: 'user', source: 'turn_start', createdAt: noon('2026-11-01'), content: [{ type: 'text', text: 'plan it' }] },
			{ id: 'a1', type: 'message', role: 'assistant', createdAt: noon('2026-11-02'), content: [{ type: 'text', text: 'done' }] },
			{ id: 'k1', type: 'checkpoint', kind: 'compaction', createdAt: noon('2026-11-02') },
			{ id: 'a2', type: 'message', role: 'assistant', createdAt: noon('2026-11-05'), content: [{ type: 'text', text: 'more' }] },
			{ id: 'k2', type: 'checkpoint', kind: 'compaction', createdAt: noon('2026-11-05') },
		]);
		const deps: SessionAnalyzerDeps = {
			warn: () => undefined,
			ecosystems: [new MistralVibeAdapter(new MistralVibeDataAccess())],
			tokenEstimators: tokenEstimatorsData.estimators as Record<string, TokenEstimator>,
			modelPricing: modelPricingData.pricing as { [key: string]: ModelPricing },
			toolNameMap: toolNamesData as { [key: string]: string },
		};
		const stat = fs.statSync(coord);
		const cache = await analyzeSessionFile(deps, coord, stat.mtimeMs, stat.size);
		const rollups = cache.dailyRollups!;
		assert.deepEqual(Object.keys(rollups).sort(), [day('2026-11-01'), day('2026-11-02'), day('2026-11-05')].sort());
		assert.equal(rollups[day('2026-11-01')].interactions, 1, 'the prompt day keeps its turn');
		assert.equal(rollups[day('2026-11-01')].tokens, 0);
		assert.deepEqual(rollups[day('2026-11-01')].modelUsage, {}, 'no model ran on the prompt-only day');
		assert.equal(rollups[day('2026-11-02')].interactions, 0, 'the answer is not a second turn');
		assert.equal(rollups[day('2026-11-02')].tokens, 500);
		assert.equal(rollups[day('2026-11-02')].compactions, 1);
		assert.equal(rollups[day('2026-11-05')].compactions, 1);
		// Cached reads follow the model work too, not the prompt day's turn.
		assert.equal(rollups[day('2026-11-01')].cachedReadTokens, 0);
		assert.equal(rollups[day('2026-11-02')].cachedReadTokens, 200);
		assert.equal(rollups[day('2026-11-05')].cachedReadTokens, 200);
		// A window holding only the 5th reports that day's compaction, not a share of both.
		const slice = sliceSessionToWindow(cache, { startKey: day('2026-11-05') })!;
		assert.equal(sessionDataForSlice(cache, slice).compactionCount, 1);
	} finally {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('analyzeSessionFile: dated compactions are kept when a project session has no dated turns', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-rollups-'));
	const previous = process.env.VIBE_HOME;
	process.env.VIBE_HOME = home;
	try {
		const dir = path.join(home, 'logs', 'session', 'unified', COORD);
		fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'chunks'));
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: COORD, config: { active_model: 'mistral-medium-3-5' }, title: 'Plan', started_session_ids: [CHILD] }));
		// Model work and compactions, but the user turn carries no date.
		fs.writeFileSync(path.join(dir, 'chunks', 'c1.json'), JSON.stringify([
			{ id: 'u1', type: 'message', role: 'user', source: 'turn_start', content: [{ type: 'text', text: 'go' }] },
			{ id: 'a1', type: 'message', role: 'assistant', createdAt: noon('2026-11-02'), content: [{ type: 'text', text: 'x' }] },
			{ id: 'k1', type: 'checkpoint', kind: 'compaction', createdAt: noon('2026-11-02') },
			{ id: 'a2', type: 'message', role: 'assistant', createdAt: noon('2026-11-05'), content: [{ type: 'text', text: 'y' }] },
		]));
		const usage = { inputTokens: 900, outputTokens: 100, cachedInputTokens: 0, totalTokens: 1000 };
		fs.writeFileSync(path.join(dir, 'journal', '0000000000000001.jsonl'), JSON.stringify({ type: 'projection_delta', payload: { delta: [{ op: 'set_envelope', state: { session: { contextUsage: usage } } }] } }) + '\n');
		const deps: SessionAnalyzerDeps = {
			warn: () => undefined,
			ecosystems: [new MistralVibeAdapter(new MistralVibeDataAccess())],
			tokenEstimators: tokenEstimatorsData.estimators as Record<string, TokenEstimator>,
			modelPricing: modelPricingData.pricing as { [key: string]: ModelPricing },
			toolNameMap: toolNamesData as { [key: string]: string },
		};
		const file = path.join(dir, 'meta.json');
		const stat = fs.statSync(file);
		const cache = await analyzeSessionFile(deps, file, stat.mtimeMs, stat.size);
		assert.equal(cache.dailyRollups![day('2026-11-02')].compactions, 1);
		const recent = sliceSessionToWindow(cache, { startKey: day('2026-11-05') })!;
		assert.equal(sessionDataForSlice(cache, recent).compactionCount, undefined, 'the compaction was before the window');
	} finally {
		if (previous === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = previous; }
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test('usage analysis: a project session\'s compaction-only day still counts as compacted in that period', async () => {
	const { UsageStatsService } = await import('../../src/services/usageStatsService.js');
	const todayKey = toLocalDayKey(new Date());
	const yesterdayKey = toLocalDayKey(new Date(Date.now() - 86_400_000));
	const sessionData = {
		tokens: 1_000, actualTokens: 0, interactions: 2, modelUsage: {}, compactionCount: 1,
		dailyRollups: {
			[yesterdayKey]: { tokens: 1_000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: {}, compactions: 0 },
			[todayKey]: { tokens: 0, actualTokens: 0, thinkingTokens: 0, interactions: 0, modelUsage: {}, compactions: 1 },
		},
	};
	const period = () => ({ sessions: 0 } as Record<string, unknown>);
	const periods = {
		todayStats: period(), last30DaysStats: period(), monthStats: period(), lastMonthStats: period(),
		// Every window starts today or later, so only compaction-only slices are met.
		todayUtcKey: todayKey, last30DaysUtcStartKey: todayKey, monthUtcStartKey: '2999-01-01',
		lastMonthUtcStartKey: '2999-01-01', lastMonthUtcEndKey: '2999-01-02',
	};
	const proto = UsageStatsService.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const merged: string[] = [];
	const fake = {
		_mergeContextPressure: proto._mergeContextPressure,
		skipEmptyProjectSlice: proto.skipEmptyProjectSlice,
		_mergeContextWindowStats: proto._mergeContextWindowStats,
		_ensureContextWindow: proto._ensureContextWindow,
		mergeUsageAnalysis: (p: unknown) => { merged.push(p === periods.todayStats ? 'today' : 'other'); },
		buildDefaultSessionAnalysis: () => ({}),
		_incrementDelegationSessions: () => undefined,
		trackWorkspaceForSession: () => undefined,
		_accumulateSkillCallsByEditor: () => undefined,
		_accumulateToolCallsByEditor: () => undefined,
		sliceRow: () => ({}),
		host: { modelPricing: {} },
	};
	proto.aggregateProjectSessionIntoStats.call(fake,
		{ sessionFile: '/synthetic/vibe/meta.json', sessionData, mtime: Date.now() },
		{ projectSessionId: COORD, role: 'coordinator' },
		periods,
		{ workspaceSessionCounts: new Map(), workspaceInteractionCounts: new Map(), unresolvedWorkspaceIds: new Set(), unresolvedWorkspaceInteractionCounts: new Map() },
		[],
	);
	const today = periods.todayStats as { sessions: number; contextPressure?: { sessionsCompacted: number } };
	assert.equal(today.contextPressure?.sessionsCompacted, 1, 'Today counts the compaction');
	assert.equal(today.sessions, 0, 'without adding a session, turns or spend');
	assert.deepEqual(merged, [], 'no usage analysis merged for a compaction-only slice');
	assert.equal((periods.last30DaysStats as typeof today).contextPressure?.sessionsCompacted, 1);
});

test('usage analysis: a billing-only project slice (an exact charge, no tokens or turns) is not skipped as empty', async () => {
	const { UsageStatsService } = await import('../../src/services/usageStatsService.js');
	const proto = UsageStatsService.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const fake = { _mergeContextPressure: () => { throw new Error('not an empty slice'); } };
	const skip = (sliced: Record<string, unknown>) => proto.skipEmptyProjectSlice.call(fake, {}, { tokens: 0, interactions: 0, ...sliced }, 0);
	assert.equal(skip({ copilotExactCostDollars: 0.25 }), false, 'its spend reaches sliceCountsInPeriod');
	assert.equal(skip({}), true);
});
