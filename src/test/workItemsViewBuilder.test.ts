import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { WorkItem } from '../workItems';
import {
	buildWorkItemsViewData,
	filterWorkItems,
	hoursSince,
	summarizeWorkItems,
	workItemEditors,
	workItemRepositoryLabel,
	WORK_ITEMS_WINDOW_DAYS,
} from '../workItemsViewBuilder';

function item(id: string, extra: Partial<WorkItem> = {}): WorkItem {
	return {
		id, title: id, evidence: ['branch'], confidence: 'strong', refs: [], branches: [], editors: ['Claude Code'], sessions: [],
		tokens: 0, interactions: 0, firstInteraction: null, lastInteraction: null, status: 'recent', ...extra,
	};
}

const ITEMS = [
	item('a', { status: 'active' }),
	item('b', { status: 'recent', editors: ['Copilot CLI', 'Claude Code'] }),
	item('c', { status: 'stale', confidence: 'weak', editors: ['Copilot CLI'] }),
	item('d', { status: 'recent', confidence: 'weak' }),
];

test('buildWorkItemsViewData: carries the items, the ungrouped count and the window', () => {
	const now = new Date('2026-11-29T12:00:00Z');
	const data = buildWorkItemsViewData({ items: ITEMS, ungrouped: [{ sessionFile: 'x', editor: 'VS Code', tokens: 0 }] }, now);
	assert.deepEqual(data, { lastUpdated: '2026-11-29T12:00:00.000Z', windowDays: WORK_ITEMS_WINDOW_DAYS, items: ITEMS, ungroupedCount: 1 });
	assert.equal(buildWorkItemsViewData({ items: [], ungrouped: [] }, now, 7).windowDays, 7);
});

test('summarizeWorkItems: counts by status, cross-editor and weak', () => {
	assert.deepEqual(summarizeWorkItems(ITEMS), { active: 1, recent: 2, stale: 1, crossEditor: 1, weak: 2 });
	assert.deepEqual(summarizeWorkItems([]), { active: 0, recent: 0, stale: 0, crossEditor: 0, weak: 0 });
});

test('filterWorkItems: each filter narrows, and they combine', () => {
	const ids = (filter: Parameters<typeof filterWorkItems>[1]) => filterWorkItems(ITEMS, filter).map(i => i.id);
	assert.deepEqual(ids({ status: 'all' }), ['a', 'b', 'c', 'd']);
	assert.deepEqual(ids({ status: 'current' }), ['a', 'b', 'd']);
	assert.deepEqual(ids({ status: 'all', editor: 'Copilot CLI' }), ['b', 'c']);
	assert.deepEqual(ids({ status: 'all', editor: '' }), ['a', 'b', 'c', 'd']);
	assert.deepEqual(ids({ status: 'all', crossEditorOnly: true }), ['b']);
	assert.deepEqual(ids({ status: 'all', hideWeak: true }), ['a', 'b']);
	assert.deepEqual(ids({ status: 'current', editor: 'Copilot CLI', hideWeak: true }), ['b']);
});

test('workItemEditors: distinct and sorted', () => {
	assert.deepEqual(workItemEditors(ITEMS), ['Claude Code', 'Copilot CLI']);
});

test('workItemRepositoryLabel: GitHub loses its host, other hosts keep it', () => {
	assert.equal(workItemRepositoryLabel('github.com/acme/widget'), 'acme/widget');
	assert.equal(workItemRepositoryLabel('dev.azure.com/acme/proj/widget'), 'dev.azure.com/acme/proj/widget');
	assert.equal(workItemRepositoryLabel(undefined), '');
});

test('hoursSince: whole hours, never negative, undefined for a missing or bad time', () => {
	const now = new Date('2026-11-29T12:00:00Z');
	assert.equal(hoursSince('2026-11-29T10:30:00Z', now), 1);
	assert.equal(hoursSince('2026-11-27T12:00:00Z', now), 48);
	assert.equal(hoursSince('2026-11-29T13:00:00Z', now), 0);
	assert.equal(hoursSince(null, now), undefined);
	assert.equal(hoursSince('nope', now), undefined);
});
