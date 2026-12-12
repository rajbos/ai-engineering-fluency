import test from 'node:test';
import * as assert from 'node:assert/strict';

import { spliceSessionSample, type SampleSource, type SpliceOptions } from '../../src/efficiencySessionSample';

const SAMPLE_START = 1_000;
const WINDOW_START = 5_000;

function src(sessionFile: string, mtime: number, sessionData = sessionFile): SampleSource<string> {
	return { sessionFile, mtime, sessionData };
}

function opts(overrides: Partial<SpliceOptions> = {}): SpliceOptions {
	return {
		windowCutoffMs: WINDOW_START,
		sampleCutoffMs: SAMPLE_START,
		normalize: f => f.toLowerCase().replace(/\\/g, '/'),
		stillExists: () => false,
		...overrides,
	};
}

const files = (sample: SampleSource<string>[]) => sample.map(s => `${s.sessionFile}@${s.mtime}:${s.sessionData}`).sort();

test('spliceSessionSample: keeps entries older than the window and takes the refresh\'s reading inside it', () => {
	const current = [src('old', 2_000), src('recent', 6_000, 'stale')];
	const fresh = [src('recent', 6_500, 'new'), src('brand-new', 7_000)];
	assert.deepEqual(files(spliceSessionSample(current, fresh, opts())), [
		'brand-new@7000:brand-new', 'old@2000:old', 'recent@6500:new',
	]);
});

test('spliceSessionSample: a file that moved into the window is not counted twice', () => {
	// Last sampled while it was older than the window, then written to again.
	const current = [src('C:\\a\\x.jsonl', 2_000, 'before')];
	const fresh = [src('c:/a/x.jsonl', 6_000, 'after')];
	const result = spliceSessionSample(current, fresh, opts());
	assert.equal(result.length, 1);
	assert.equal(result[0].sessionData, 'after');
});

test('spliceSessionSample: an in-window file the refresh no longer found drops out (deleted)', () => {
	const current = [src('gone', 6_000)];
	assert.deepEqual(spliceSessionSample(current, [], opts()), []);
});

test('spliceSessionSample: an in-window file that still exists but was not read keeps its previous reading', () => {
	// Its parse errored or was deferred to the background this refresh.
	const current = [src('slow', 6_000, 'previous'), src('gone', 6_000)];
	const result = spliceSessionSample(current, [], opts({ stillExists: key => key === 'slow' }));
	assert.deepEqual(files(result), ['slow@6000:previous']);
});

test('spliceSessionSample: existence is checked by normalized path', () => {
	const current = [src('C:\\A\\slow.jsonl', 6_000)];
	const seen: string[] = [];
	spliceSessionSample(current, [], opts({ stillExists: key => { seen.push(key); return true; } }));
	assert.deepEqual(seen, ['c:/a/slow.jsonl']);
});

test('spliceSessionSample: entries that aged out of the sample are dropped, old and fresh alike', () => {
	const current = [src('ancient', 999)];
	const fresh = [src('also-ancient', 500)];
	assert.deepEqual(spliceSessionSample(current, fresh, opts({ windowCutoffMs: 0 })), []);
});

test('spliceSessionSample: an empty sample is filled from the refresh alone', () => {
	assert.deepEqual(files(spliceSessionSample([], [src('a', 6_000)], opts())), ['a@6000:a']);
});
