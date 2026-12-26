import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodeMulti, encode } from '@msgpack/msgpack';
import { VisualStudioAdapter } from '../adapters/visualStudioAdapter';
import { checkMsgpackBudget, decodeMsgpackBounded, MsgpackBudgetError } from '../utils/msgpackBudget';
import { clearSkippedSessionFiles, getSkippedSessionFiles, MAX_SESSION_FILE_BYTES } from '../utils/safeFileRead';
import { VisualStudioDataAccess, VS_SESSION_DECODE_BUDGET } from '../visualstudio';

// Outside the OS temp dir, which the guarded readers refuse to read from.
const workDir = fs.mkdtempSync(path.join(process.cwd(), 'vs-limits-test-'));
const sessionsDir = path.join(workDir, '.vs', 'App', 'copilot-chat', 'abc', 'sessions');
fs.mkdirSync(sessionsDir, { recursive: true });
const removeWorkDir = () => fs.rmSync(workDir, { recursive: true, force: true });
process.once('exit', removeWorkDir);
test.after(() => { removeWorkDir(); clearSkippedSessionFiles(); });
test.beforeEach(() => clearSkippedSessionFiles());

const access = new VisualStudioDataAccess();
const adapter = new VisualStudioAdapter(access, text => text.length);
const VERSION = Buffer.from([1]);
const BUDGET = { maxValues: 1000, maxObjects: 100 };

function writeSession(name: string, ...parts: Uint8Array[]): string {
	const file = path.join(sessionsDir, name);
	fs.writeFileSync(file, Buffer.concat([VERSION, ...parts]));
	return file;
}

/** An array header with a 32-bit length, without its elements. */
function arrayHeader(length: number): Buffer {
	const header = Buffer.alloc(5);
	header[0] = 0xdd;
	header.writeUInt32BE(length, 1);
	return header;
}

function normalObjects(): unknown[] {
	const context = encode([1, { Content: 'attached file' }]);
	return [
		{ Name: null, TimeCreated: '2026-01-01T00:00:00Z', TimeUpdated: '2026-01-01T01:00:00Z', Ratio: -1.5, Big: 2 ** 40, When: new Date(0) },
		[0, { Content: [[0, { Content: 'a question' }]], Model: { ModelId: 'm1' }, Context: [{ ValueContainer: [2, context] }] }],
		[0, { Content: [[0, { Content: 'an answer ' + 'x'.repeat(70_000) }], [1, { Function: { Name: 'read', Result: 'y'.repeat(300) } }]], Model: [0, { Id: 'm1' }], Flags: [true, false, -100, -40_000, 70_000] }],
	];
}

async function withQuietConsole<T>(run: () => Promise<T>): Promise<T> {
	const { debug } = console;
	console.debug = () => { /* expected skip message */ };
	try { return await run(); } finally { console.debug = debug; }
}

/** Every adapter method that reads the session file. */
async function assertReadsAsEmpty(file: string): Promise<void> {
	await withQuietConsole(async () => {
		assert.deepEqual(await access.decodeSessionFile(file), []);
		assert.deepEqual(access.decodeSessionFileSync(file), []);
		assert.deepEqual(await adapter.getTokens(file), { tokens: 0, thinkingTokens: 0, actualTokens: 0 });
		assert.equal(await adapter.countInteractions(file), 0);
		assert.deepEqual(await adapter.getModelUsage(file), {});
		assert.equal((await adapter.getMeta(file)).title, undefined);
		assert.deepEqual((await adapter.buildTurns(file)).turns, []);
		assert.equal(adapter.getRawFileContent(file), '[]');
	});
}

test('a normal session decodes exactly as the unbounded decoder does, on every read path', async () => {
	const bytes = Buffer.concat(normalObjects().map(o => encode(o)));
	const file = writeSession('normal', bytes);
	const expected = Array.from(decodeMulti(bytes));
	assert.equal(expected.length, 3);
	assert.deepEqual(await access.decodeSessionFile(file), expected);
	assert.deepEqual(access.decodeSessionFileSync(file), expected);
	assert.equal(await adapter.countInteractions(file), 1);
	assert.deepEqual(await adapter.getModelUsage(file), {
		m1: { inputTokens: 'a question'.length + 'attached file'.length, outputTokens: 70_010, sessions: 0 },
	});
	assert.equal(JSON.parse(adapter.getRawFileContent(file)).length, 3);
});

test('a long session (5,000 turns) stays within the limits', async () => {
	const [header, request, response] = normalObjects();
	const turn = [encode(request), encode({ ...(response as object[]), 1: { Content: [[0, { Content: 'ok' }]], Model: [0, { Id: 'm1' }] } })];
	const file = writeSession('long', encode(header), ...Array.from({ length: 5000 }, () => turn).flat());
	assert.equal(await adapter.countInteractions(file), 5000);
});

test('a file over the size cap is skipped before it is read, and recorded', async () => {
	const file = path.join(sessionsDir, 'oversized');
	fs.closeSync(fs.openSync(file, 'w'));
	fs.truncateSync(file, MAX_SESSION_FILE_BYTES + 1); // sparse
	await assertReadsAsEmpty(file);
	assert.deepEqual(getSkippedSessionFiles().map(f => f.file), [file]);
});

test('many tiny objects, nested or top-level, read as an empty session', async () => {
	const count = VS_SESSION_DECODE_BUDGET.maxValues;
	await assertReadsAsEmpty(writeSession('tiny-nested', arrayHeader(count), Buffer.alloc(count, 0x80)));
	await assertReadsAsEmpty(writeSession('tiny-top-level', Buffer.alloc(VS_SESSION_DECODE_BUDGET.maxObjects + 1, 0x80)));
});

test('attached context is decoded under the same limits, and never listed byte by byte', () => {
	const count = VS_SESSION_DECODE_BUDGET.maxValues;
	const good = { ValueContainer: [2, encode([1, { Content: 'kept' }])] };
	// The Content comes first, so only the limit can keep it out.
	const bomb = { ValueContainer: [2, Buffer.concat([Buffer.from([0x93, 1]), encode({ Content: 'dropped' }), arrayHeader(count), Buffer.alloc(count, 0x80)])] };
	const indexed = { ValueContainer: [2, { ...encode({ Content: 'indexed' }) }] };
	assert.equal(access.extractContextText([bomb, good, indexed]), 'kept\nindexed');

	const { keys } = Object;
	Object.keys = (o: object) => { assert.ok(!(o instanceof Uint8Array), 'binary context listed as keys'); return keys(o); };
	try { assert.equal(access.extractContextText([good]), 'kept'); } finally { Object.keys = keys; }
});

test('the budget is charged for claimed lengths, before the elements are read', () => {
	assert.equal(checkMsgpackBudget(arrayHeader(0xffffffff), BUDGET), 'over-budget');
	assert.equal(checkMsgpackBudget(arrayHeader(500), BUDGET), 'malformed'); // claims more than the data holds
	assert.equal(checkMsgpackBudget(Buffer.concat([arrayHeader(999), Buffer.alloc(999)]), BUDGET), 'ok');
	assert.equal(checkMsgpackBudget(Buffer.concat([arrayHeader(1000), Buffer.alloc(1000)]), BUDGET), 'over-budget');
	assert.equal(checkMsgpackBudget(Buffer.alloc(100), BUDGET), 'ok');
	assert.equal(checkMsgpackBudget(Buffer.alloc(101), BUDGET), 'over-budget');
	assert.throws(() => decodeMsgpackBounded(Buffer.alloc(101), BUDGET), MsgpackBudgetError);
	assert.deepEqual(decodeMsgpackBounded(Buffer.alloc(0), BUDGET), []);
});

test('the check and the decoder agree on every type byte, complete or truncated', () => {
	for (let type = 0; type <= 0xff; type++) {
		for (let length = 0; length <= 40; length++) {
			// Zero payload: every length field is 0 and every element is the integer 0. A map repeats key 0.
			const bytes = Buffer.concat([Buffer.from([type]), Buffer.alloc(length)]);
			// Timestamp and other extension codecs are not the check's concern; type 1 has no codec.
			const extHeader = type >= 0xd4 && type <= 0xd8 ? 1 : 0;
			if (extHeader && length > 0) { bytes[1] = 1; }
			let decodes = true;
			try { Array.from(decodeMulti(bytes)); } catch { decodes = false; }
			assert.equal(checkMsgpackBudget(bytes, BUDGET) === 'ok', decodes, `type 0x${type.toString(16)}, ${length} bytes`);
		}
	}
	const sized: Array<[unknown, string]> = [
		['s'.repeat(40), 'str8'], ['s'.repeat(300), 'str16'], ['s'.repeat(70_000), 'str32'],
		[new Uint8Array(40), 'bin8'], [new Uint8Array(300), 'bin16'], [new Uint8Array(70_000), 'bin32'],
		[new Array(300).fill(7), 'array16'], [Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, i])), 'map16'],
	];
	for (const [value, label] of sized) {
		const bytes = encode(value);
		assert.equal(checkMsgpackBudget(bytes, BUDGET), 'ok', label);
		assert.deepEqual(decodeMsgpackBounded(bytes, BUDGET), [value], label);
		assert.equal(checkMsgpackBudget(bytes.subarray(0, -1), BUDGET), 'malformed', `${label}, truncated`);
	}
});
