import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { applyCliShutdownMetrics, createCliShutdownAccumulator } from '../cliShutdownMetrics';
import {
	applyCliUsageRecord,
	createCliUsageRecordAccumulator,
	inFileUsageWins,
	pickCliInFileUsage,
	readCliInFileUsage,
} from '../cliUsageRecords';
import { resolveCliExactUsage, scanCliSessionFile } from '../cliSessionFileScan';
import { estimateTokensFromJsonlSession } from '../tokenEstimation';

/** One `session.usage_record` event as Copilot CLI ~1.0.93+ writes it (fields we do not read are left out). */
function usageRecord(overrides: Record<string, unknown> = {}, usageId = 'u1', timestamp = '2026-10-10T08:11:00.000Z'): Record<string, unknown> {
	return {
		type: 'session.usage_record',
		timestamp,
		data: {
			usage: {
				model: 'claude-opus-5.5',
				inputTokens: 1000,
				outputTokens: 50,
				cacheReadTokens: 800,
				cacheWriteTokens: 150,
				accounting: { usageId, sequence: 1 },
				copilotUsage: { totalNanoAiu: 7000 },
				...overrides,
			},
		},
	};
}

function shutdown(inputTokens: number, outputTokens: number, model = 'claude-opus-5.5'): Record<string, unknown> {
	return { type: 'session.shutdown', timestamp: '2026-10-10T16:00:00.000Z', data: { modelMetrics: { [model]: { usage: { inputTokens, outputTokens } } } } };
}

const toLines = (...events: Array<Record<string, unknown>>): string[] => events.map(e => JSON.stringify(e));

test('applyCliUsageRecord: sums each call per model, with cache tokens and billing', () => {
	const acc = createCliUsageRecordAccumulator();
	applyCliUsageRecord(acc, usageRecord());
	applyCliUsageRecord(acc, usageRecord({ model: 'gpt-6-luna', inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, copilotUsage: { totalNanoAiu: 300 } }, 'u2'));
	applyCliUsageRecord(acc, usageRecord({ inputTokens: 500, outputTokens: 5, cacheReadTokens: 400, cacheWriteTokens: 0 }, 'u3'));

	assert.equal(acc.actualTokens, 1050 + 220 + 505);
	assert.equal(acc.cacheReadTokens, 1200);
	assert.equal(acc.nanoAiu, 7000 + 300 + 7000);
	assert.deepEqual(acc.modelUsage['claude-opus-5.5'], { inputTokens: 1500, outputTokens: 55, sessions: 0, cachedReadTokens: 1200, cacheCreationTokens: 150 });
	assert.deepEqual(acc.modelUsage['gpt-6-luna'], { inputTokens: 200, outputTokens: 20, sessions: 0 });
});

test('applyCliUsageRecord: a record replayed under the same usageId is counted once', () => {
	const acc = createCliUsageRecordAccumulator();
	applyCliUsageRecord(acc, usageRecord());
	applyCliUsageRecord(acc, usageRecord());
	assert.equal(acc.actualTokens, 1050);
	assert.equal(acc.nanoAiu, 7000);
});

test('applyCliUsageRecord: records without a usageId all count, and malformed ones are ignored', () => {
	const acc = createCliUsageRecordAccumulator();
	applyCliUsageRecord(acc, usageRecord({ accounting: undefined }));
	applyCliUsageRecord(acc, usageRecord({ accounting: undefined }));
	applyCliUsageRecord(acc, { type: 'session.usage_record', data: {} });
	applyCliUsageRecord(acc, { type: 'session.usage_record' });
	applyCliUsageRecord(acc, { type: 'assistant.message', data: { usage: { inputTokens: 9 } } });
	applyCliUsageRecord(acc, usageRecord({ model: '__proto__' }, 'u9'));
	applyCliUsageRecord(acc, usageRecord({ inputTokens: 'many', outputTokens: null }, 'u10'));
	assert.equal(acc.actualTokens, 2100);
	assert.equal(Object.keys(acc.modelUsage).join(), 'claude-opus-5.5');
});

test('applyCliUsageRecord: attributes each call to the day it was made on', () => {
	const acc = createCliUsageRecordAccumulator();
	applyCliUsageRecord(acc, usageRecord({}, 'u1', '2026-10-10T12:00:00.000Z'));
	applyCliUsageRecord(acc, usageRecord({}, 'u2', '2026-10-12T12:00:00.000Z'));
	applyCliUsageRecord(acc, usageRecord({}, 'u3', 'not a date'));
	const days = Object.values(acc.dailyActualTokens);
	assert.deepEqual(days, [1050, 1050], 'two dated calls on two days; the undated one is in the total only');
	assert.equal(acc.actualTokens, 3150);
});

test('pickCliInFileUsage: the usage records win only when they add up to more than the shutdown totals', () => {
	const records = createCliUsageRecordAccumulator();
	applyCliUsageRecord(records, usageRecord());

	const lowerShutdown = createCliShutdownAccumulator();
	applyCliShutdownMetrics(lowerShutdown, { 'claude-opus-5.5': { usage: { inputTokens: 100, outputTokens: 5 } } });
	assert.equal(pickCliInFileUsage(lowerShutdown, records)?.source, 'usage-records');
	assert.equal(pickCliInFileUsage(lowerShutdown, records)?.actualTokens, 1050);
	assert.equal(pickCliInFileUsage(lowerShutdown, records)?.cacheReadTokens, 800);

	const higherShutdown = createCliShutdownAccumulator();
	applyCliShutdownMetrics(higherShutdown, { 'claude-opus-5.5': { usage: { inputTokens: 5000, outputTokens: 5 } } });
	assert.equal(pickCliInFileUsage(higherShutdown, records)?.source, 'shutdown');

	const equalShutdown = createCliShutdownAccumulator();
	applyCliShutdownMetrics(equalShutdown, { 'claude-opus-5.5': { usage: { inputTokens: 1000, outputTokens: 50 } } });
	assert.equal(pickCliInFileUsage(equalShutdown, records)?.source, 'shutdown', 'a tie keeps the shutdown totals');

	assert.equal(pickCliInFileUsage(null, records)?.source, 'usage-records');
	assert.equal(pickCliInFileUsage(null, createCliUsageRecordAccumulator()), null, 'records that sum to nothing are not a source');
	assert.equal(pickCliInFileUsage(null, null), null);
});

test('readCliInFileUsage: reads shutdowns and usage records and skips everything else, including broken lines', () => {
	const lines = [
		...toLines({ type: 'user.message', data: { content: 'mentions "session.usage_record" in text' } }),
		'{"type":"session.usage_record", broken',
		...toLines(usageRecord({}, 'u1'), usageRecord({}, 'u2'), shutdown(300, 30)),
		'',
	];
	const inFile = readCliInFileUsage(lines);
	assert.equal(inFile?.source, 'usage-records');
	assert.equal(inFile?.actualTokens, 2100);
	assert.equal(readCliInFileUsage(toLines({ type: 'user.message', data: { content: 'hi' } })), null);
	assert.equal(readCliInFileUsage(toLines(shutdown(300, 30)))?.source, 'shutdown');
});

test('inFileUsageWins: only a strictly higher in-file total replaces looked-up usage', () => {
	assert.equal(inFileUsageWins(101, 100), true);
	assert.equal(inFileUsageWins(100, 100), false);
	assert.equal(inFileUsageWins(0, 0), false);
});

// ── through estimateTokensFromJsonlSession ───────────────────────────────

const lookedUp = (actualTokens: number) => ({ modelUsage: {}, actualTokens, cacheReadTokens: 7, nanoAiu: 99 });

test('estimateTokensFromJsonlSession: usage records replace shutdown totals that fall short of them', () => {
	const content = toLines(usageRecord({}, 'u1'), usageRecord({}, 'u2'), shutdown(300, 30)).join('\n');
	const result = estimateTokensFromJsonlSession(content);
	assert.equal(result.actualTokens, 2100);
	assert.equal(result.cacheReadTokens, 1600);
	assert.equal(result.actualTokensSource, 'usage-records');
	assert.equal(result.modelUsage['claude-opus-5.5'].inputTokens, 2000);
	assert.equal(result.copilotNanoAiu, 14000);
	assert.equal(Object.values(result.dailyActualTokens).reduce((a, b) => a + b, 0), 2100, 'days come from the records, not the shutdown');
});

test('estimateTokensFromJsonlSession: a session with usage records and no shutdown is exact, not estimated', () => {
	const content = toLines(
		{ type: 'assistant.message', data: { model: 'claude-opus-5.5', outputTokens: 50, content: 'x' } },
		usageRecord(),
	).join('\n');
	const result = estimateTokensFromJsonlSession(content);
	assert.equal(result.actualTokens, 1050);
	assert.equal(result.actualTokensSource, 'usage-records');
});

test('estimateTokensFromJsonlSession: shutdown totals stay when they are the higher in-file source', () => {
	const result = estimateTokensFromJsonlSession(toLines(usageRecord(), shutdown(9000, 90)).join('\n'));
	assert.equal(result.actualTokens, 9090);
	assert.equal(result.actualTokensSource, 'shutdown');
});

test('estimateTokensFromJsonlSession: an estimate carries no source', () => {
	const result = estimateTokensFromJsonlSession(toLines({ type: 'assistant.message', data: { model: 'm', outputTokens: 50 } }).join('\n'));
	assert.ok(result.actualTokens > 0);
	assert.equal(result.actualTokensSource, undefined);
});

test('estimateTokensFromJsonlSession: looked-up usage is used unless the file\'s own exact total is higher', () => {
	const content = toLines(usageRecord(), shutdown(300, 30)).join('\n'); // in-file exact: 1050

	const higher = estimateTokensFromJsonlSession(content, lookedUp(5000));
	assert.equal(higher.actualTokens, 5000);
	assert.equal(higher.cacheReadTokens, 7);
	assert.equal(higher.copilotNanoAiu, 99);
	assert.equal(higher.actualTokensSource, 'external');

	const equal = estimateTokensFromJsonlSession(content, lookedUp(1050));
	assert.equal(equal.actualTokensSource, 'external', 'a tie goes to the looked-up usage');

	const lower = estimateTokensFromJsonlSession(content, lookedUp(40));
	assert.equal(lower.actualTokens, 1050, 'a billing table holding 40 tokens of a 1,050-token session does not shrink it');
	assert.equal(lower.cacheReadTokens, 800);
	assert.equal(lower.actualTokensSource, 'usage-records');
	assert.equal(lower.copilotNanoAiu, 7000);
});

test('estimateTokensFromJsonlSession: looked-up usage always replaces an estimate, even a larger one', () => {
	const content = toLines({ type: 'assistant.message', data: { model: 'm', outputTokens: 5000 } }).join('\n');
	const estimated = estimateTokensFromJsonlSession(content).actualTokens;
	const result = estimateTokensFromJsonlSession(content, lookedUp(10));
	assert.ok(estimated > 10);
	assert.equal(result.actualTokens, 10);
	assert.equal(result.actualTokensSource, 'external');
});

// ── scanCliSessionFile: a session file read as a stream ──────────────────

function writeScanFixture(t: import('node:test').TestContext, content: string | Buffer): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctt-cli-scan-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'events.jsonl');
	fs.writeFileSync(file, content);
	return file;
}

/** A tool result big enough that the events around it land in different read chunks (the stream reads 64 KiB at a time). */
const bulkyLine = (bytes: number): string => JSON.stringify({ type: 'tool.execution_complete', data: { result: { content: 'x'.repeat(bytes) } } });

test('scanCliSessionFile: finds the same exact usage as reading the whole file, across read-chunk boundaries', async (t) => {
	const lines = [
		JSON.stringify({ type: 'user.message', data: { content: 'first' } }),
		bulkyLine(70_000),
		...toLines(usageRecord({}, 'u1', '2026-10-10T12:00:00.000Z')),
		bulkyLine(150_000),
		JSON.stringify({ type: 'user.message', data: { content: 'second, quoting "session.usage_record"' } }),
		...toLines(usageRecord({}, 'u2', '2026-10-12T12:00:00.000Z'), usageRecord({}, 'u2', '2026-10-12T12:00:00.000Z')),
		JSON.stringify({ type: 'user.message_rendered', data: { renderedMessage: 'not a second interaction' } }),
		...toLines({ type: 'session.shutdown', timestamp: '2026-10-12T13:00:00.000Z', data: { totalNanoAiu: 20_000, modelMetrics: { 'claude-opus-5.5': { usage: { inputTokens: 300, outputTokens: 30 } } } } }),
	];
	const scan = await scanCliSessionFile(writeScanFixture(t, lines.join('\n') + '\n'));

	assert.deepEqual(scan.inFile, readCliInFileUsage(lines));
	assert.equal(scan.inFile?.source, 'usage-records');
	assert.equal(scan.inFile?.actualTokens, 2100, 'the replayed record is counted once');
	assert.equal(scan.userMessages, 2);
	assert.equal(scan.nanoAiu, 20_000, 'the shutdown\'s running total is higher than the summed records (14,000)');
	assert.deepEqual(Object.values(scan.dailyActualTokens), [1050, 1050]);
});

test('scanCliSessionFile: a last line without a newline is still read', async (t) => {
	const scan = await scanCliSessionFile(writeScanFixture(t, toLines(usageRecord({}, 'u1'), usageRecord({}, 'u2')).join('\n')));
	assert.equal(scan.inFile?.actualTokens, 2100);
});

test('scanCliSessionFile: an over-long line is skipped without losing the lines around it', async (t) => {
	const hugeUserMessage = JSON.stringify({ type: 'user.message', data: { content: 'y'.repeat(300_000) } });
	const hugeRecord = JSON.stringify(usageRecord({ padding: 'z'.repeat(300_000) }, 'too-long'));
	const lines = [...toLines(usageRecord({}, 'u1')), hugeUserMessage, hugeRecord, bulkyLine(300_000), ...toLines(usageRecord({}, 'u2'))];
	const scan = await scanCliSessionFile(writeScanFixture(t, lines.join('\n') + '\n'), 100_000);

	assert.equal(scan.inFile?.actualTokens, 2100, 'the records before and after the long lines are read; the over-long record is not parsed');
	assert.equal(scan.userMessages, 1, 'a user message is told from the first bytes of its line, however long the line is');
});

test('scanCliSessionFile: a file that is one endless line is read without buffering it, and holds nothing', async (t) => {
	const scan = await scanCliSessionFile(writeScanFixture(t, Buffer.alloc(1_000_000)), 100_000);
	assert.deepEqual(scan, { inFile: null, nanoAiu: 0, dailyActualTokens: {}, dailyExactUsage: {}, userMessages: 0, dailyUserMessages: {}, compactions: 0, truncations: 0 });
});

test('scanCliSessionFile: an empty file holds nothing, a missing one rejects', async (t) => {
	assert.equal((await scanCliSessionFile(writeScanFixture(t, ''))).inFile, null);
	await assert.rejects(scanCliSessionFile(path.join(os.tmpdir(), 'ctt-cli-scan-missing', 'events.jsonl')));
});

test('resolveCliExactUsage: the looked-up usage unless the file holds more, with billing from whichever has it', () => {
	const records = createCliUsageRecordAccumulator();
	applyCliUsageRecord(records, usageRecord());
	const inFile = pickCliInFileUsage(null, records)!; // 1,050 tokens
	const looked = (actualTokens: number, nanoAiu = 99) => ({ modelUsage: { m: { inputTokens: actualTokens, outputTokens: 0, sessions: 0 } }, actualTokens, cacheReadTokens: 7, nanoAiu });

	const fileWins = resolveCliExactUsage({ inFile, nanoAiu: 7000 }, looked(40));
	assert.deepEqual({ source: fileWins?.source, actualTokens: fileWins?.actualTokens, cacheReadTokens: fileWins?.cacheReadTokens, nanoAiu: fileWins?.nanoAiu }, { source: 'usage-records', actualTokens: 1050, cacheReadTokens: 800, nanoAiu: 7000 });
	assert.equal(resolveCliExactUsage({ inFile, nanoAiu: 0 }, looked(40))?.nanoAiu, 99, 'no billing in the file: the looked-up billing is kept');
	assert.equal(resolveCliExactUsage({ inFile, nanoAiu: 7000 }, null)?.actualTokens, 1050);

	const lookedUpWins = resolveCliExactUsage({ inFile, nanoAiu: 7000 }, looked(5000));
	assert.deepEqual({ source: lookedUpWins?.source, actualTokens: lookedUpWins?.actualTokens, nanoAiu: lookedUpWins?.nanoAiu }, { source: 'external', actualTokens: 5000, nanoAiu: 99 });
	assert.equal(resolveCliExactUsage({ inFile, nanoAiu: 7000 }, looked(1050))?.source, 'external', 'a tie goes to the looked-up usage');
	assert.equal(resolveCliExactUsage({ inFile, nanoAiu: 7000 }, looked(5000, 0))?.nanoAiu, 7000, 'no looked-up billing: the file\'s is kept');

	assert.equal(resolveCliExactUsage({ inFile: null, nanoAiu: 0 }, looked(5000))?.source, 'external');
	assert.equal(resolveCliExactUsage({ inFile: null, nanoAiu: 0 }, looked(0)), null, 'no tokens anywhere');
	assert.equal(resolveCliExactUsage({ inFile: null, nanoAiu: 0 }, null), null);
});

test('scanCliSessionFile: counts successful compactions and truncations that removed messages', async (t) => {
	const lines = [
		JSON.stringify({ type: 'user.message', data: { content: 'mentions "session.compaction_complete" in text' } }),
		JSON.stringify({ type: 'session.compaction_complete', data: { success: true, outcome: 'applied' } }),
		JSON.stringify({ type: 'session.compaction_complete', data: { success: false } }),
		JSON.stringify({ type: 'session.truncation', data: { messagesRemovedDuringTruncation: 4 } }),
		JSON.stringify({ type: 'session.truncation', data: { messagesRemovedDuringTruncation: 0 } }),
	];
	const scan = await scanCliSessionFile(writeScanFixture(t, lines.join('\n') + '\n'));
	assert.equal(scan.compactions, 1);
	assert.equal(scan.truncations, 1);
	assert.equal(scan.userMessages, 1);
});

test('scanCliSessionFile: counts user messages per local day from their timestamps', async (t) => {
	const day1 = new Date(2026, 11, 17, 12).toISOString();
	const day2 = new Date(2026, 11, 18, 12).toISOString();
	const lines = [
		JSON.stringify({ type: 'user.message', data: { content: 'a' }, timestamp: day1 }),
		JSON.stringify({ type: 'user.message', data: { content: 'b' }, timestamp: day2 }),
		JSON.stringify({ type: 'user.message', data: { content: 'c' }, timestamp: day2 }),
		JSON.stringify({ type: 'user.message', data: { content: 'no timestamp' } }),
	];
	const scan = await scanCliSessionFile(writeScanFixture(t, lines.join('\n') + '\n'));
	assert.equal(scan.userMessages, 4);
	assert.deepEqual(scan.dailyUserMessages, { '2026-12-17': 1, '2026-12-18': 2 });
});
