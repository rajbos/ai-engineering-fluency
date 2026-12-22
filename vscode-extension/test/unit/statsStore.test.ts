import test from 'node:test';
import * as assert from 'node:assert/strict';
import { StatsStore, type StatsKey, type StatsValues } from '../../src/services/statsStore';

const VALUES = {
	detailed: { id: 'detailed' }, daily: [{ id: 'daily' }], fullDaily: [{ id: 'fullDaily' }], usage: { id: 'usage' },
	sessionSample: { inputs: [], sources: [] }, memoryFiles: { analysis: null, scannedAt: 1 },
} as unknown as StatsValues;
const KEYS = Object.keys(VALUES) as StatsKey[];

function fill(store: StatsStore): void {
	for (const key of KEYS) { assert.equal(store.record(key, VALUES[key], store.generation), true, key); }
}
const readable = (store: StatsStore): StatsKey[] => KEYS.filter(key => store[key] !== undefined);

test('starts empty, and returns exactly what was recorded', () => {
	const store = new StatsStore();
	assert.deepEqual(readable(store), []);
	fill(store);
	for (const key of KEYS) { assert.equal(store[key], VALUES[key], key); }
});

test('invalidate drops every value and moves the generation on', () => {
	const store = new StatsStore();
	fill(store);
	const before = store.generation;
	store.invalidate();
	assert.deepEqual(readable(store), []);
	assert.equal(store.isCurrent(before), false);
	assert.equal(store.isCurrent(store.generation), true);
	assert.equal(store.isCurrent(undefined), false);
});

test('a computation overtaken by an invalidation cannot publish its result', () => {
	const store = new StatsStore();
	const startedAt = store.generation;
	store.invalidate();
	assert.equal(store.record('usage', VALUES.usage, startedAt), false);
	assert.equal(store.usage, undefined);
});

test('an overtaken result does not replace a newer one', () => {
	const store = new StatsStore();
	const startedAt = store.generation;
	store.invalidate();
	store.record('daily', VALUES.daily, store.generation);
	store.record('daily', [], startedAt);
	assert.equal(store.daily, VALUES.daily);
});

test('invalidateExcept carries the kept values over, and still overtakes running computations', () => {
	const store = new StatsStore();
	fill(store);
	const startedAt = store.generation;
	store.invalidateExcept(['detailed', 'daily', 'fullDaily']);
	assert.deepEqual(readable(store), ['detailed', 'daily', 'fullDaily'], 'the memory-files scan and the rest are dropped');
	assert.equal(store.record('detailed', VALUES.detailed, startedAt), false);
	store.invalidate();
	assert.deepEqual(readable(store), [], 'carried values do not survive a later full clear');
});

test('invalidateExcept does not bring back a value that was already gone', () => {
	const store = new StatsStore();
	fill(store);
	store.forget('fullDaily');
	store.invalidateExcept(['fullDaily']);
	assert.equal(store.fullDaily, undefined);
});

test('forget drops one value without overtaking running computations', () => {
	const store = new StatsStore();
	fill(store);
	const startedAt = store.generation;
	store.forget('usage');
	assert.deepEqual(readable(store), KEYS.filter(key => key !== 'usage'));
	assert.equal(store.record('usage', VALUES.usage, startedAt), true);
});
