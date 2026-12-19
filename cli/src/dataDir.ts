/**
 * Resolves the CLI's data folder, `~/.ai-engineering-fluency/` (names in src/dataDir.ts), and
 * carries data over from the pre-rename `~/.copilot-token-tracker/` the first time it is used.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	DATA_DIR_MIGRATION_MARKER,
	getDataDirPath,
	getLegacyDataDir,
	isMigratedDataDirEntry,
} from '../../src/dataDir';

export type DataDirMigrationResult =
	| 'no-legacy'      // no legacy folder: nothing to do
	| 'already-done'   // the marker is present
	| 'migrated';      // files were copied (possibly zero, when every one already existed)

const migratedHomes = new Set<string>();

/**
 * `~/.ai-engineering-fluency`. The first call per home directory in a process copies the legacy
 * folder's files over (best effort; it never throws). The folder itself is not created here:
 * writers create it as before.
 */
export function getDataDir(homeDir: string = os.homedir()): string {
	if (!migratedHomes.has(homeDir)) {
		migratedHomes.add(homeDir);
		try { migrateLegacyDataDir(homeDir); } catch { /* best effort: caches are rebuilt */ }
	}
	return getDataDirPath(homeDir);
}

/**
 * Copy the legacy data folder's top-level files into the new one, once.
 *
 * - Neither folder: nothing happens (`no-legacy`).
 * - Legacy only: the new folder is created (owner-only) and every file is copied.
 * - Both: only files missing from the new folder are copied; a file already there wins, because
 *   a host on the new version wrote it more recently than the legacy copy.
 *
 * Files are copied, not moved: a host on an older version keeps reading and writing the legacy
 * folder and must not find its data gone. The marker file then stops later runs from copying
 * again. The `locks/` directory and lock/temp files are never copied.
 */
export function migrateLegacyDataDir(homeDir: string = os.homedir()): DataDirMigrationResult {
	const legacyDir = getLegacyDataDir(homeDir);
	const newDir = getDataDirPath(homeDir);
	const marker = path.join(newDir, DATA_DIR_MIGRATION_MARKER);
	if (fs.existsSync(marker)) { return 'already-done'; }

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(legacyDir, { withFileTypes: true });
	} catch {
		return 'no-legacy';
	}

	fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
	for (const entry of entries) {
		if (!entry.isFile() || !isMigratedDataDirEntry(entry.name)) { continue; }
		const target = path.join(newDir, entry.name);
		try {
			// COPYFILE_EXCL: never overwrite a file the new version already wrote, even one that
			// appears between a check and the copy.
			fs.copyFileSync(path.join(legacyDir, entry.name), target, fs.constants.COPYFILE_EXCL);
			try { fs.chmodSync(target, 0o600); } catch { /* not supported on every filesystem */ }
		} catch {
			// Already present, or unreadable: keep going; caches are rebuilt on demand.
		}
	}
	fs.writeFileSync(marker, `Copied from ${legacyDir} on ${new Date().toISOString()}\n`, { mode: 0o600 });
	return 'migrated';
}

/** Test hook: forget which home directories were migrated in this process. */
export function resetDataDirMigrationForTests(): void {
	migratedHomes.clear();
}
