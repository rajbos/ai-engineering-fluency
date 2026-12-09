import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { SessionFileCache } from '../../../src/types';
import type { SessionAggregateInput } from '../../../src/statsHelpers';
import { WRAPPED_SHARES_STATE_KEY, decodePngDataUrl, readStoredShares, shareLinks, wrappedCutoffMs, wrappedSessionInputs } from '../../src/wrappedPanel';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import { SWIPE_MAX_MS, SWIPE_MIN_DISTANCE, swipeDirection } from '../../src/webview/wrapped/swipe';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function cached(extra: Partial<SessionFileCache> = {}): SessionFileCache {
	return { tokens: 100, interactions: 2, modelUsage: {}, mtime: 0, ...extra };
}

function host(entries: Record<string, SessionFileCache | undefined>, retained: SessionAggregateInput[] = []) {
	const calls: Array<{ liveFiles: readonly string[]; cutoffMs: number }> = [];
	return {
		calls,
		getCachedSession: (file: string) => entries[file],
		getEditorName: (file: string) => (file.startsWith('cli') ? 'Copilot CLI' : 'VS Code'),
		getRetainedSessions: (liveFiles: readonly string[], cutoffMs: number) => { calls.push({ liveFiles, cutoffMs }); return retained; },
	};
}

function pngDataUrl(bytes: number[]): string {
	return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
}

test('wrappedCutoffMs: reaches back to January 1 when the year is the longest period', () => {
	assert.equal(wrappedCutoffMs(NOW), new Date(2026, 0, 1).getTime());
});

test('wrappedCutoffMs: in January the previous year is the earliest window', () => {
	assert.equal(wrappedCutoffMs(new Date(2027, 0, 20, 8, 0, 0)), new Date(2026, 0, 1).getTime());
});

test('wrappedCutoffMs: early in the year the rolling 90 days reach back further than January 1', () => {
	// February 10: the year starts January 1, but 90 days back is in the previous November.
	assert.equal(wrappedCutoffMs(new Date(2026, 1, 10, 8, 0, 0)), new Date(2025, 10, 13).getTime());
});

test('wrappedSessionInputs: maps analysed cache entries with their editor and file', () => {
	const a = cached({ tokens: 500 });
	const cli = cached();
	const inputs = wrappedSessionInputs(host({ a, cli }), ['a', 'cli'], NOW);
	assert.deepEqual(inputs, [
		{ editor: 'VS Code', session: a, sessionFile: 'a' },
		{ editor: 'Copilot CLI', session: cli, sessionFile: 'cli' },
	]);
});

test('wrappedSessionInputs: leaves out uncached files and details-only placeholders', () => {
	const inputs = wrappedSessionInputs(host({ real: cached(), placeholder: cached({ detailsOnly: true }) }), ['real', 'placeholder', 'missing'], NOW);
	assert.deepEqual(inputs.map(i => i.sessionFile), ['real']);
});

test('wrappedSessionInputs: appends retained sessions, asked for with the live files and the cutoff', () => {
	const gone = cached({ tokens: 900 });
	const source = host({ a: cached() }, [{ editorType: 'Claude Code', sessionData: gone, mtime: 1, sessionFile: '/gone.jsonl' }]);
	const inputs = wrappedSessionInputs(source, ['a'], NOW);
	assert.deepEqual(inputs.at(-1), { editor: 'Claude Code', session: gone, sessionFile: '/gone.jsonl' });
	assert.deepEqual(source.calls, [{ liveFiles: ['a'], cutoffMs: wrappedCutoffMs(NOW) }]);
});

test('decodePngDataUrl: returns the bytes of a PNG data URL', () => {
	const bytes = decodePngDataUrl(pngDataUrl([...PNG_SIGNATURE, 1, 2, 3]));
	assert.ok(bytes);
	assert.deepEqual([...bytes], [...PNG_SIGNATURE, 1, 2, 3]);
});

test('decodePngDataUrl: rejects anything that is not a PNG data URL', () => {
	assert.equal(decodePngDataUrl(undefined), undefined);
	assert.equal(decodePngDataUrl(42), undefined);
	assert.equal(decodePngDataUrl(''), undefined);
	assert.equal(decodePngDataUrl('data:image/png;base64,'), undefined);
	assert.equal(decodePngDataUrl(`data:image/jpeg;base64,${Buffer.from(PNG_SIGNATURE).toString('base64')}`), undefined);
	assert.equal(decodePngDataUrl('data:image/png;base64,not base64!'), undefined);
	assert.equal(decodePngDataUrl(pngDataUrl([1, 2, 3, 4, 5, 6, 7, 8, 9])), undefined, 'right prefix, wrong signature');
	assert.equal(decodePngDataUrl(pngDataUrl(PNG_SIGNATURE)), undefined, 'a signature with no content');
});

test('decodePngDataUrl: rejects an implausibly large image', () => {
	const huge = Buffer.concat([Buffer.from(PNG_SIGNATURE), Buffer.alloc(12 * 1024 * 1024)]);
	assert.equal(decodePngDataUrl(`data:image/png;base64,${huge.toString('base64')}`), undefined);
});

const memento = (value: unknown) => ({ get: <T>(key: string): T | undefined => (key === WRAPPED_SHARES_STATE_KEY ? value as T : undefined) });
const stored = { id: 'AbCdEfGhIjKlMnOpQrStUv', url: 'https://team.example.test/w/AbCdEfGhIjKlMnOpQrStUv', endpointUrl: 'https://team.example.test' };

test('readStoredShares: returns the well-formed entries and ignores everything else', () => {
	assert.deepEqual(readStoredShares(memento(undefined)), {});
	assert.deepEqual(readStoredShares(memento('nonsense')), {});
	assert.deepEqual(readStoredShares(memento({
		'year-2026': stored,
		last90: { ...stored, extra: 'dropped' },
		last30: { id: 'x', url: 'javascript:alert(1)', endpointUrl: 'https://team.example.test' },
		broken: null,
		partial: { id: 'x' },
	})), { 'year-2026': stored, last90: stored });
});

test('shareLinks: maps each published period of the payload to its link', () => {
	const data = buildWrappedData([], { now: NOW, modelPricing: {}, toolNameMap: {} });
	assert.deepEqual(shareLinks(data, { 'year-2026': stored, last30: { ...stored, url: 'https://team.example.test/w/other' } }), { year: stored.url, last30: 'https://team.example.test/w/other' });
	assert.deepEqual(shareLinks(data, { 'year-2025': stored }), {}, 'a share of another year is not this year\'s');
	assert.deepEqual(shareLinks(undefined, { 'year-2026': stored }), {});
});

test('swipeDirection: a finger moving left goes to the next slide, moving right to the previous', () => {
	assert.equal(swipeDirection(-120, 10, 200), 1);
	assert.equal(swipeDirection(120, -10, 200), -1);
	assert.equal(swipeDirection(-SWIPE_MIN_DISTANCE, 0, SWIPE_MAX_MS), 1, 'exactly at both limits still counts');
});

test('swipeDirection: taps, slow drags and vertical scrolls are not swipes', () => {
	assert.equal(swipeDirection(0, 0, 50), 0, 'a tap');
	assert.equal(swipeDirection(-(SWIPE_MIN_DISTANCE - 1), 0, 200), 0, 'too short');
	assert.equal(swipeDirection(-200, 0, SWIPE_MAX_MS + 1), 0, 'too slow');
	assert.equal(swipeDirection(-100, 90, 200), 0, 'mostly a vertical scroll');
	assert.equal(swipeDirection(60, 300, 200), 0);
});
