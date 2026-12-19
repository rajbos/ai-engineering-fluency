import test from 'node:test';
import * as assert from 'node:assert/strict';
import { runJob, type JobHandlers } from '../jobHandlers';
import type { JobRequest } from '../jobProtocol';

function handlersRecording(calls: string[]): JobHandlers {
    return {
        'view-stats': async (files) => { calls.push(`view-stats:${files.join(',')}`); return { dailyStats: [], efficiencySessionInputs: [] }; },
        'usage-analysis': async (files) => { calls.push(`usage-analysis:${files.join(',')}`); return {} as never; },
        'customization-matrix': async (files) => { calls.push(`customization-matrix:${files.join(',')}`); return { value: undefined }; },
        'work-items': async (files) => { calls.push(`work-items:${files.join(',')}`); return {} as never; },
        'repo-heatmap': async (files, request) => { calls.push(`repo-heatmap:${files.join(',')}@${request.repoHeatmapCachePath ?? ''}`); return {} as never; },
        'recent-sessions-last90': async (files) => { calls.push(`recent-sessions-last90:${files.join(',')}`); return []; },
    };
}

test('runs exactly the job the request names, with its files', async () => {
    const calls: string[] = [];
    await runJob({ type: 'run', job: 'usage-analysis', files: ['a', 'b'] }, handlersRecording(calls));
    await runJob({ type: 'run', job: 'customization-matrix', files: ['c'] }, handlersRecording(calls));
    assert.deepEqual(calls, ['usage-analysis:a,b', 'customization-matrix:c']);
});

test('returns the handler result unchanged, including an undefined customization matrix', async () => {
    const result = await runJob({ type: 'run', job: 'customization-matrix', files: [] }, handlersRecording([]));
    assert.deepEqual(result, { value: undefined });
});

test('rejects an unknown job without running anything', async () => {
    const calls: string[] = [];
    const request = { type: 'run', job: 'rm-rf', files: ['a'] } as unknown as JobRequest;
    await assert.rejects(runJob(request, handlersRecording(calls)), /Unknown job "rm-rf"/);
    assert.deepEqual(calls, []);
});

test('a failing handler rejects with its own error', async () => {
    const handlers = { ...handlersRecording([]), 'view-stats': async () => { throw new Error('boom'); } } as JobHandlers;
    await assert.rejects(runJob({ type: 'run', job: 'view-stats', files: [] }, handlers), /boom/);
});

test('the heatmap job receives the request, so it can find its cache file', async () => {
    const calls: string[] = [];
    await runJob({ type: 'run', job: 'repo-heatmap', files: ['a'], repoHeatmapCachePath: 'C:/data/cache.json' }, handlersRecording(calls));
    await runJob({ type: 'run', job: 'work-items', files: ['b'] }, handlersRecording(calls));
    assert.deepEqual(calls, ['repo-heatmap:a@C:/data/cache.json', 'work-items:b']);
});
