import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeJsonEnvelopeIncrementally } from '../utils/incrementalJsonWriter';

function tmpFile(): { file: string; cleanup: () => void } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'incremental-json-'));
	return { file: path.join(dir, 'out.json'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const head = { schemaVersion: 1, cacheVersion: 91, cacheId: 'prod', generatedAt: 1_700_000_000_000, entryCount: 4 };
const entries: Record<string, unknown> = {
	'C:\\Users\\me\\a.jsonl': { tokens: 1, nested: { list: [1, 'two', null, true] }, skipped: undefined },
	'/b "quoted"\n.json': { text: 'unicode ✨ ünïcödé \u2028 end', n: -0.5 },
	'/c.json': { when: new Date(0) },
	'/dropped.json': undefined,
	'/fn.json': () => 1,
	'/d.json': [],
};

test('writeJsonEnvelopeIncrementally: writes exactly what JSON.stringify of the whole envelope would', async () => {
	const { file, cleanup } = tmpFile();
	try {
		const result = await writeJsonEnvelopeIncrementally(file, head, 'entries', entries);
		const text = fs.readFileSync(file, 'utf8');
		assert.equal(text, JSON.stringify({ ...head, entries }));
		assert.equal(result.size, fs.statSync(file).size);
		assert.equal(result.mtimeMs, fs.statSync(file).mtimeMs);
	} finally { cleanup(); }
});

test('writeJsonEnvelopeIncrementally: tiny chunks and an empty head or empty entries still match', async () => {
	const { file, cleanup } = tmpFile();
	try {
		await writeJsonEnvelopeIncrementally(file, head, 'entries', entries, { chunkChars: 1 });
		assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ ...head, entries }));
		await writeJsonEnvelopeIncrementally(file, {}, 'entries', entries);
		assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ entries }));
		await writeJsonEnvelopeIncrementally(file, head, 'entries', {});
		assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ ...head, entries: {} }));
	} finally { cleanup(); }
});

test('writeJsonEnvelopeIncrementally: yields to the event loop once a time slice is used up', async () => {
	const { file, cleanup } = tmpFile();
	try {
		let clock = 0;
		let yields = 0;
		const many: Record<string, unknown> = {};
		for (let i = 0; i < 50; i++) { many[`/s${i}.json`] = { i }; }
		await writeJsonEnvelopeIncrementally(file, head, 'entries', many, {
			sliceMs: 10,
			now: () => (clock += 1), // every append costs 1 "ms"
			yieldToEventLoop: async () => { yields++; },
		});
		assert.ok(yields >= 4, `expected a yield about every 10 appends, got ${yields}`);
		assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ ...head, entries: many }));
	} finally { cleanup(); }
});

test('writeJsonEnvelopeIncrementally: lets other work run while it writes a large document', async () => {
	const { file, cleanup } = tmpFile();
	try {
		const big: Record<string, unknown> = {};
		for (let i = 0; i < 5000; i++) { big[`/s${i}.json`] = { tokens: i, text: 'x'.repeat(500) }; }
		let ticks = 0;
		const timer = setInterval(() => { ticks++; }, 0);
		try {
			await writeJsonEnvelopeIncrementally(file, head, 'entries', big, { sliceMs: 0 });
		} finally { clearInterval(timer); }
		assert.ok(ticks > 0, 'timers fired during the write');
		assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ ...head, entries: big }));
	} finally { cleanup(); }
});

test('writeJsonEnvelopeIncrementally: refuses a head that already holds the entries field', async () => {
	const { file, cleanup } = tmpFile();
	try {
		await assert.rejects(writeJsonEnvelopeIncrementally(file, { entries: 1 }, 'entries', {}), /must not contain "entries"/);
	} finally { cleanup(); }
});
