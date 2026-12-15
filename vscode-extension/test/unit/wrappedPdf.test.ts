import test from 'node:test';
import * as assert from 'node:assert/strict';
import { buildStoryPdf, readJpegPages } from '../../src/wrappedPdf';

// The test shim's bare `window` would make jsPDF take this for a browser; the extension host has none.
delete (globalThis as { window?: unknown }).window;

/** The headers of a 1920 x 1080 colour JPEG, which is all a PDF writer reads; `mark` tells pages apart. */
function jpeg(mark: number): Uint8Array {
	const size = [1080 >> 8, 1080 & 255, 1920 >> 8, 1920 & 255];
	return new Uint8Array([
		0xff, 0xd8,
		0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
		0xff, 0xc0, 0, 17, 8, ...size, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
		0xff, 0xfe, 0, 6, mark, mark, mark, mark,
		0xff, 0xd9,
	]);
}

test('buildStoryPdf: one widescreen page per picture, in order, each filling its page', async () => {
	const pages = [jpeg(65), jpeg(66), jpeg(67)];
	const file = Buffer.from(await buildStoryPdf(pages, 'AI Engineering Wrapped')).toString('latin1');
	assert.ok(file.startsWith('%PDF-'));
	assert.match(file, /\/Count 3\b/);
	assert.equal(file.match(/\/MediaBox \[0 0 960\.? 540\.?\]/g)?.length, 3, 'landscape, all the same size');
	assert.equal(file.match(/960\.? 0 0 540\.? 0\.? 0\.? cm/g)?.length, 3, 'full bleed');
	assert.match(file, /\/Title \(AI Engineering Wrapped\)/);
	const at = pages.map(page => file.indexOf(Buffer.from(page).toString('latin1')));
	assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], `the pictures go in untouched and in order: ${at.join()}`);
});

test('readJpegPages: takes JPEGs as ArrayBuffers or Uint8Arrays, and nothing else', () => {
	const page = jpeg(65);
	assert.deepEqual(readJpegPages([page, page.buffer])?.map(read => read.length), [page.length, page.length]);
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	for (const bad of [undefined, 'pages', {}, [], [page, png], [page, undefined], [page, 'x'], [new Uint8Array(2)], new Array(61).fill(page)]) {
		assert.equal(readJpegPages(bad), undefined);
	}
});
