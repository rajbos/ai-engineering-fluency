import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	clearSkippedSessionFiles,
	getSkippedSessionFiles,
	readTextFileWithSizeGuard,
	readTextFileWithSizeGuardSync,
	readSmallMetadataFile,
} from '../utils/safeFileRead';
import { buildDiagnosticsViewData, buildDiagnosticDataLoadedMessage } from '../diagnosticsViewBuilder';

// Outside the OS temp dir, which the guards refuse to read from.
const workDir = fs.mkdtempSync(path.join(process.cwd(), 'skipped-files-test-'));
const bigFile = path.join(workDir, 'big.jsonl');
const smallFile = path.join(workDir, 'small.jsonl');
fs.writeFileSync(bigFile, 'x'.repeat(2048));
fs.writeFileSync(smallFile, '{}');

const removeWorkDir = () => fs.rmSync(workDir, { recursive: true, force: true });
// Also on process exit: a run that ends before test.after (a runner timeout) would otherwise leave
// the folder in the checkout, where it is easy to commit by accident.
process.once('exit', removeWorkDir);
test.after(() => { removeWorkDir(); clearSkippedSessionFiles(); });
test.beforeEach(() => clearSkippedSessionFiles());

test('oversized files are recorded (async and sync) with an injected cap, small ones are not', async () => {
	const origDebug = console.debug;
	console.debug = () => { /* expected skip message */ };
	try {
		assert.equal(await readTextFileWithSizeGuard(bigFile, 'test', 1024), undefined);
		assert.equal(readTextFileWithSizeGuardSync(bigFile, 'test', 1024), undefined);
		assert.equal(await readTextFileWithSizeGuard(smallFile, 'test', 1024), '{}');
	} finally {
		console.debug = origDebug;
	}
	assert.deepEqual(getSkippedSessionFiles(), [{ file: bigFile, size: 2048, limit: 1024, reason: 'oversized' }]);
});

test('the diagnostics payload and the loaded message carry the skipped files', () => {
	clearSkippedSessionFiles();
	const none = buildDiagnosticsViewData({} as never);
	assert.deepEqual(none.skippedSessionFiles, []);
	const skipped = [{ file: bigFile, size: 2048, limit: 1024, reason: 'oversized' as const }];
	assert.deepEqual(buildDiagnosticsViewData({ skippedSessionFiles: skipped } as never).skippedSessionFiles, skipped);
	assert.deepEqual(buildDiagnosticDataLoadedMessage({ skippedSessionFiles: skipped } as never).skippedSessionFiles, skipped);
});

// The readers pass a mode to open() for static analysis; it must stay a read-only open.
test('the guarded readers never create a missing file and can read a read-only one', async () => {
	const missing = path.join(workDir, 'missing.jsonl');
	const readOnly = path.join(workDir, 'readonly.jsonl');
	fs.writeFileSync(readOnly, '{}');
	fs.chmodSync(readOnly, 0o444);
	const modeBefore = fs.statSync(readOnly).mode;
	const origError = console.error;
	console.error = () => { /* expected open failures */ };
	try {
		assert.equal(await readTextFileWithSizeGuard(missing, 'test'), undefined);
		assert.equal(readTextFileWithSizeGuardSync(missing, 'test'), undefined);
		assert.equal(await readSmallMetadataFile(missing, 'test'), undefined);
		assert.equal(fs.existsSync(missing), false);

		assert.equal(await readTextFileWithSizeGuard(readOnly, 'test'), '{}');
		assert.equal(readTextFileWithSizeGuardSync(readOnly, 'test'), '{}');
		assert.equal(await readSmallMetadataFile(readOnly, 'test'), '{}');
		assert.equal(fs.statSync(readOnly).mode, modeBefore);
	} finally {
		console.error = origError;
		fs.chmodSync(readOnly, 0o644); // Windows cannot delete a read-only file.
	}
});
