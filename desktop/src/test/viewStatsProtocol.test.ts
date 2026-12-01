import test from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startViewStatsWalk, ViewStatsCancelledError, type ViewStatsChild, type ViewStatsRequest, type ViewStatsResult } from '../viewStatsProtocol';

/** A stand-in for Electron's UtilityProcess that records what the runner does to it. */
class FakeChild extends EventEmitter implements ViewStatsChild {
    posted: unknown[] = [];
    killed = 0;
    postMessage(message: unknown): void { this.posted.push(message); }
    kill(): boolean { this.killed++; return true; }
}

const request: ViewStatsRequest = { type: 'run', files: ['a.jsonl', 'b.jsonl'], otelSnapshotPath: '/otel.json', otelSeedPaths: ['/seed.json'] };
const result: ViewStatsResult = { dailyStats: [], efficiencySessionInputs: [] };

test('sends the request to the child and resolves with its result, then kills it', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    assert.deepEqual(child.posted, [request]);
    child.emit('message', { type: 'done', result });
    assert.equal(await walk.promise, result);
    assert.equal(child.killed, 1, 'the child is not left running after the walk');
});

test('rejects with the message the child reports', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    child.emit('message', { type: 'error', message: 'disk on fire' });
    await assert.rejects(walk.promise, /disk on fire/);
    assert.equal(child.killed, 1);
});

test('ignores messages that are not protocol responses', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    child.emit('message', 'noise');
    child.emit('message', null);
    child.emit('message', { type: 'progress' });
    child.emit('message', { type: 'done', result });
    assert.equal(await walk.promise, result);
});

test('rejects when the child exits before finishing', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    child.emit('exit', 137);
    await assert.rejects(walk.promise, /exited with code 137/);
});

test('cancel kills the child and rejects with ViewStatsCancelledError', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    walk.cancel();
    await assert.rejects(walk.promise, ViewStatsCancelledError);
    assert.equal(child.killed, 1);
});

test('a result that arrives after cancel, and a second cancel, change nothing', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    walk.cancel();
    child.emit('message', { type: 'done', result });
    child.emit('exit', 1);
    walk.cancel();
    await assert.rejects(walk.promise, ViewStatsCancelledError);
    assert.equal(child.killed, 1, 'killed once, not once per late event');
});

test('cancel after the walk finished is a no-op and does not turn the result into a rejection', async () => {
    const child = new FakeChild();
    const walk = startViewStatsWalk(() => child, request);
    child.emit('message', { type: 'done', result });
    walk.cancel();
    assert.equal(await walk.promise, result);
});

test('rejects when the child cannot be started', async () => {
    const walk = startViewStatsWalk(() => { throw new Error('no utility process'); }, request);
    await assert.rejects(walk.promise, /no utility process/);
});

test('rejects and kills the child when the request cannot be delivered', async () => {
    const child = new FakeChild();
    child.postMessage = () => { throw new Error('channel closed'); };
    const walk = startViewStatsWalk(() => child, request);
    await assert.rejects(walk.promise, /channel closed/);
    assert.equal(child.killed, 1);
});
