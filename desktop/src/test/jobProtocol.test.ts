import test from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createJobQueue, isJobName, JobCancelledError, startJob, type JobChild, type JobRequest, type ViewStatsResult } from '../jobProtocol';

/** A stand-in for Electron's UtilityProcess that records what the runner does to it. */
class FakeChild extends EventEmitter implements JobChild {
    posted: unknown[] = [];
    killed = 0;
    postMessage(message: unknown): void { this.posted.push(message); }
    kill(): boolean { this.killed++; return true; }
}

const request: JobRequest<'view-stats'> = { type: 'run', job: 'view-stats', files: ['a.jsonl', 'b.jsonl'], otelSnapshotPath: '/otel.json', otelSeedPaths: ['/seed.json'] };
const result: ViewStatsResult = { dailyStats: [], efficiencySessionInputs: [] };

test('sends the request to the child and resolves with its result, then kills it', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    assert.deepEqual(child.posted, [request]);
    child.emit('message', { type: 'done', result });
    assert.equal(await walk.promise, result);
    assert.equal(child.killed, 1, 'the child is not left running after the walk');
});

test('rejects with the message the child reports', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    child.emit('message', { type: 'error', message: 'disk on fire' });
    await assert.rejects(walk.promise, /disk on fire/);
    assert.equal(child.killed, 1);
});

test('ignores messages that are not protocol responses', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    child.emit('message', 'noise');
    child.emit('message', null);
    child.emit('message', { type: 'progress' });
    child.emit('message', { type: 'done', result });
    assert.equal(await walk.promise, result);
});

test('rejects when the child exits before finishing', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    child.emit('exit', 137);
    await assert.rejects(walk.promise, /exited with code 137/);
});

test('cancel kills the child and rejects with JobCancelledError', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    walk.cancel();
    await assert.rejects(walk.promise, JobCancelledError);
    assert.equal(child.killed, 1);
});

test('a result that arrives after cancel, and a second cancel, change nothing', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    walk.cancel();
    child.emit('message', { type: 'done', result });
    child.emit('exit', 1);
    walk.cancel();
    await assert.rejects(walk.promise, JobCancelledError);
    assert.equal(child.killed, 1, 'killed once, not once per late event');
});

test('cancel after the walk finished is a no-op and does not turn the result into a rejection', async () => {
    const child = new FakeChild();
    const walk = startJob(() => child, request);
    child.emit('message', { type: 'done', result });
    walk.cancel();
    assert.equal(await walk.promise, result);
});

test('rejects when the child cannot be started', async () => {
    const walk = startJob(() => { throw new Error('no utility process'); }, request);
    await assert.rejects(walk.promise, /no utility process/);
});

test('rejects and kills the child when the request cannot be delivered', async () => {
    const child = new FakeChild();
    child.postMessage = () => { throw new Error('channel closed'); };
    const walk = startJob(() => child, request);
    await assert.rejects(walk.promise, /channel closed/);
    assert.equal(child.killed, 1);
});

test('isJobName accepts only the known jobs', () => {
    assert.ok(isJobName('view-stats') && isJobName('usage-analysis') && isJobName('customization-matrix') && isJobName('recent-sessions-last90'));
    assert.ok(!isJobName('nope') && !isJobName(undefined) && !isJobName(42));
});

// --- The queue ---------------------------------------------------------------------------------

function queueWithChildren(hooks?: Parameters<typeof createJobQueue>[1]): { queue: ReturnType<typeof createJobQueue>; children: FakeChild[] } {
    const children: FakeChild[] = [];
    const queue = createJobQueue(() => { const child = new FakeChild(); children.push(child); return child; }, hooks);
    return { queue, children };
}

const usageRequest: JobRequest<'usage-analysis'> = { type: 'run', job: 'usage-analysis', files: ['a.jsonl'] };
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

test('queue: runs jobs one at a time, the next only after the previous settled', async () => {
    const { queue, children } = queueWithChildren();
    const first = queue.run(request);
    const second = queue.run(usageRequest);
    await tick();
    assert.equal(children.length, 1, 'the second job waits for the first');
    children[0].emit('message', { type: 'done', result });
    await first.promise;
    await tick();
    assert.equal(children.length, 2);
    assert.deepEqual(children[1].posted, [usageRequest]);
    children[1].emit('message', { type: 'done', result: { marker: 1 } });
    assert.deepEqual(await second.promise, { marker: 1 });
});

test('queue: a failed job does not stop the next one', async () => {
    const { queue, children } = queueWithChildren();
    const first = queue.run(request);
    const second = queue.run(usageRequest);
    await tick();
    children[0].emit('message', { type: 'error', message: 'bad' });
    await assert.rejects(first.promise, /bad/);
    await tick();
    assert.equal(children.length, 2);
    children[1].emit('message', { type: 'done', result: 7 });
    assert.equal(await second.promise, 7);
});

test('queue: cancelling a queued job rejects it at once and never forks it', async () => {
    const { queue, children } = queueWithChildren();
    const first = queue.run(request);
    const second = queue.run(usageRequest);
    const third = queue.run(request);
    second.cancel();
    await assert.rejects(second.promise, JobCancelledError);
    children[0].emit('message', { type: 'done', result });
    await first.promise;
    await tick();
    assert.equal(children.length, 2, 'the cancelled job was skipped; the third one is next');
    assert.deepEqual(children[1].posted, [request]);
    children[1].emit('message', { type: 'done', result });
    assert.equal(await third.promise, result);
});

test('queue: cancelAll kills the running child and rejects everything waiting', async () => {
    const { queue, children } = queueWithChildren();
    const running = queue.run(request);
    const waiting = queue.run(usageRequest);
    await tick();
    queue.cancelAll();
    await assert.rejects(running.promise, JobCancelledError);
    await assert.rejects(waiting.promise, JobCancelledError);
    assert.equal(children[0].killed, 1);
    await tick();
    assert.equal(children.length, 1, 'nothing is forked after cancelAll');
});

test('queue: beforeStart runs right before the fork and afterFinish after the job settled, even when it failed', async () => {
    const events: string[] = [];
    const children: FakeChild[] = [];
    const queue = createJobQueue(() => { events.push('fork'); const child = new FakeChild(); children.push(child); return child; }, {
        beforeStart: () => events.push('before'),
        afterFinish: () => events.push('after'),
    });
    const job = queue.run(request);
    await tick();
    children[0].emit('message', { type: 'error', message: 'x' });
    await assert.rejects(job.promise);
    await tick();
    assert.deepEqual(events, ['before', 'fork', 'after']);
});

test('queue: a hook that throws does not break the job or the queue', async () => {
    const { queue, children } = queueWithChildren({ beforeStart: () => { throw new Error('disk full'); }, afterFinish: () => { throw new Error('disk full'); } });
    const job = queue.run(request);
    await tick();
    children[0].emit('message', { type: 'done', result });
    assert.equal(await job.promise, result);
});
