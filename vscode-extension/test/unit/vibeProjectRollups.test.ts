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
			const usage = { inputTokens: 900, outputTokens: 100, cachedInputTokens: 0, totalTokens: 1000 };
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
		assert.equal(rollups[day('2026-11-02')].interactions, 0, 'the answer is not a second turn');
		assert.equal(rollups[day('2026-11-02')].tokens, 500);
		assert.equal(rollups[day('2026-11-02')].compactions, 1);
		assert.equal(rollups[day('2026-11-05')].compactions, 1);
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
