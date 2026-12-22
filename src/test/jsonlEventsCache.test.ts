import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { clearJsonlEventsCache, readJsonlEventsCached } from '../utils/jsonlEventsCache';

function fixture(t: { after: (fn: () => void) => void }, content: string): { file: string; reads: () => number; read: () => Promise<string> } {
	const root = fs.mkdtempSync(path.join(__dirname, 'jsonl-events-'));
	t.after(() => { clearJsonlEventsCache(); fs.rmSync(root, { recursive: true, force: true }); });
	const file = path.join(root, 'session.jsonl');
	fs.writeFileSync(file, content);
	let count = 0;
	return { file, reads: () => count, read: async () => { count++; return fs.promises.readFile(file, 'utf8'); } };
}

test('one version of a file is read and parsed once, concurrent callers included', async t => {
	const f = fixture(t, '{"n":1}\nnot json\n\n{"n":2}\n');
	const [a, b] = await Promise.all([readJsonlEventsCached(f.file, true, f.read), readJsonlEventsCached(f.file, true, f.read)]);
	const c = await readJsonlEventsCached(f.file, false, f.read);
	assert.deepEqual(a, [{ n: 1 }, { n: 2 }]);
	assert.equal(b, a);
	assert.equal(c, a);
	assert.equal(f.reads(), 1);
});

test('a changed file is read again', async t => {
	const f = fixture(t, '{"n":1}\n');
	await readJsonlEventsCached(f.file, true, f.read);
	fs.appendFileSync(f.file, '{"n":2}\n');
	assert.equal((await readJsonlEventsCached(f.file, true, f.read)).length, 2);
	assert.equal(f.reads(), 2);
});

test('a guarded caller is not served an unguarded read', async t => {
	const f = fixture(t, '{"n":1}\n');
	await readJsonlEventsCached(f.file, false, f.read);
	assert.deepEqual(await readJsonlEventsCached(f.file, true, async () => undefined), []);
});

test('a refused or failed read is not kept', async t => {
	const f = fixture(t, '{"n":1}\n');
	assert.deepEqual(await readJsonlEventsCached(f.file, true, async () => undefined), []);
	await assert.rejects(readJsonlEventsCached(f.file, true, async () => { throw new Error('busy'); }));
	assert.equal((await readJsonlEventsCached(f.file, true, f.read)).length, 1);
});
