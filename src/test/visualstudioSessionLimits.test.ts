import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodeMulti, encode, ExtData } from '@msgpack/msgpack';
import { MAX_RAW_CONTENT_CHARS, VisualStudioAdapter } from '../adapters/visualStudioAdapter';
import { stringifyBounded } from '../utils/boundedJson';
import { checkMsgpackBudget, decodeMsgpackBounded, MsgpackBudgetError } from '../utils/msgpackBudget';
import { clearSkippedSessionFiles, getSkippedSessionFiles, MAX_SESSION_FILE_BYTES, readBinaryFileWithSizeGuard, readTextFileWithSizeGuard } from '../utils/safeFileRead';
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
	assert.equal(access.extractContextText([bomb, good, indexed], { values: 0 }), 'kept\nindexed');

	const { keys } = Object;
	Object.keys = (o: object) => { assert.ok(!(o instanceof Uint8Array), 'binary context listed as keys'); return keys(o); };
	try { assert.equal(access.extractContextText([good], { values: 0 }), 'kept'); } finally { Object.keys = keys; }
});

test('all contexts of a file share one budget with its messages, on every path that decodes them', async t => {
	const { maxValues } = VS_SESSION_DECODE_BUDGET;
	// Each context fits a budget of its own; two of them together do not.
	const large = (text: string) => encode([1, { Content: text }, new Array(Math.floor(maxValues * 0.6)).fill(0)]);
	const small = encode([1, { Content: 'small' }]);
	const request = (...contexts: Uint8Array[]) => encode([0, { Content: [[0, { Content: 'q' }]], Model: { ModelId: 'm1' }, Context: contexts.map(c => ({ ValueContainer: [2, c] })) }]);
	const response = encode([0, { Content: [[0, { Content: 'a' }]], Model: [0, { Id: 'm1' }] }]);
	const file = writeSession('many-contexts', encode({ Name: null }), request(large('first'), large('second')), response, request(large('third'), small), response);

	// The first large context and the small one are kept; each pass starts from the same budget.
	const input = 'q'.length + 'first'.length + 'q'.length + 'small'.length;
	for (let pass = 0; pass < 2; pass++) {
		assert.equal((await adapter.getTokens(file)).tokens, input + 2);
		assert.deepEqual(await adapter.getModelUsage(file), { m1: { inputTokens: input, outputTokens: 2, sessions: 0 } });
		assert.deepEqual((await adapter.buildTurns(file)).turns.map(turn => turn.inputTokensEstimate), ['qfirst'.length, 'qsmall'.length]);
	}

	// The messages count too: here they leave less than the context needs.
	const header = encode({ Padding: new Array(Math.floor(maxValues * 0.6)).fill(0) });
	const padded = writeSession('padded', header, request(large('dropped'), small), response);
	assert.equal((await adapter.buildTurns(padded)).turns[0].inputTokensEstimate, 'qsmall'.length);

	// Neither the raw viewer nor MessagePack inside a context's own content is decoded any further.
	const extract = t.mock.method(access, 'extractContextText');
	adapter.getRawFileContent(file);
	assert.equal(extract.mock.callCount(), 0);
	assert.equal(access.extractContextText([{ ValueContainer: [2, encode([1, { Content: small }])] }], { values: 0 }), '');
});

test('the budget is charged for claimed lengths, before the elements are read', () => {
	assert.equal(checkMsgpackBudget(arrayHeader(0xffffffff), BUDGET), 'over-budget');
	assert.equal(checkMsgpackBudget(arrayHeader(500), BUDGET), 'malformed'); // claims more than the data holds
	assert.equal(checkMsgpackBudget(Buffer.concat([arrayHeader(999), Buffer.alloc(999)]), BUDGET), 'ok');
	assert.equal(checkMsgpackBudget(Buffer.concat([arrayHeader(1000), Buffer.alloc(1000)]), BUDGET), 'over-budget');
	assert.equal(checkMsgpackBudget(Buffer.alloc(100), BUDGET), 'ok');
	assert.equal(checkMsgpackBudget(Buffer.alloc(101), BUDGET), 'over-budget');
	const tally = { values: 995 };
	assert.equal(checkMsgpackBudget(Buffer.alloc(6), BUDGET, tally), 'over-budget');
	assert.equal(checkMsgpackBudget(arrayHeader(2), BUDGET, tally), 'malformed');
	assert.equal(tally.values, 995, 'only what is going to be decoded is charged');
	assert.equal(checkMsgpackBudget(Buffer.alloc(5), BUDGET, tally), 'ok');
	assert.equal(tally.values, 1000);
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

test('the raw viewer shows binary values as a short preview, in every form the decoder returns', () => {
	const size = 2 * 1024 * 1024;
	const file = writeSession('binary', encode({ Name: null }), encode([0, {
		Attachment: new Uint8Array(size).fill(0xab),
		Extension: new ExtData(5, new Uint8Array(size).fill(0xcd)),
		Small: new Uint8Array([1, 2, 3]),
	}]));
	const raw = adapter.getRawFileContent(file);
	assert.ok(raw.length < 1000, `${raw.length} characters`);
	const [, message] = JSON.parse(raw);
	assert.equal(message.Attachment, `[binary, ${size} bytes] ${'ab'.repeat(32)}…`);
	assert.deepEqual(message.Extension, { type: 5, data: `[binary, ${size} bytes] ${'cd'.repeat(32)}…` });
	assert.equal(message.Small, '[binary, 3 bytes] 010203');
	// The decoder returns a plain Uint8Array for one and a Buffer for the other input type.
	for (const bytes of [new Uint8Array([1, 2]), Buffer.from([1, 2])]) {
		assert.equal(stringifyBounded(bytes, 100), '"[binary, 2 bytes] 0102"');
	}
});

test('the raw viewer output is bounded, and stays valid JSON when it is cut short', () => {
	// Every control character is escaped to six characters.
	const file = writeSession('escapes', encode({ Name: null }), encode([0, { Text: '\u0001'.repeat(5_000_000) }]), encode([0, { Text: 'after' }]));
	const raw = adapter.getRawFileContent(file);
	assert.ok(raw.length <= MAX_RAW_CONTENT_CHARS + 1000, `${raw.length} characters`);
	assert.match(JSON.parse(raw)[1].Text, /… \[truncated: \d+ more characters\]$/);

	const MAX = 10_000;
	const deep = (levels: number, inner: unknown) => { let v = inner; for (let i = 0; i < levels; i++) { v = [v]; } return v; };
	const cases: Record<string, unknown> = {
		'many items': new Array(50_000).fill(0),
		'many properties': Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`k${i}`, i])),
		'many binaries': new Array(50_000).fill(new Uint8Array(1)),
		'a long key': { ['k'.repeat(50_000)]: 1, next: 2 },
		'indentation': deep(90, new Array(50_000).fill(0)),
	};
	for (const [label, value] of Object.entries(cases)) {
		const json = stringifyBounded(value, MAX);
		// On top of the limit: the markers, and one closing line per open container (at most 100).
		assert.ok(json.length <= MAX + 12_000, `${label}: ${json.length} characters`);
		assert.match(json, /\[truncated/, label);
		JSON.parse(json);
	}
	assert.match(stringifyBounded(deep(100_000, 0), MAX_RAW_CONTENT_CHARS), /nested deeper than/);
});

test('below the limit and without binary values, the raw viewer output is what JSON.stringify writes', () => {
	const value = [{ a: [], b: {}, c: [1, -2.5, null, true, 'q"\n\u2028'], d: new Date(0), e: new Date(NaN), f: NaN, 'k"': { g: [[0]] } }];
	assert.equal(stringifyBounded(value, 10_000), JSON.stringify(value, null, 2));
});

test('the async readers resolve paths without a synchronous file system call', async t => {
	const file = writeSession('async', encode({ Name: null }));
	const native = t.mock.method(fs.realpathSync, 'native');
	assert.ok(await readBinaryFileWithSizeGuard(file, 'test'));
	assert.ok(await readTextFileWithSizeGuard(file, 'test'));
	assert.equal((await adapter.buildTurns(file)).turns.length, 0);
	assert.equal(native.mock.callCount(), 0);
	access.decodeSessionFileSync(file);
	assert.ok(native.mock.callCount() > 0, 'the sync reader goes through the mock');
});
