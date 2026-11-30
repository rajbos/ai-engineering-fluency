import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeText } from './sanitize.js';

test('sanitizeText strips complete HTML comments', () => {
	assert.equal(sanitizeText('fix <!-- hidden --> parser'), 'fix  parser');
});

test('sanitizeText strips an unclosed <!-- so it cannot open a comment in the PR body', () => {
	const out = sanitizeText('title <!-- <script>alert(1)</script>');
	assert.ok(!out.includes('<!--'), 'no comment opener survives');
	assert.ok(!out.includes('-->'), 'no comment closer survives');
});

test('sanitizeText strips stray comment closers', () => {
	assert.ok(!sanitizeText('a --> b').includes('-->'));
});

test('sanitizeText removes control/invisible characters and truncates', () => {
	assert.equal(sanitizeText('a\u202Eb'), 'ab');
	assert.equal(sanitizeText('x'.repeat(200), 80).length, 80);
	assert.equal(sanitizeText(undefined), '');
});
