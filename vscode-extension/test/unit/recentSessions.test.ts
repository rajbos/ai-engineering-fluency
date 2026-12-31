import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildRecentSessionBuckets, collectSessionModelIds, resolveSessionDisplayTitle, withoutSyntheticModels } from '../../../src/recentSessions';
import { sanitizeRecentSessionBuckets } from '../../src/webview/usage/recentSessionsSanitizer';

const validSessionSummary = {
	title: 'Recent session',
	filePath: 'session.jsonl',
	interactions: 3,
	toolCalls: 2,
	inputTokens: 100,
	outputTokens: 50,
	thinkingTokens: 10,
	cachedTokens: 20,
	totalTokens: 180,
	estimatedCost: 0.01,
	editor: 'VS Code',
	models: ['gpt-5'],
	lastActivity: '2026-08-31T12:00:00.000Z',
};

describe('buildRecentSessionBuckets', () => {
	test('buckets recent sessions and sorts each period by interactions', () => {
		const result = buildRecentSessionBuckets([
			{ activityKey: '2026-08-31', interactions: 2, value: 'recent-low' },
			{ activityKey: '2026-08-30', interactions: 8, value: 'recent-high' },
			{ activityKey: '2026-08-15', interactions: 5, value: 'month-only' },
			{ activityKey: '2026-08-25', interactions: 6, value: 'outside-last7' },
			{ activityKey: '2026-07-20', interactions: 20, value: 'too-old' },
		], new Date(2026, 8, 1, 12));

		assert.deepEqual(result.last7, ['recent-high', 'recent-low']);
		assert.deepEqual(result.last30, ['recent-high', 'outside-last7', 'month-only', 'recent-low']);
		assert.deepEqual(result.currentMonth, []);
	});
});

describe('sanitizeRecentSessionBuckets', () => {
	test('filters incomplete or malformed summaries while preserving every supported period', () => {
		const result = sanitizeRecentSessionBuckets({
			last7: [
				validSessionSummary,
				null,
				{ interactions: 1 },
				{ ...validSessionSummary, estimatedCost: undefined },
				{ ...validSessionSummary, models: ['gpt-5', 5] },
			],
			last30: [],
			currentMonth: [{ ...validSessionSummary, title: null, workspace: 'token-tracker' }],
		});

		assert.deepEqual(result, {
			last7: [validSessionSummary],
			last30: [],
			currentMonth: [{ ...validSessionSummary, title: null, workspace: 'token-tracker' }],
		});
	});

	test('rejects partial payloads so callers can use their lazy-loading fallback', () => {
		assert.equal(sanitizeRecentSessionBuckets({ last7: [] }), undefined);
	});
});

describe('collectSessionModelIds', () => {
	test('adds models that only served turns without an attributable usage record', () => {
		assert.deepEqual(
			collectSessionModelIds({ 'gpt-5': {} }, { 'gpt-5': {}, hydrafusion: {} }),
			['gpt-5', 'hydrafusion'],
		);
	});

	test('keeps token-attributed models first and drops the unknown placeholder', () => {
		assert.deepEqual(
			collectSessionModelIds({ 'claude-opus-5': {} }, { unknown: {}, 'gpt-5.6-terra': {} }),
			['claude-opus-5', 'gpt-5.6-terra'],
		);
	});

	test('falls back to the efficiency models when token attribution is empty', () => {
		assert.deepEqual(collectSessionModelIds({}, { hydrafusion: {} }), ['hydrafusion']);
		assert.deepEqual(collectSessionModelIds(undefined, undefined), []);
	});
});

describe('buildRecentSessionBuckets with per-window rows (Copilot app Project sessions)', () => {
	const now = new Date(2026, 11, 18, 12);
	test('a project session shows each lookback its own slice and is sorted by that slice', () => {
		const project = {
			activityKey: '2026-12-18', interactions: 96, value: 'lifetime',
			valueForWindow: (startKey: string) => startKey <= '2026-12-01' ? { value: `month-slice:${startKey}`, interactions: 40 } : { value: `week-slice:${startKey}`, interactions: 2 },
		};
		const plain = { activityKey: '2026-12-17', interactions: 10, value: 'plain' };
		const buckets = buildRecentSessionBuckets([project, plain], now);
		assert.equal(buckets.last7[0], 'plain', 'the 2-turn weekly slice sorts below a 10-turn session');
		assert.match(buckets.last7[1], /^week-slice:/);
		assert.match(buckets.currentMonth[0], /^month-slice:/);
		assert.ok(!buckets.last30.includes('lifetime'), 'the lifetime row is never shown when per-window rows exist');
	});

	test('a project session with no activity in a window is left out of it', () => {
		const idle = { activityKey: '2026-12-18', interactions: 5, value: 'x', valueForWindow: () => null };
		assert.deepEqual(buildRecentSessionBuckets([idle], now), { last7: [], last30: [], currentMonth: [] });
	});
});

describe('recent session display helpers', () => {
	test('the <synthetic> placeholder is dropped from a session model list', () => {
		assert.deepEqual(collectSessionModelIds({ 'claude-opus-5-6': {}, '<synthetic>': {} }, { '<synthetic>': {}, 'claude-fable-5-2': {} }), ['claude-opus-5-6', 'claude-fable-5-2']);
		assert.deepEqual(withoutSyntheticModels(['<synthetic>', 'gpt-5']), ['gpt-5']);
	});

	test('a stored title wins, else the first line of the first prompt, else null', () => {
		assert.equal(resolveSessionDisplayTitle('  My title ', 'ignored'), 'My title');
		assert.equal(resolveSessionDisplayTitle(null, '\n  Fix the build\nmore detail'), 'Fix the build');
		assert.equal(resolveSessionDisplayTitle(undefined, 'x'.repeat(80)), `${'x'.repeat(60)}…`);
		assert.equal(resolveSessionDisplayTitle('', '   '), null);
		assert.equal(resolveSessionDisplayTitle(null, undefined), null);
	});
});
