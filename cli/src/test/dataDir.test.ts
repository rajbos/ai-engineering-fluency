/** Migration of the pre-rename ~/.copilot-token-tracker data folder (cli/src/dataDir.ts). */
import test, { mock } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';

import { DATA_DIR_NAME, dataDirMigrationMarker, getLegacyDataDir } from '../../../src/dataDir';
import { getCacheDir, getSettingsDir, migrateLegacyDataDir, resetDataDirMigrationForTests } from '../dataDir';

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

// The module object itself: `import * as fs` is a namespace copy whose bindings cannot be mocked.
const fsModule = createRequire(__filename)('fs') as typeof fs;

const CONFIG = '{"version":1,"budget":{"monthlyUsd":50}}';

/** Files in the new folder, without temp files (none may be left behind). */
function listNew(home: string): string[] {
	return fs.readdirSync(path.join(home, DATA_DIR_NAME)).sort();
}

test('migration: neither folder present does nothing and creates nothing', () => {
	withHome(home => {
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'no-legacy');
		assert.equal(migrateLegacyDataDir(home, 'caches'), 'no-legacy');
		assert.equal(getSettingsDir(home), path.join(home, DATA_DIR_NAME));
		assert.equal(getCacheDir(home), path.join(home, DATA_DIR_NAME));
		assert.equal(fs.existsSync(path.join(home, DATA_DIR_NAME)), false, 'resolving does not create the folder');
		assert.equal(fs.existsSync(getLegacyDataDir(home)), false);
	});
});

test('migration: legacy only copies each group when its path is resolved, never locks or temp files', () => {
	withHome(home => {
		const legacy = seedLegacy(home, {
			'cli-config.json': CONFIG,
			'cli-cache.json': '{"version":9,"entries":{}}',
			'search-index.json': '{}',
			'omp-segment-cache.json': '{}',
			'omp-segment-refresh.lock': '123',
			'cli-cache.json.999.tmp': 'partial',
		});

		// Settings alone (e.g. a --no-cache run reading the budget) copy no cache files.
		const dir = getSettingsDir(home);
		assert.deepEqual(listNew(home), [dataDirMigrationMarker('settings'), 'cli-config.json'].sort());
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), CONFIG);

		getCacheDir(home);
		assert.deepEqual(listNew(home), [
			dataDirMigrationMarker('caches'), dataDirMigrationMarker('settings'),
			'cli-cache.json', 'cli-config.json', 'omp-segment-cache.json', 'search-index.json',
		].sort(), 'no locks/, lock file, temp file or leftover migration temp file');

		// Copied, not moved: an older host still reading the legacy folder keeps its data.
		assert.ok(fs.existsSync(path.join(legacy, 'cli-config.json')));
		assert.ok(fs.existsSync(path.join(legacy, 'locks', 'session-parse.lock')));
	});
});

test('migration: both present copies only missing files and never overwrites newer ones', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': CONFIG, 'cli-cache.json': 'old cache' });
		const dir = path.join(home, DATA_DIR_NAME);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'cli-cache.json'), 'new cache');

		assert.equal(migrateLegacyDataDir(home, 'caches'), 'migrated');
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-cache.json'), 'utf-8'), 'new cache');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), CONFIG);
	});
});

test('migration: runs once; a file deleted after migrating is not copied back', () => {
	withHome(home => {
		seedLegacy(home, { 'search-index.json': '{}' });
		assert.equal(migrateLegacyDataDir(home, 'caches'), 'migrated');
		const dir = path.join(home, DATA_DIR_NAME);
		fs.rmSync(path.join(dir, 'search-index.json'));

		assert.equal(migrateLegacyDataDir(home, 'caches'), 'already-done');
		assert.equal(fs.existsSync(path.join(dir, 'search-index.json')), false);
	});
});

test('migration: a failed copy writes no marker, so the next run retries it', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': CONFIG });
		const failing = mock.method(fsModule, 'copyFileSync', () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
		try {
			assert.equal(migrateLegacyDataDir(home, 'settings'), 'incomplete');
		} finally {
			failing.mock.restore();
		}
		const dir = path.join(home, DATA_DIR_NAME);
		assert.equal(fs.existsSync(path.join(dir, dataDirMigrationMarker('settings'))), false);
		assert.equal(fs.existsSync(path.join(dir, 'cli-config.json')), false);
		assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), [], 'no temp files left');

		assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated', 'retried once access is back');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), CONFIG);
	});
});

test('migration: a symlinked legacy config is followed and its contents copied', (t) => {
	withHome(home => {
		const legacy = seedLegacy(home, {});
		const real = path.join(home, 'dotfiles-config.json');
		fs.writeFileSync(real, CONFIG);
		try {
			fs.symlinkSync(real, path.join(legacy, 'cli-config.json'), 'file');
		} catch {
			t.skip('symlinks need extra privileges on this machine');
			return;
		}
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
		const copied = path.join(home, DATA_DIR_NAME, 'cli-config.json');
		assert.equal(fs.readFileSync(copied, 'utf-8'), CONFIG);
		assert.equal(fs.lstatSync(copied).isSymbolicLink(), false, 'a regular file, not a copied link');
	});
});

test('migration: a symlink whose target is unavailable is retried, not skipped for good', (t) => {
	withHome(home => {
		const legacy = seedLegacy(home, {});
		const real = path.join(home, 'dotfiles-config.json');
		try {
			fs.symlinkSync(real, path.join(legacy, 'cli-config.json'), 'file'); // target missing for now
		} catch {
			t.skip('symlinks need extra privileges on this machine');
			return;
		}
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'incomplete');
		assert.equal(fs.existsSync(path.join(home, DATA_DIR_NAME, dataDirMigrationMarker('settings'))), false);

		fs.writeFileSync(real, CONFIG); // the target comes back
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
		assert.equal(fs.readFileSync(path.join(home, DATA_DIR_NAME, 'cli-config.json'), 'utf-8'), CONFIG);
	});
});

test('migration: without hard links, publishing still never replaces a newer file', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': CONFIG, 'cli-cache.json': 'old cache' });
		const dir = path.join(home, DATA_DIR_NAME);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'cli-config.json'), '{"newer":true}');
		const noLinks = mock.method(fsModule, 'linkSync', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
		try {
			assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
			assert.equal(migrateLegacyDataDir(home, 'caches'), 'migrated');
		} finally {
			noLinks.mock.restore();
		}
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), '{"newer":true}');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-cache.json'), 'utf-8'), 'old cache');
		assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), [], 'no temp files left');
	});
});

test('migration: a legacy file an older host rewrites during the copy is copied again', () => {
	withHome(home => {
		const legacy = seedLegacy(home, { 'cli-config.json': CONFIG });
		const source = path.join(legacy, 'cli-config.json');
		const newer = '{"version":1,"budget":{"monthlyUsd":75}}';
		const realCopy = fsModule.copyFileSync;
		let calls = 0;
		const racing = mock.method(fsModule, 'copyFileSync', (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
			realCopy(src, dest, mode);
			if (++calls === 1) { // an older CLI saves a new budget right after our first copy
				fs.writeFileSync(source, newer);
				fs.utimesSync(source, new Date(), new Date(Date.now() + 5_000));
			}
		});
		try {
			assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
		} finally {
			racing.mock.restore();
		}
		assert.equal(fs.readFileSync(path.join(home, DATA_DIR_NAME, 'cli-config.json'), 'utf-8'), newer);
	});
});

test('migration: a legacy file that never stops changing leaves the group incomplete', () => {
	withHome(home => {
		const legacy = seedLegacy(home, { 'cli-config.json': CONFIG });
		const source = path.join(legacy, 'cli-config.json');
		const realCopy = fsModule.copyFileSync;
		let n = 0;
		const racing = mock.method(fsModule, 'copyFileSync', (src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
			realCopy(src, dest, mode);
			fs.writeFileSync(source, CONFIG + ' '.repeat(++n)); // size changes every time
		});
		try {
			assert.equal(migrateLegacyDataDir(home, 'settings'), 'incomplete');
		} finally {
			racing.mock.restore();
		}
		const dir = path.join(home, DATA_DIR_NAME);
		assert.equal(fs.existsSync(path.join(dir, dataDirMigrationMarker('settings'))), false);
		assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), [], 'no temp files left');
	});
});

test('migration: a racing run that already published a file keeps its copy', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': CONFIG });
		const dir = path.join(home, DATA_DIR_NAME);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'cli-config.json'), '{"winner":true}');
		assert.equal(migrateLegacyDataDir(home, 'settings'), 'migrated');
		assert.equal(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf-8'), '{"winner":true}');
	});
});

test('migration: a failure is swallowed by the path resolvers', () => {
	withHome(home => {
		seedLegacy(home, { 'cli-config.json': '{}' });
		// A file where the new folder should be makes mkdir fail.
		fs.writeFileSync(path.join(home, DATA_DIR_NAME), 'not a folder');
		assert.doesNotThrow(() => getSettingsDir(home));
		assert.doesNotThrow(() => getCacheDir(home));
	});
});
