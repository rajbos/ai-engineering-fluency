import test from 'node:test';
import * as assert from 'node:assert/strict';

import type { ChartDataset, ChartPeriodData } from '../../../src/types';
import { computeEditorTotals, splitEditorCards } from '../../src/webview/chart/editorCards';
import { filterPeriodByTimeWindow } from '../../src/webview/chart/timeWindowFilter';

const NOW = new Date(2026, 8, 24, 15, 0, 0);

function ds(label: string, data: number[]): ChartDataset {
	return { label, data, backgroundColor: '#000', borderColor: '#000', borderWidth: 1 };
}

function periodWith(editorDatasets: ChartDataset[], keys: string[]): ChartPeriodData {
	const zeros = keys.map(() => 0);
	return {
		labels: keys, periodKeys: keys, tokensData: zeros, sessionsData: zeros, modelDatasets: [],
		editorDatasets, repositoryDatasets: [], periodCount: keys.length, totalTokens: 0, totalSessions: 0,
		avgPerPeriod: 0, costData: zeros, totalCost: 0, avgCostPerPeriod: 0,
	};
}

test('computeEditorTotals sums per-editor series and drops editors with no tokens', () => {
	const totals = computeEditorTotals(periodWith([ds('A', [1, 2, 3]), ds('B', [0, 0, 0])], ['2026-09-22', '2026-09-23', '2026-09-24']));
	assert.deepEqual({ ...totals }, { A: 6 });
});

test('editor totals follow the time window, not the whole history', () => {
	const keys = ['2026-01-01', '2026-09-23', '2026-09-24'];
	const full = periodWith([ds('Old', [1000, 0, 0]), ds('New', [0, 5, 6])], keys);
	const windowed = filterPeriodByTimeWindow(full, 'last7', 'day', NOW);
	assert.deepEqual({ ...computeEditorTotals(windowed) }, { New: 11 });
	assert.deepEqual({ ...computeEditorTotals(full) }, { Old: 1000, New: 11 });
});

test('splitEditorCards sorts by tokens, keeps the top N and folds the rest into Other', () => {
	const totals: Record<string, number> = { a: 1, b: 7, c: 5, d: 9, e: 3, f: 2, g: 4 };
	const { top, other } = splitEditorCards(totals, null);
	assert.deepEqual(top.map(e => e.editor), ['d', 'b', 'c', 'g', 'e']);
	assert.deepEqual(other.map(e => e.editor), ['f', 'a']);
});

test('splitEditorCards keeps the selected editor as its own card', () => {
	const totals: Record<string, number> = { a: 1, b: 7, c: 5, d: 9, e: 3, f: 2, g: 4 };
	const { top, other } = splitEditorCards(totals, 'a');
	assert.ok(top.some(e => e.editor === 'a'));
	assert.equal(top.length, 5);
	assert.equal(other.length, 2);
	assert.ok(!other.some(e => e.editor === 'a'));
});

test('splitEditorCards has no Other group when everything fits', () => {
	const { top, other } = splitEditorCards({ a: 1, b: 2 }, null);
	assert.equal(top.length, 2);
	assert.equal(other.length, 0);
});
