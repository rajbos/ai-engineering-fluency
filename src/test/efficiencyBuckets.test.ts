import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildEfficiencyBuckets, fmtKey, fmtWeekLabel, getMondayOfWeek, indexBucketsByDay, parseDayKey, startOfDay } from '../efficiencyBuckets';
import * as buckets from '../efficiencyBuckets';
import * as analysis from '../efficiencyAnalysis';
import * as comparison from '../modelComparison';

test('fmtKey / parseDayKey: round-trip a local day and pad single digits', () => {
	assert.equal(fmtKey(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
	assert.equal(fmtKey(parseDayKey('2026-01-05')), '2026-01-05');
});

test('getMondayOfWeek: a Sunday belongs to the week that started six days earlier', () => {
	assert.equal(fmtKey(getMondayOfWeek(new Date(2026, 6, 19, 12))), '2026-07-13');
	assert.equal(fmtKey(getMondayOfWeek(new Date(2026, 6, 13, 12))), '2026-07-13');
	assert.equal(fmtKey(getMondayOfWeek(new Date(2026, 6, 20))), '2026-07-20');
});

test('getMondayOfWeek / startOfDay: return midnight and leave the input date alone', () => {
	const input = new Date(2026, 6, 15, 12, 30);
	const before = input.getTime();
	assert.equal(getMondayOfWeek(input).getHours(), 0);
	assert.equal(startOfDay(input).getTime(), new Date(2026, 6, 15).getTime());
	assert.equal(input.getTime(), before);
});

test('fmtWeekLabel: names the month once within a month and twice across a boundary', () => {
	assert.equal(fmtWeekLabel(new Date(2026, 6, 13)), 'Jul 13–19');
	assert.equal(fmtWeekLabel(new Date(2026, 5, 29)), 'Jun 29–Jul 5');
});

test('indexBucketsByDay: maps every day of each bucket, both ends included, and nothing outside', () => {
	const weekly = buildEfficiencyBuckets({ id: 'custom', label: '', startKey: '2026-07-06', endKey: '2026-07-15' }, 'weekly');
	const index = indexBucketsByDay(weekly);
	assert.equal(index.size, 10);
	assert.equal(index.get('2026-07-06'), 0);
	assert.equal(index.get('2026-07-12'), 0);
	assert.equal(index.get('2026-07-13'), 1);
	assert.equal(index.get('2026-07-15'), 1);
	assert.equal(index.get('2026-07-05'), undefined);
	assert.equal(index.get('2026-07-16'), undefined);
});

test('efficiencyAnalysis re-exports the whole comparison module, and the buckets module minus its day-key helpers', () => {
	const exported = analysis as Record<string, unknown>;
	for (const [name, value] of Object.entries(comparison)) { assert.equal(exported[name], value, name); }
	const internal = ['DEFAULT_TREND_WEEKS', 'fmtKey', 'fmtWeekLabel', 'getMondayOfWeek', 'indexBucketsByDay', 'parseDayKey', 'startOfDay'];
	for (const [name, value] of Object.entries(buckets)) {
		assert.equal(exported[name], internal.includes(name) ? undefined : value, name);
	}
});
