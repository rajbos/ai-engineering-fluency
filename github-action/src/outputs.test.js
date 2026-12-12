import test from 'node:test';
import assert from 'node:assert/strict';

import { finiteOrZero, formatOutputValue } from './outputs.js';
import { toCommentRef } from './github.js';

test('formatOutputValue passes numbers, booleans and single-token strings', () => {
	assert.equal(formatOutputValue(42), '42');
	assert.equal(formatOutputValue(0.25), '0.25');
	assert.equal(formatOutputValue(true), 'true');
	assert.equal(formatOutputValue(false), 'false');
	assert.equal(formatOutputValue('https://github.com/o/r/pull/1#issuecomment-9'), 'https://github.com/o/r/pull/1#issuecomment-9');
});

test('formatOutputValue rejects values that could inject extra output lines', () => {
	assert.throws(() => formatOutputValue('a\nevil=1'));
	assert.throws(() => formatOutputValue('a b'));
	assert.throws(() => formatOutputValue(Number.NaN));
	assert.throws(() => formatOutputValue(Infinity));
	assert.throws(() => formatOutputValue({}));
	assert.throws(() => formatOutputValue(undefined));
});

test('toCommentRef keeps a valid id and https URL only', () => {
	assert.deepEqual(
		toCommentRef({ id: 123, html_url: 'https://github.com/o/r/pull/1#issuecomment-123', body: 'x', user: {} }),
		{ id: 123, url: 'https://github.com/o/r/pull/1#issuecomment-123' },
	);
	assert.throws(() => toCommentRef({ id: '12\n', html_url: 'https://github.com/x' }));
	assert.throws(() => toCommentRef({ id: -1, html_url: 'https://github.com/x' }));
	assert.throws(() => toCommentRef({ id: 1, html_url: 'javascript:alert(1)' }));
	assert.throws(() => toCommentRef({ id: 1, html_url: 'not a url' }));
	assert.throws(() => toCommentRef(null));
	// A newline in the URL is percent-encoded by URL parsing, so it cannot start a new output line.
	assert.ok(!toCommentRef({ id: 1, html_url: 'https://github.com/a b\nc=1' }).url.includes('\n'));
});

test('finiteOrZero turns missing or malformed totals into 0', () => {
	assert.equal(finiteOrZero(12.5), 12.5);
	assert.equal(finiteOrZero(undefined), 0);
	assert.equal(finiteOrZero(null), 0);
	assert.equal(finiteOrZero('7'), 0);
	assert.equal(finiteOrZero(Number.NaN), 0);
	assert.equal(finiteOrZero(Infinity), 0);
	assert.doesNotThrow(() => formatOutputValue(finiteOrZero(undefined) + finiteOrZero(Number.NaN)));
});
