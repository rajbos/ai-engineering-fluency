import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';

import {
	DATA_DIR_MIGRATION_MARKER,
	DATA_DIR_NAME,
	LEGACY_DATA_DIR_NAME,
	getDataDirPath,
	getLegacyDataDir,
	isMigratedDataDirEntry,
} from '../dataDir';
import { getMachineLockDir } from '../machineParseLock';

// The migration itself is synchronous and lives in the CLI: see cli/src/test/dataDir.test.ts.

test('folder names: new name for data, legacy name kept for the parse lock', () => {
	const home = path.join('h', 'user');
	assert.equal(DATA_DIR_NAME, '.ai-engineering-fluency');
	assert.equal(LEGACY_DATA_DIR_NAME, '.copilot-token-tracker');
	assert.equal(getDataDirPath(home), path.join(home, '.ai-engineering-fluency'));
	assert.equal(getLegacyDataDir(home), path.join(home, '.copilot-token-tracker'));
	assert.equal(getMachineLockDir(home), path.join(home, LEGACY_DATA_DIR_NAME, 'locks'));
});

test('isMigratedDataDirEntry: data files move, locks, temp files and the marker do not', () => {
	for (const name of ['cli-config.json', 'cli-cache.json', 'search-index.json', 'omp-segment-cache.json']) {
		assert.equal(isMigratedDataDirEntry(name), true, name);
	}
	for (const name of ['locks', 'omp-segment-refresh.lock', 'cli-cache.json.123.tmp', DATA_DIR_MIGRATION_MARKER]) {
		assert.equal(isMigratedDataDirEntry(name), false, name);
	}
});
