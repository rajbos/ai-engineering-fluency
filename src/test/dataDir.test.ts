import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	DATA_DIR_NAME,
	LEGACY_DATA_DIR_NAME,
	MIGRATION_MARKER_FILE,
	getDataDir,
	getLegacyDataDir,
	migrateLegacyDataDir,
	resetDataDirMigrationForTests,
} from '../dataDir';
import { getMachineLockDir } from '../machineParseLock';

function withHome(fn: (home: string) => void): void {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aief-datadir-'));
	try {
		resetDataDirMigrationForTests();
		fn(home);
	} finally {
		resetDataDirMigrationForTests();
		fs.rmSync(home, { recursive: true, force: true });
	}
}

function seedLegacy(home: string, files: Record<string, string>): string {
	const legacy = getLegacyDataDir(home);
	fs.mkdirSync(path.join(legacy, 'locks'), { recursive: true });
	fs.writeFileSync(path.join(legacy, 'locks', 'session-parse.lock'), '{"pid":1}');
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(legacy, name), content);
	}
	return legacy;
}

test('folder names: new name for data, legacy name kept for the parse lock', () => {
	assert.equal(DATA_DIR_NAME, '.ai-engineering-fluency');
	assert.equal(LEGACY_DATA_DIR_NAME, '.copilot-token-tracker');
	const home = path.join('h', 'user');
	assert.equal(getMachineLockDir(home), path.join(home, LEGACY_DATA_DIR_NAME, 'locks'));
});

test('migration: neither folder present does nothing and creates nothing', () => {
	withHome(home => {
		assert.equal(migrateLegacyDataDir(home), 'no-legacy');
		assert.equal(fs.existsSync(path.join(home, DATA_DIR_NAME)), false);
		assert.equal(fs.existsSync(getLegacyDataDir(home)), false);
		assert.equal(getDataDir(home), path.join(home, DATA_DIR_NAME));
		assert.equal(fs.existsSync(path.join(home, DATA_DIR_NAME)), false, 'getDataDir does not create the folder');
	});
});

test('migration: legacy only copies config, caches and index, but not locks or temp files', () => {
	withHome(home => {
		const legacy = seedLegacy(home, {
			'cli-config.json': '{"version":1,"budget":{"monthlyUsd":50}}',
			'cli-cache.json': '{"version":9,"entries":{}}',
			'search-index.json': '{}',
			'omp-segment-cache.json': '{}',
			'omp-segment-refresh.lock': '123',
			'cli-cache.json.999.tmp': 'partial',
		});

		const dir = getDataDir(home);
		assert.equal(dir, path.join(home, DATA_DIR_NAME));
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), '{"version":1,"budget":{"monthlyUsd":50}}');
		assert.ok(fs.existsSync(path.join(dir, 'cli-cache.json')));
		assert.ok(fs.existsSync(path.join(dir, 'search-index.json')));
		assert.ok(fs.existsSync(path.join(dir, 'omp-segment-cache.json')));
		assert.equal(fs.existsSync(path.join(dir, 'locks')), false, 'locks/ stays in the legacy folder');
		assert.equal(fs.existsSync(path.join(dir, 'omp-segment-refresh.lock')), false);
		assert.equal(fs.existsSync(path.join(dir, 'cli-cache.json.999.tmp')), false);
		assert.ok(fs.existsSync(path.join(dir, MIGRATION_MARKER_FILE)));

		// Copied, not moved: an older host still reading the legacy folder keeps its data.
		assert.ok(fs.existsSync(path.join(legacy, 'cli-config.json')));
		assert.ok(fs.existsSync(path.join(legacy, 'locks', 'session-parse.lock')));
	});
});

test('migration: both present copies only missing files and never overwrites newer ones', () => {
	withHome(home => {
		seedLegacy(home, {
			'cli-config.json': '{"version":1,"budget":{"monthlyUsd":50}}',
			'cli-cache.json': 'old cache',
		});
		const dir = path.join(home, DATA_DIR_NAME);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'cli-cache.json'), 'new cache');

		assert.equal(migrateLegacyDataDir(home), 'migrated');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-cache.json'), 'utf-8'), 'new cache');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), '{"version":1,"budget":{"monthlyUsd":50}}');
	});
});

test('migration: runs once; a file deleted after migrating is not copied back', () => {
	withHome(home => {
		seedLegacy(home, { 'search-index.json': '{}' });
		assert.equal(migrateLegacyDataDir(home), 'migrated');
		const dir = path.join(home, DATA_DIR_NAME);
		fs.rmSync(path.join(dir, 'search-index.json'));

		assert.equal(migrateLegacyDataDir(home), 'already-done');
		assert.equal(fs.existsSync(path.join(dir, 'search-index.json')), false);
	});
});

test('migration: a failure is swallowed by getDataDir', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': '{}' });
		// A file where the new folder should be makes mkdir fail.
		fs.writeFileSync(path.join(home, DATA_DIR_NAME), 'not a folder');
		assert.doesNotThrow(() => getDataDir(home));
	});
});
