import test from 'node:test';
import assert from 'node:assert/strict';

import { COMMENT_MARKER, buildCommentBody, formatTokens, formatUsd } from './commentTemplate.js';
import { sanitizeText } from './sanitize.js';

const base = {
	local: { sessions: 3, tokens: 812000, interactions: 42, costUsd: 2.5, copilotCredits: 2.5, corrections: 4 },
	server: { sessions: 0, tokens: 0, interactions: 0, costUsd: 0, copilotCredits: 0, corrections: 0 },
	cloudCredits: 1.25,
	items: [{ id: 'ref:github.com/acme/widget#12', title: 'Fix the widget', sessions: [{}, {}], tokens: 812000, costUsd: 2.5, copilotCredits: 2.5, corrections: 4, editors: ['Claude Code'] }],
	repository: 'acme/widget',
	prNumber: 12,
	windowDays: 30,
	cliPackage: '@rajbos/ai-engineering-fluency@latest',
	updatedAt: '2026-11-29T12:00:00.000Z',
};

test('comment body carries the marker, the numbers and the work items', () => {
	const body = buildCommentBody(base);
	assert.ok(body.startsWith(COMMENT_MARKER), 'marker first, for idempotent lookup');
	assert.match(body, /\| Agent sessions \| 3 \| — \| — \|/);
	assert.match(body, /\| Tokens \| 812K \|/);
	assert.match(body, /\| Estimated cost \| \$2\.50 \|/);
	assert.match(body, /\| Copilot AI credits \| 2\.50 \| — \| 1\.25 \|/);
	assert.match(body, /\*\*Fix the widget\*\* — 2 session\(s\), 812K tokens, \$2\.50 est\., 2\.50 AI credits, 4 corrections \(Claude Code\)/);
	assert.match(body, /acme\/widget#12/);
	assert.ok(!body.includes('{{'), 'no unfilled placeholders');
});

test('empty data renders dashes and the empty work-items note', () => {
	const body = buildCommentBody({ ...base, local: { sessions: 0, tokens: 0, interactions: 0, costUsd: 0, copilotCredits: 0, corrections: 0 }, cloudCredits: 0, items: [] });
	assert.match(body, /No agent sessions linked to #12/);
	assert.match(body, /\| Tokens \| — \|/);
});

test('formatTokens and formatUsd', () => {
	assert.equal(formatTokens(0), '0');
	assert.equal(formatTokens(999), '999');
	assert.equal(formatTokens(812000), '812K');
	assert.equal(formatTokens(2_500_000), '2.5M');
	assert.equal(formatUsd(0), '$0');
	assert.equal(formatUsd(2.5), '$2.50');
	assert.equal(formatUsd(1234.5), '$1,234.50');
});

test('sanitizeText strips control chars, bidi overrides and all angle brackets, and truncates', () => {
	assert.equal(sanitizeText('fix <!-- hidden --> the bug'), 'fix !-- hidden -- the bug');
	assert.equal(sanitizeText('a Neptune\u202Eworst\u202C b'), 'a Neptuneworst b');
	assert.equal(sanitizeText('x'.repeat(200)).length, 80);
	assert.equal(sanitizeText(undefined), '');
});
