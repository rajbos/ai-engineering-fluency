import test from 'node:test';
import * as assert from 'node:assert/strict';
import { extractToolExecutionResultText, extractToolResultText } from '../usageAnalysis';

test('extractToolResultText joins text and value blocks and skips malformed ones', () => {
	const blocks = [
		null,
		undefined,
		'bare string',
		{ type: 'text', text: 'claude ' },
		{ type: 'image', text: 'not text' },
		{ type: 'text', text: 42 },
		{ type: 'text', value: 'jetbrains' },
		{ type: 'text', text: '', value: 'ignored: an empty text still wins' },
	];
	assert.equal(extractToolResultText(blocks), 'claude jetbrains');
	assert.equal(extractToolResultText('plain'), 'plain');
	assert.equal(extractToolResultText({ type: 'text', text: 'not an array' }), '');
	assert.equal(extractToolResultText(undefined), '');
});

test('extractToolExecutionResultText prefers detailedContent, then content, then result blocks', () => {
	const result = [{ type: 'text', value: 'blocks' }];
	assert.equal(extractToolExecutionResultText({ detailedContent: 'full', content: 'short', result }), 'full');
	assert.equal(extractToolExecutionResultText({ detailedContent: '', content: 'short', result }), 'short');
	assert.equal(extractToolExecutionResultText({ content: [], result }), 'blocks');
	assert.equal(extractToolExecutionResultText(null), '');
});
