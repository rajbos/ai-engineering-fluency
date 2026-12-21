// Tests for copilot-usage-block.mjs. Run: node --test .github/workflows/scripts/copilot-usage-block.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { combineSessions, formatSummary, formatUsageBlock, sessionUsage, stageName } from './copilot-usage-block.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'copilot-usage-block.mjs');

function record({ model, effort, nano, input = 100, output = 10, cacheRead = 60, cacheWrite = 30, usageId, status = 'complete' }) {
	return JSON.stringify({
		type: 'session.usage_record',
		data: { usage: {
			accounting: usageId ? { usageId } : undefined,
			model, reasoningEffort: effort, aiCreditsStatus: status,
			copilotUsage: { totalNanoAiu: nano },
			inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
		} },
	});
}

const SESSION = [
	JSON.stringify({ type: 'user.message', data: { content: 'print "session.usage_record" please' } }),
	record({ model: 'claude-opus-5.5', effort: 'high', nano: 2_500_000_000, usageId: 'a' }),
	record({ model: 'claude-opus-5.5', effort: 'high', nano: 2_500_000_000, usageId: 'a' }),
	record({ model: 'claude-opus-5.5', effort: 'high', nano: 1_000_000_000, usageId: 'b' }),
	record({ model: 'gpt-6-luna', nano: 500_000_000, usageId: 'c' }),
	'not json',
	JSON.stringify({ type: 'session.shutdown', data: { modelMetrics: { 'ignored-when-records-exist': { totalNanoAiu: 9e12 } } } }),
].join('\n');

test('sums usage records by model and effort, counting a replayed record once', () => {
	const usage = sessionUsage(SESSION);
	assert.equal(usage.source, 'session.usage_record');
	assert.equal(usage.status, 'complete');
	assert.deepEqual([...usage.models.keys()], ['claude-opus-5.5:high', 'gpt-6-luna']);
	const opus = usage.models.get('claude-opus-5.5:high');
	assert.equal(opus.nanoAiu, 3_500_000_000);
	assert.equal(opus.calls, 2);
	assert.equal(opus.inputTokens, 200);
	assert.equal(usage.models.get('gpt-6-luna').reasoningEffort, null);
});

test('falls back to the last shutdown\'s model metrics, without an effort', () => {
	const text = [
		JSON.stringify({ type: 'session.shutdown', data: { modelMetrics: { old: { totalNanoAiu: 1e9 } } } }),
		JSON.stringify({ type: 'session.shutdown', data: { accountingSnapshot: { modelMetrics: {
			'claude-opus-5.5': { requests: { count: 4 }, totalNanoAiu: 2e9, aiCreditsStatus: 'complete', usage: { inputTokens: 40, outputTokens: 4, cacheReadTokens: 20, cacheWriteTokens: 10 } },
			'no-billing': { usage: { inputTokens: 1 } },
		} } } }),
	].join('\n');
	const usage = sessionUsage(text);
	assert.equal(usage.source, 'session.shutdown');
	assert.deepEqual([...usage.models.keys()], ['claude-opus-5.5']);
	assert.equal(usage.models.get('claude-opus-5.5').calls, 4);
});

test('a session without billing data reports nothing: no estimates', () => {
	assert.equal(sessionUsage(JSON.stringify({ type: 'assistant.message', data: {} })), null);
	assert.equal(combineSessions(['', 'x']), null);
});

test('marks a report incomplete when a record\'s credits are not final', () => {
	const report = combineSessions([record({ model: 'm', nano: 1e9, status: 'pending' })]);
	assert.equal(report.status, 'incomplete');
});

test('prints the block the AI security scan prints, plus a JSON line in the agent API\'s units', () => {
	const report = combineSessions([SESSION, record({ model: 'gpt-6-luna', nano: 250_000_000, usageId: 'd' })]);
	const lines = formatUsageBlock(report);
	assert.deepEqual(lines.slice(0, 4), [
		'Copilot usage:',
		'  total: 400 input, 40 output, 240 cache-read, 120 cache-write, 4.250000 AI credits',
		'  claude-opus-5.5:high: 200 input, 20 output, 120 cache-read, 60 cache-write, 3.500000 AI credits',
		'  gpt-6-luna: 200 input, 20 output, 120 cache-read, 60 cache-write, 0.750000 AI credits',
	]);
	assert.match(lines[4], /^Copilot usage JSON: /);
	const json = JSON.parse(lines[4].slice('Copilot usage JSON: '.length));
	assert.equal(json.type, 'ai_credits');
	assert.equal(json.amount, 4_250_000_000);
	assert.equal(json.sessions, 2);
	assert.deepEqual(json.models.map(m => [m.model, m.reasoningEffort, m.amount]), [['claude-opus-5.5', 'high', 3_500_000_000], ['gpt-6-luna', null, 750_000_000]]);
	assert.match(formatSummary(report).join('\n'), /\| claude-opus-5\.5 \| high \| 2 \| 200 \|/);
});

test('stage names only use characters the usage-block parser accepts', () => {
	assert.equal(stageName('weird model/[x]', 'very high'), 'weird_model__x_:very_high');
});

test('the script reads the session logs under COPILOT_HOME and appends the summary', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-usage-'));
	try {
		fs.mkdirSync(path.join(home, 'session-state', 's1'), { recursive: true });
		fs.writeFileSync(path.join(home, 'session-state', 's1', 'events.jsonl'), SESSION);
		const summary = path.join(home, 'summary.md');
		const out = execFileSync(process.execPath, [SCRIPT, '--copilot-home', home, '--summary', summary], { encoding: 'utf8' });
		assert.match(out, /^Copilot usage:\n {2}total: .* 4\.000000 AI credits$/m);
		assert.match(fs.readFileSync(summary, 'utf8'), /4\.000000 AI Credits/);
		const empty = execFileSync(process.execPath, [SCRIPT, '--copilot-home', path.join(home, 'missing')], { encoding: 'utf8' });
		assert.match(empty, /^No exact Copilot AI Credit usage found/);
		assert.doesNotMatch(empty, /Copilot usage:/);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});
