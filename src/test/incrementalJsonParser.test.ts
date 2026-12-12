import test from 'node:test';
import * as assert from 'node:assert/strict';
import { parseJsonIncrementally } from '../utils/incrementalJsonParser';

const parse = (text: string, field = 'entries') => parseJsonIncrementally(Buffer.from(text, 'utf8'), field);

async function assertSameAsJsonParse(text: string, field = 'entries'): Promise<void> {
	assert.deepStrictEqual(await parse(text, field), JSON.parse(text), text.slice(0, 120));
}

const tricky = {
	schemaVersion: 1,
	cacheVersion: 91,
	cacheId: 'prod "quoted" {braces} [brackets] \\ back',
	entries: {
		'C:\\Users\\me\\a.jsonl': { tokens: 1, nested: { list: [1, 'two', null, true, false, { deep: ['}', ']', '{'] }] } },
		'/b "quoted"\n.json': { text: 'unicode ✨ \u2028 \u0000 ünï "\\" end}', n: -0.5e-10 },
		'/c.json': [],
		'/d.json': {},
		'/e.json': 'just a string with } and ,',
		'/f.json': 12345678901234567890,
		'/g.json': null,
	},
	trailer: [1, { x: '}' }],
};

test('parseJsonIncrementally: matches JSON.parse on compact and pretty-printed documents', async () => {
	await assertSameAsJsonParse(JSON.stringify(tricky));
	await assertSameAsJsonParse(JSON.stringify(tricky, null, 2));
	await assertSameAsJsonParse(JSON.stringify(tricky, null, '\t'));
	await assertSameAsJsonParse(` \r\n ${JSON.stringify(tricky)} \n\t`);
	await assertSameAsJsonParse('{"a":"\\u007b\\u0022","entries":{"\\u0041":1}}');
});

test('parseJsonIncrementally: empty, missing and non-object fields behave like JSON.parse', async () => {
	await assertSameAsJsonParse('{}');
	await assertSameAsJsonParse('{"entries":{}}');
	await assertSameAsJsonParse('{"a":1}');
	await assertSameAsJsonParse('{"entries":[1,2,{"x":3}]}');
	await assertSameAsJsonParse('{"entries":5}');
	await assertSameAsJsonParse('{"entries":"text"}');
	await assertSameAsJsonParse('[1,{"entries":{}}]');
	await assertSameAsJsonParse('"top-level string"');
	await assertSameAsJsonParse('42');
	await assertSameAsJsonParse('{"other":{"a":1}}', 'other');
});

test('parseJsonIncrementally: duplicate keys keep the last value, as JSON.parse does', async () => {
	await assertSameAsJsonParse('{"a":1,"entries":{"k":1,"k":2},"a":3}');
	await assertSameAsJsonParse('{"entries":{"k":1},"entries":{"j":2}}');
});

test('parseJsonIncrementally: a __proto__ key is an own property and never changes the prototype', async () => {
	const text = '{"__proto__":{"polluted":1},"entries":{"__proto__":{"polluted":2},"ok":1}}';
	const result = await parse(text) as Record<string, any>;
	assert.deepStrictEqual(result, JSON.parse(text));
	assert.equal(Object.getPrototypeOf(result), Object.prototype);
	assert.equal(Object.getPrototypeOf(result.entries), Object.prototype);
	assert.ok(Object.prototype.hasOwnProperty.call(result.entries, '__proto__'));
	assert.equal(({} as any).polluted, undefined);
});

test('parseJsonIncrementally: rejects every document JSON.parse rejects', async () => {
	const bad = [
		'', '{', '{"entries":{', '{"entries":{"a":1}', '{"entries":{"a":1}}}', '{"entries":{"a":1}} x',
		'{"entries":{"a" 1}}', '{"entries":{"a":1,}}', '{"entries":{,"a":1}}', '{"entries":{"a":1 "b":2}}',
		'{"entries":{"a":}}', '{"entries":{"a":tru}}', '{"entries":{"a":"unterminated}}', '{"entries":{"a":[1,2}}',
		'{"entries":{"a":{"b":1]}}', '{"entries":{a:1}}', "{'entries':{}}", '{"entries":{"a":1}},',
		'{"entries":{"a":01}}', '{"entries":{"a":"raw\ncontrol"}}', '{"x":1,}', '{"x" "y"}', '{"entries":{"a":NaN}}',
	];
	for (const text of bad) {
		assert.throws(() => JSON.parse(text), SyntaxError, `JSON.parse should reject ${JSON.stringify(text)}`);
		await assert.rejects(parse(text), SyntaxError, `should reject ${JSON.stringify(text)}`);
	}
});

test('parseJsonIncrementally: matches JSON.parse on randomly generated documents', async () => {
	let seed = 12345;
	const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
	const chars = ['a', 'Z', '0', ' ', '"', '\\', '{', '}', '[', ']', ',', ':', '\n', '✨', '\u2028', '\u0001'];
	const randomString = () => Array.from({ length: Math.floor(rand() * 8) }, () => chars[Math.floor(rand() * chars.length)]).join('');
	const randomValue = (depth: number): unknown => {
		const kind = Math.floor(rand() * (depth > 3 ? 5 : 7));
		switch (kind) {
			case 0: return null;
			case 1: return rand() < 0.5;
			case 2: return Math.round((rand() - 0.5) * 1e6) / 100;
			case 3: return randomString();
			case 4: return Math.floor(rand() * 1e9);
			case 5: return Array.from({ length: Math.floor(rand() * 4) }, () => randomValue(depth + 1));
			default: return Object.fromEntries(Array.from({ length: Math.floor(rand() * 4) }, () => [randomString(), randomValue(depth + 1)]));
		}
	};
	for (let n = 0; n < 300; n++) {
		const doc: Record<string, unknown> = { head: randomValue(0) };
		doc.entries = Object.fromEntries(Array.from({ length: Math.floor(rand() * 6) }, () => [randomString(), randomValue(1)]));
		doc.tail = randomValue(0);
		await assertSameAsJsonParse(JSON.stringify(doc, null, n % 3 === 0 ? 2 : undefined));
	}
});

test('parseJsonIncrementally: yields to the event loop once a time slice is used up', async () => {
	let clock = 0;
	let yields = 0;
	const entries: Record<string, unknown> = {};
	for (let i = 0; i < 50; i++) { entries[`/s${i}.json`] = { i }; }
	const text = JSON.stringify({ schemaVersion: 1, entries });
	const result = await parseJsonIncrementally(Buffer.from(text, 'utf8'), 'entries', {
		sliceMs: 10,
		now: () => (clock += 1),
		yieldToEventLoop: async () => { yields++; },
	});
	assert.ok(yields >= 4, `expected a yield about every 10 entries, got ${yields}`);
	assert.deepStrictEqual(result, JSON.parse(text));
});

test('parseJsonIncrementally: lets other work run while it parses a large document', async () => {
	const entries: Record<string, unknown> = {};
	for (let i = 0; i < 5000; i++) { entries[`/s${i}.json`] = { tokens: i, text: 'x'.repeat(500) }; }
	const text = JSON.stringify({ schemaVersion: 1, entries });
	let ticks = 0;
	const timer = setInterval(() => { ticks++; }, 0);
	let result: unknown;
	try {
		result = await parseJsonIncrementally(Buffer.from(text, 'utf8'), 'entries', { sliceMs: 0 });
	} finally { clearInterval(timer); }
	assert.ok(ticks > 0, 'timers fired during the parse');
	assert.deepStrictEqual(result, JSON.parse(text));
});

test('parseJsonIncrementally: decodes multi-byte and invalid UTF-8 exactly as a whole-file decode would', async () => {
	const prefix = Buffer.from('{"entries":{"k✨":"ü', 'utf8');
	const invalid = Buffer.from([0xff, 0xc3]); // a stray byte and a truncated two-byte sequence
	const suffix = Buffer.from('","j":["}"]},"t":"€"}', 'utf8');
	const bytes = Buffer.concat([prefix, invalid, suffix]);
	assert.deepStrictEqual(await parseJsonIncrementally(bytes, 'entries'), JSON.parse(bytes.toString('utf8')));
	const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	assert.deepStrictEqual(await parseJsonIncrementally(view, 'entries'), JSON.parse(bytes.toString('utf8')), 'a plain Uint8Array view works too');
});
