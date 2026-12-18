import test from 'node:test';
import * as assert from 'node:assert/strict';
import { applyInsightAction, INSIGHT_SNOOZE_DAYS } from '../insightsEngine';
import type { InsightStateBag } from '../types';

const NOW = '2026-12-18T10:00:00.000Z';
const EARLIER = '2026-12-10T09:00:00.000Z';

test('a card seen for the first time is recorded as seen, keeping when it first appeared', () => {
	const bag: InsightStateBag = {};
	assert.equal(applyInsightAction(bag, 'long-context', 'seen', NOW), true);
	assert.deepEqual(bag['long-context'], { status: 'seen', firstSurfacedAt: NOW, lastSurfacedAt: NOW });
});

test('seen never reopens a card the user already dismissed, snoozed or finished', () => {
	for (const status of ['dismissed', 'snoozed', 'done', 'seen'] as const) {
		const bag: InsightStateBag = { a: { status, firstSurfacedAt: EARLIER, lastSurfacedAt: EARLIER } };
		assert.equal(applyInsightAction(bag, 'a', 'seen', NOW), false, status);
		assert.equal(bag.a.status, status);
		assert.equal(bag.a.lastSurfacedAt, EARLIER);
	}
});

test('dismiss and done replace any earlier status and keep the first-surfaced time', () => {
	const bag: InsightStateBag = { a: { status: 'seen', firstSurfacedAt: EARLIER, lastSurfacedAt: EARLIER } };
	assert.equal(applyInsightAction(bag, 'a', 'dismiss', NOW), true);
	assert.deepEqual(bag.a, { status: 'dismissed', firstSurfacedAt: EARLIER, lastSurfacedAt: NOW });
	assert.equal(applyInsightAction(bag, 'a', 'done', NOW), true);
	assert.equal(bag.a.status, 'done');
});

test('snooze hides the card for the snooze period from the moment of the action', () => {
	const bag: InsightStateBag = {};
	applyInsightAction(bag, 'a', 'snooze', NOW);
	assert.equal(bag.a.status, 'snoozed');
	assert.equal(bag.a.snoozeUntil, new Date(Date.parse(NOW) + INSIGHT_SNOOZE_DAYS * 86_400_000).toISOString());
});

test('an unknown action changes nothing', () => {
	const bag: InsightStateBag = { a: { status: 'new', firstSurfacedAt: EARLIER, lastSurfacedAt: EARLIER } };
	assert.equal(applyInsightAction(bag, 'a', 'launch-missiles', NOW), false);
	assert.equal(applyInsightAction(bag, 'b', '', NOW), false);
	assert.deepEqual(Object.keys(bag), ['a']);
	assert.equal(bag.a.status, 'new');
});

test('a prototype key as the id is refused and nothing is read from or written to the bag', () => {
	for (const id of ['__proto__', 'constructor', 'prototype']) {
		const bag: InsightStateBag = {};
		for (const action of ['seen', 'dismiss', 'snooze', 'done']) { assert.equal(applyInsightAction(bag, id, action, NOW), false, id + ' ' + action); }
		assert.deepEqual(Object.keys(bag), [], id);
		assert.equal(Object.getPrototypeOf(bag), Object.prototype);
	}
});

test('an inherited property name such as toString starts a fresh card, not a read of the inherited function', () => {
	const bag: InsightStateBag = {};
	assert.equal(applyInsightAction(bag, 'toString', 'seen', NOW), true);
	assert.deepEqual(bag['toString'], { status: 'seen', firstSurfacedAt: NOW, lastSurfacedAt: NOW });
});
