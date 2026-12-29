/**
 * Mutation-killing tests for ClaudeCodeDataAccess.getClaudeCodeDailyUsage (issue #3311):
 * per-day human-turn counting, model fallback and the daily-usage cache. Synthetic fixtures only.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { ClaudeCodeDataAccess } from '../claudecode';

const tmpDirs: string[] = [];
after(() => { for (const dir of tmpDirs) { fs.rmSync(dir, { recursive: true, force: true }); } });

// Session data is never read from the OS temp dir, so fixtures live beside the compiled test.
// Local-noon timestamps so the local day key is the same in every time zone.
const ts = (day: number): string => new Date(2026, 0, day, 12).toISOString();
const dayKey = (day: number): string => `2026-01-${String(day).padStart(2, '0')}`;

const human = (day: number | null, extra: Record<string, unknown> = {}) =>
	({ type: 'user', ...(day === null ? {} : { timestamp: ts(day) }), message: { role: 'user', content: 'hello' }, ...extra });
const asst = (day: number, id: string, model?: string) =>
	({ type: 'assistant', timestamp: ts(day), message: { id, ...(model ? { model } : {}), role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } });

function writeSession(events: unknown[], name = 'session'): string {
	const dir = fs.mkdtempSync(path.join(__dirname, 'claude-daily-'));
	tmpDirs.push(dir);
	const file = path.join(dir, `${name}.jsonl`);
	fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
	return file;
}

const interactions = async (events: unknown[]): Promise<Record<string, number>> =>
	(await new ClaudeCodeDataAccess().getClaudeCodeDailyUsage(writeSession(events))).dailyInteractions;

test('dailyInteractions: two human turns on one day count exactly 2', async () => {
	assert.deepEqual(await interactions([human(5), human(5)]), { [dayKey(5)]: 2 });
});

test('dailyInteractions: non-user type, sidechain and non-user role are not counted', async () => {
	assert.deepEqual(await interactions([
		{ type: 'system', timestamp: ts(5), message: { role: 'user', content: 'x' } },
		human(5, { isSidechain: true }),
		{ type: 'user', timestamp: ts(5), message: { role: 'assistant', content: 'x' } },
		{ type: 'user', timestamp: ts(5) },
	]), {});
	assert.deepEqual(await interactions([human(5)]), { [dayKey(5)]: 1 });
});

test('dailyInteractions: an undated turn after a dated event takes that event\'s day', async () => {
	assert.deepEqual(await interactions([human(5), human(null), human(6), human(null)]), { [dayKey(5)]: 2, [dayKey(6)]: 2 });
});

test('dailyInteractions: undated turns before the first dated event move to its day', async () => {
	assert.deepEqual(await interactions([human(null), human(null), human(7)]), { [dayKey(7)]: 3 });
});

test('dailyInteractions: a dated event with no earlier undated turns adds no zero entry', async () => {
	assert.deepEqual(await interactions([asst(7, 'm1'), human(7)]), { [dayKey(7)]: 1 });
});

test('dailyInteractions: undated turns in a file with no dated event fall back to the last usage day (none: dropped)', async () => {
	assert.deepEqual(await interactions([human(null)]), {});
});

test('dailyUsage: assistant event without a model is attributed to "unknown"', async () => {
	const { dailyUsage } = await new ClaudeCodeDataAccess().getClaudeCodeDailyUsage(writeSession([asst(5, 'm1')]));
	assert.deepEqual(Object.keys(dailyUsage[dayKey(5)].modelUsage), ['unknown']);
});

test('dailyUsage: model usage accumulates across events on one day', async () => {
	const { dailyUsage } = await new ClaudeCodeDataAccess().getClaudeCodeDailyUsage(
		writeSession([asst(5, 'm1', 'claude-sonnet-4-5'), asst(5, 'm2', 'claude-sonnet-4-5')]));
	const usage = Object.values(dailyUsage[dayKey(5)].modelUsage);
	assert.equal(usage.length, 1);
	assert.equal(usage[0].inputTokens, 20);
	assert.equal(usage[0].outputTokens, 10);
});

test('cache: reused within the TTL, recomputed at the TTL and when the file version changes', async (t) => {
	const access = new ClaudeCodeDataAccess();
	const file = writeSession([asst(5, 'm1', 'claude-sonnet-4-5')]);
	let now = 1_000_000;
	t.mock.method(Date, 'now', () => now);

	const first = await access.getClaudeCodeDailyUsage(file);
	now += 30_000 - 1;
	assert.strictEqual(await access.getClaudeCodeDailyUsage(file), first, 'hit at TTL-1ms');
	now += 1;
	assert.notStrictEqual(await access.getClaudeCodeDailyUsage(file), first, 'miss at exactly the TTL');

	const before = await access.getClaudeCodeDailyUsage(file);
	fs.appendFileSync(file, JSON.stringify(asst(5, 'm2', 'claude-sonnet-4-5')) + '\n');
	const after2 = await access.getClaudeCodeDailyUsage(file);
	assert.notStrictEqual(after2, before, 'miss when size/mtime changed');
	assert.equal(Object.values(after2.dailyUsage[dayKey(5)].modelUsage)[0].outputTokens, 10);
});

test('cache: holds exactly 64 entries and evicts the oldest at 65', async (t) => {
	const access = new ClaudeCodeDataAccess();
	t.mock.method(Date, 'now', () => 1_000_000);
	const files = Array.from({ length: 65 }, (_, i) => writeSession([asst(5, `m${i}`, 'claude-sonnet-4-5')], `s${i}`));
	const results = [];
	for (let i = 0; i < 64; i++) { results.push(await access.getClaudeCodeDailyUsage(files[i])); }
	assert.strictEqual(await access.getClaudeCodeDailyUsage(files[0]), results[0], 'no eviction at exactly 64');
	await access.getClaudeCodeDailyUsage(files[64]);
	assert.strictEqual(await access.getClaudeCodeDailyUsage(files[1]), results[1], 'only one entry evicted');
	assert.notStrictEqual(await access.getClaudeCodeDailyUsage(files[0]), results[0], 'oldest evicted at 65');
});
