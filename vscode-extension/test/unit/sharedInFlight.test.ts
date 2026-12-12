import test from 'node:test';
import * as assert from 'node:assert/strict';

import { SharedInFlight } from '../../src/analysis/sharedInFlight';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

test('a second caller for the same key waits on the running job instead of starting another', async () => {
	const shared = new SharedInFlight<number>();
	const job = deferred<number>();
	let started = 0;
	let joined = 0;
	const first = shared.run('a|1|1', () => { started++; return job.promise; });
	const second = shared.run('a|1|1', () => { started++; return Promise.resolve(-1); }, () => { joined++; });
	assert.equal(started, 1, 'only one parse runs');
	assert.equal(joined, 1, 'the joining caller is told, so it can raise the queued parse\'s priority');
	job.resolve(7);
	assert.deepEqual(await Promise.all([first, second]), [7, 7]);
});

test('different keys (another file, or a newer version of the same one) run separately', async () => {
	const shared = new SharedInFlight<string>();
	let started = 0;
	const results = await Promise.all([
		shared.run('a|1|1', async () => { started++; return 'a1'; }),
		shared.run('a|2|5', async () => { started++; return 'a2'; }),
		shared.run('b|1|1', async () => { started++; return 'b1'; }),
	]);
	assert.equal(started, 3);
	assert.deepEqual(results, ['a1', 'a2', 'b1']);
});

test('a settled job is forgotten, so the next call starts afresh; a failure is shared and also forgotten', async () => {
	const shared = new SharedInFlight<number>();
	assert.equal(await shared.run('k', async () => 1), 1);
	assert.equal(shared.size, 0);
	assert.equal(await shared.run('k', async () => 2), 2, 'not the stale result of the earlier job');

	const failing = deferred<number>();
	const a = shared.run('f', () => failing.promise);
	const b = shared.run('f', async () => 99);
	failing.reject(new Error('unreadable'));
	await assert.rejects(a, /unreadable/);
	await assert.rejects(b, /unreadable/, 'the joiner sees the same failure, as it would have on its own parse');
	await Promise.resolve();
	assert.equal(shared.size, 0);
	assert.equal(await shared.run('f', async () => 3), 3, 'a failed parse is retried by the next caller');
});
