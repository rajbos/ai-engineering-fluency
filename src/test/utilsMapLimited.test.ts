import test from 'node:test';
import * as assert from 'node:assert/strict';

import { mapLimited } from '../utils/mapLimited';

test('mapLimited keeps the order of the items, whatever order they finish in', async () => {
	const result = await mapLimited([30, 1, 10], 3, async ms => { await new Promise(r => setTimeout(r, ms)); return ms * 2; });
	assert.deepEqual(result, [60, 2, 20]);
});

test('mapLimited never runs more than the limit at once, and runs every item', async () => {
	let running = 0;
	let most = 0;
	const result = await mapLimited(Array.from({ length: 20 }, (_, i) => i), 4, async i => {
		most = Math.max(most, ++running);
		await new Promise(r => setImmediate(r));
		running--;
		return i;
	});
	assert.equal(most, 4);
	assert.equal(result.length, 20);
});

test('mapLimited: no items, and a failure', async () => {
	assert.deepEqual(await mapLimited([], 4, async () => 1), []);
	await assert.rejects(mapLimited([1, 2], 1, async () => { throw new Error('boom'); }), /boom/);
});
