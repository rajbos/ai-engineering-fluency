import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeText } from './sanitize.js';

test('sanitizeText removes all angle brackets, so no tag or comment syntax survives', () => {
	assert.equal(sanitizeText('fix <!-- hidden --> parser'), 'fix !-- hidden -- parser');
	const out = sanitizeText('title <!-- <script>alert(1)</script> --!>');
	assert.ok(!out.includes('<'), 'no < survives');
	assert.ok(!out.includes('>'), 'no > survives');
	assert.ok(!out.includes('<!--'), 'no comment opener survives');
});

test('sanitizeText removes control/invisible characters and truncates', () => {
	assert.equal(sanitizeText('a\u202Eb'), 'ab');
	assert.equal(sanitizeText('x'.repeat(200), 80).length, 80);
	assert.equal(sanitizeText(undefined), '');
});
