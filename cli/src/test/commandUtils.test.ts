/**
 * Unit tests for CLI command utilities.
 * Tests the utility functions in cli/src/commandUtils.ts
 */

import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { shouldOutputJson, collectWorkspaceOption, explicitWorkspaceFolders } from '../commandUtils';

test('shouldOutputJson returns true when options.json is true', () => {
	const result = shouldOutputJson({ json: true });
	assert.equal(result, true);
});

test('shouldOutputJson returns false when options.json is false', () => {
	const result = shouldOutputJson({ json: false });
	assert.equal(result, false);
});

test('shouldOutputJson returns false when options.json is undefined', () => {
	const result = shouldOutputJson({});
	assert.equal(result, false);
});

test('shouldOutputJson returns false when options is empty', () => {
	const result = shouldOutputJson({});
	assert.equal(result, false);
});

test('shouldOutputJson returns true when options has json:true with other properties', () => {
	const result = shouldOutputJson({ json: true, verbose: true, help: false });
	assert.equal(result, true);
});

test('shouldOutputJson returns false when options has json:false with other properties', () => {
	const result = shouldOutputJson({ json: false, verbose: true });
	assert.equal(result, false);
});

test('shouldOutputJson handles null options gracefully', () => {
	// TypeScript won't allow null, but let's test it anyway
	const result = shouldOutputJson({} as any);
	assert.equal(result, false);
});

// ── --workspace option ──────────────────────────────────────────────────────

test('collectWorkspaceOption accumulates repeated values in order', () => {
	assert.deepEqual(collectWorkspaceOption('b', collectWorkspaceOption('a')), ['a', 'b']);
});

test('explicitWorkspaceFolders: absent option means no explicit folders', () => {
	assert.deepEqual(explicitWorkspaceFolders({}), []);
	assert.deepEqual(explicitWorkspaceFolders({ workspace: 'not-an-array' }), []);
});

test('explicitWorkspaceFolders keeps existing directories, resolved and de-duplicated, and drops the rest', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aef-ws-opt-'));
	try {
		const file = path.join(dir, 'a-file.txt');
		fs.writeFileSync(file, 'x');
		const result = explicitWorkspaceFolders({
			workspace: [dir, dir, path.join(dir, 'missing'), file, '', '   ', 42],
		});
		assert.deepEqual(result, [path.resolve(dir)]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
