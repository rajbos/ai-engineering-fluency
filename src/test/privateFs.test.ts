/**
 * DA-01: caches holding prompt text, paths or secrets are written owner-only on POSIX.
 * Every test works in its own temp dir; mode assertions are skipped on Windows (no POSIX modes).
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, hasPosixModes, mkdirPrivate, writePrivateTempFile,
} from '../utils/privateFs';
import { writeJsonEnvelopeIncrementally } from '../utils/incrementalJsonWriter';
import { createEmptyIndex, indexSession, loadSearchIndexFromDisk, saveSearchIndexToDisk } from '../sessionSearchIndex';

const POSIX = process.platform !== 'win32';
const SENTINEL = 'DA01-SENTINEL-prompt-text';

function tempDir(t: { after: (fn: () => void) => void }): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-fs-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Assert the POSIX mode; on Windows (no mode bits) only that the path exists. */
function assertMode(p: string, expected: number, message?: string): void {
	const mode = fs.statSync(p).mode & 0o777;
	if (POSIX) { assert.equal(mode, expected, message ?? `${p} is 0o${mode.toString(8)}`); }
}

/** A file left world-readable by an older version (or a crashed run), to prove it gets narrowed. */
function worldReadable(p: string, content = 'old'): void {
	fs.writeFileSync(p, content);
	fs.chmodSync(p, 0o644);
}

test('hasPosixModes is false only on Windows', () => {
	assert.equal(hasPosixModes('win32'), false);
	assert.equal(hasPosixModes('linux'), true);
	assert.equal(hasPosixModes('darwin'), true);
});

test('writePrivateTempFile writes the content', async t => {
	const dir = tempDir(t);
	await writePrivateTempFile(path.join(dir, 'a.tmp'), SENTINEL);
	assert.equal(fs.readFileSync(path.join(dir, 'a.tmp'), 'utf8'), SENTINEL);
});

test('new files are 0o600, and a leftover world-readable temp file is narrowed', async t => {
	const dir = tempDir(t);
	const fresh = path.join(dir, 'fresh.tmp');
	const leftover = path.join(dir, 'leftover.tmp');
	worldReadable(leftover);
	await writePrivateTempFile(fresh, SENTINEL);
	await writePrivateTempFile(leftover, SENTINEL);
	assertMode(fresh, PRIVATE_FILE_MODE);
	assertMode(leftover, PRIVATE_FILE_MODE);
});

test('mkdirPrivate creates owner-only directories but leaves existing ones alone', async t => {
	const dir = tempDir(t);
	const shared = path.join(dir, 'shared');
	fs.mkdirSync(shared);
	fs.chmodSync(shared, 0o755);
	await mkdirPrivate(path.join(shared, 'ours', 'nested'));
	assertMode(path.join(shared, 'ours'), PRIVATE_DIR_MODE);
	assertMode(path.join(shared, 'ours', 'nested'), PRIVATE_DIR_MODE);
	assertMode(shared, 0o755, 'an existing (possibly editor-owned) parent keeps its mode');
});

test('the session search index (prompt text) is saved owner-only', async t => {
	const dir = tempDir(t);
	const indexPath = path.join(dir, 'search', 'index.json');
	fs.mkdirSync(path.dirname(indexPath));
	worldReadable(indexPath, '{}');
	const index = createEmptyIndex();
	indexSession(index, {
		file: '/sessions/a.jsonl', fingerprint: 'f1', editor: 'VS Code', editorId: 'vscode', title: 'title',
		messages: [{ role: 'user', text: SENTINEL, timestamp: null, model: null, turnNumber: 1 }],
	});
	await saveSearchIndexToDisk(index, indexPath);
	assertMode(indexPath, PRIVATE_FILE_MODE, 'replacing a 0o644 index must not keep 0o644');
	const reloaded = await loadSearchIndexFromDisk(indexPath);
	assert.ok(reloaded.byFile['/sessions/a.jsonl'] !== undefined, 'the index still round-trips');
});

test('the search index directory is created owner-only', async t => {
	const dir = tempDir(t);
	const indexPath = path.join(dir, 'fresh-search-dir', 'index.json');
	await saveSearchIndexToDisk(createEmptyIndex(), indexPath);
	assertMode(path.dirname(indexPath), PRIVATE_DIR_MODE);
	assertMode(indexPath, PRIVATE_FILE_MODE);
});

test('the incremental snapshot writer creates and narrows its file to 0o600', async t => {
	const dir = tempDir(t);
	const fresh = path.join(dir, 'snapshot.json.tmp');
	const leftover = path.join(dir, 'leftover.json.tmp');
	worldReadable(leftover);
	await writeJsonEnvelopeIncrementally(fresh, { v: 1 }, 'entries', { '/home/u/repo': { title: SENTINEL } });
	await writeJsonEnvelopeIncrementally(leftover, { v: 1 }, 'entries', {});
	assertMode(fresh, PRIVATE_FILE_MODE);
	assertMode(leftover, PRIVATE_FILE_MODE);
	assert.deepEqual(JSON.parse(fs.readFileSync(fresh, 'utf8')), { v: 1, entries: { '/home/u/repo': { title: SENTINEL } } });
});
