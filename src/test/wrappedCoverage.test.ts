import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildWrappedCoverage } from '../wrappedCoverage';
import { buildMonths } from '../wrappedBuilder';
import type { DailyTokenStats, SessionFileCache } from '../types';

const session = (tokens: number, interactions = 2): SessionFileCache => ({ tokens, interactions, modelUsage: {}, mtime: 0 });

test('buildWrappedCoverage: counts each outcome per editor, busiest editor first', () => {
	const coverage = buildWrappedCoverage([
		{ editor: 'B', outcome: 'analysed', mtimeMs: Date.UTC(2026, 4, 1, 12) },
		{ editor: 'A', outcome: 'analysed', mtimeMs: Date.UTC(2026, 5, 1, 12) },
		{ editor: 'A', outcome: 'beforeWindow', mtimeMs: Date.UTC(2025, 2, 10, 12) },
		{ editor: 'A', outcome: 'tooLarge', mtimeMs: Date.UTC(2026, 1, 1, 12) },
		{ editor: 'A', outcome: 'unreadable' },
	], []);
	assert.equal(coverage.files, 5);
	assert.deepEqual(coverage.editors.map(editor => [editor.editor, editor.files, editor.analysed, editor.beforeWindow, editor.tooLarge, editor.unreadable]), [
		['A', 4, 1, 1, 1, 1],
		['B', 1, 1, 0, 0, 0],
	]);
	assert.equal(coverage.editors[0].oldestLogDay, '2025-03-10', 'oldest write across all of the editor\'s files');
});

test('buildWrappedCoverage: an editor with no readable file has no oldest log', () => {
	assert.equal(buildWrappedCoverage([{ editor: 'X', outcome: 'unreadable' }], []).editors[0].oldestLogDay, null);
});

test('buildWrappedCoverage: retained usage counts sessions and tokens, skipping empties and folding sub-agents', () => {
	const coverage = buildWrappedCoverage([], [
		{ editor: 'A', session: session(1000), sessionFile: '/a.jsonl' },
		{ editor: 'A', session: { ...session(0), actualTokens: 500 }, sessionFile: '/b.jsonl' },
		{ editor: 'A', session: session(0, 0), sessionFile: '/empty.jsonl' },
		{ editor: 'A', session: session(300), sessionFile: '/x/subagents/agent-1.jsonl' },
	]);
	assert.equal(coverage.retainedTokens, 1800);
	assert.equal(coverage.retainedSessions, 2, 'the empty file is skipped and the sub-agent transcript adds tokens but is not a session of its own');
});

function day(date: string, tokens: number, ids: string[]): DailyTokenStats {
	return { date, tokens, sessions: ids.length, sessionIds: ids, interactions: 1, modelUsage: {}, editorUsage: {} } as DailyTokenStats;
}

test('buildMonths: one entry per month the window touches, zero-filled, with distinct sessions', () => {
	const months = buildMonths([day('2026-01-05', 100, ['s1']), day('2026-01-06', 50, ['s1', 's2']), day('2026-03-01', 7, ['s3'])], '2025-12-20', '2026-03-09');
	assert.deepEqual(months, [
		{ month: '2025-12', tokens: 0, sessions: 0, activeDays: 0 },
		{ month: '2026-01', tokens: 150, sessions: 2, activeDays: 2 },
		{ month: '2026-02', tokens: 0, sessions: 0, activeDays: 0 },
		{ month: '2026-03', tokens: 7, sessions: 1, activeDays: 1 },
	]);
});

test('buildMonths: a session active in two months counts in both', () => {
	const months = buildMonths([day('2026-01-31', 10, ['s1']), day('2026-02-01', 10, ['s1'])], '2026-01-01', '2026-02-28');
	assert.deepEqual(months.map(month => month.sessions), [1, 1]);
});
