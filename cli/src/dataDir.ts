/**
 * Resolves the CLI's data folder, `~/.ai-engineering-fluency/` (names in src/dataDir.ts), and
 * carries data over from the pre-rename `~/.copilot-token-tracker/` the first time it is used.
 *
 * Two groups migrate separately: `settings` (`cli-config.json`, which cannot be rebuilt) when the
 * config path is resolved, and `caches` only when a cache path is resolved, so `--no-cache` runs
 * never copy cache files. Importing this module has no side effects.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	type DataDirGroup,
	dataDirEntryGroup,
	dataDirMigrationMarker,
	getDataDirPath,
	getLegacyDataDir,
} from '../../src/dataDir';

export type DataDirMigrationResult =
	| 'no-legacy'      // no legacy folder: nothing to do
	| 'already-done'   // this group's marker is present
	| 'incomplete'     // a file could not be copied; the next run tries again
	| 'migrated';      // every file of the group is now in the new folder

const migrated = new Set<string>();

function getMigratedDir(group: DataDirGroup, homeDir: string): string {
	const key = `${group}\0${homeDir}`;
	if (!migrated.has(key)) {
		migrated.add(key);
		try { migrateLegacyDataDir(homeDir, group); } catch { /* best effort: retried by the next run */ }
	}
	return getDataDirPath(homeDir);
}

/** The data folder, for the user's settings (`cli-config.json`). Migrates settings first. */
export function getSettingsDir(homeDir: string = os.homedir()): string {
	return getMigratedDir('settings', homeDir);
}

/** The data folder, for caches and the search index. Migrates caches first. */
export function getCacheDir(homeDir: string = os.homedir()): string {
	return getMigratedDir('caches', homeDir);
}

function isAlreadyExists(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

/**
 * Publish a fully written temp file at `target`, without overwriting an existing file: a hard
 * link is atomic and fails with EEXIST when `target` exists, so no reader (another process
 * included) ever sees a partly copied file. Filesystems without hard links fall back to an
 * exclusive-create copy (`COPYFILE_EXCL`): it still never replaces a file another process wrote,
 * at the cost of a short window in which a reader could see the copy unfinished (config and cache
 * readers treat an unparsable file as empty). Returns false when `target` already existed.
 */
function publishWithoutOverwrite(tempPath: string, target: string): boolean {
	try {
		fs.linkSync(tempPath, target);
		return true;
	} catch (error) {
		if (isAlreadyExists(error)) { return false; }
		try {
			fs.copyFileSync(tempPath, target, fs.constants.COPYFILE_EXCL);
			return true;
		} catch (copyError) {
			if (isAlreadyExists(copyError)) { return false; }
			throw copyError;
		}
	} finally {
		try { fs.unlinkSync(tempPath); } catch { /* already gone */ }
	}
}

function tempPathFor(target: string): string {
	return `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
}

/** Attempts to copy a legacy file that keeps changing under us before giving up for this run. */
const MAX_COPY_ATTEMPTS = 3;

function sameVersion(a: fs.Stats, b: fs.Stats): boolean {
	return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/**
 * Copy one legacy file into the new folder. Throws on anything but "already there".
 *
 * An older host may still be writing the legacy folder while this runs. Its writes are atomic
 * (temp file + rename), so a copy is always some complete version; the source is re-checked
 * after copying and before publishing, and copied again if it changed meanwhile, so the version
 * published is the latest one at cutover. If it keeps changing, this throws and the group stays
 * incomplete for the next run. Writes an older host makes after the cutover stay in the legacy
 * folder by design (see docs/cli/README.md).
 */
function copyWithoutOverwrite(source: string, target: string): void {
	for (let attempt = 1; attempt <= MAX_COPY_ATTEMPTS; attempt++) {
		const tempPath = tempPathFor(target);
		try {
			const before = fs.statSync(source);
			fs.copyFileSync(source, tempPath);
			try { fs.chmodSync(tempPath, 0o600); } catch { /* not supported on every filesystem */ }
			if (!sameVersion(before, fs.statSync(source))) {
				fs.unlinkSync(tempPath);
				continue; // an older host wrote it while we copied: copy the newer version
			}
		} catch (error) {
			try { fs.unlinkSync(tempPath); } catch { /* never created */ }
			throw error;
		}
		publishWithoutOverwrite(tempPath, target);
		return;
	}
	throw new Error(`${source} kept changing while it was copied; retried on the next run`);
}

/**
 * Whether a legacy entry is a file to copy, following symlinks as config reads do. Throws when it
 * is a symlink whose target cannot be read right now (an unmounted dotfiles drive, say), so the
 * group stays incomplete and the next run retries instead of skipping it for good.
 */
function isRegularFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch (error) {
		if (fs.lstatSync(filePath).isSymbolicLink()) { throw error; }
		return false;
	}
}

/**
 * Copy one group of the legacy data folder's top-level files into the new one.
 *
 * - Neither folder: nothing happens (`no-legacy`), and nothing is created.
 * - Legacy only: the new folder is created (owner-only) and the group's files are copied.
 * - Both: only files missing from the new folder are copied; a file already there wins, because
 *   a host on the new version wrote it more recently than the legacy copy.
 *
 * Files are copied, not moved: a host on an older version keeps reading and writing the legacy
 * folder and must not find its data gone. Each file is written to a private temp file and then
 * published atomically without overwriting, so concurrent runs (two terminals starting the CLI)
 * are safe: the loser of a race simply keeps the winner's copy. Only when every file of the group
 * is in place is the group's marker written; a failed copy (an unreadable `cli-config.json`, say)
 * leaves the group incomplete so the next run retries. `locks/`, lock and temp files are never
 * copied. Symlinked files are followed and their contents copied.
 */
export function migrateLegacyDataDir(homeDir: string, group: DataDirGroup): DataDirMigrationResult {
	const legacyDir = getLegacyDataDir(homeDir);
	const newDir = getDataDirPath(homeDir);
	const marker = path.join(newDir, dataDirMigrationMarker(group));

	let names: string[];
	try {
		names = fs.readdirSync(legacyDir);
	} catch {
		return 'no-legacy';
	}
	try {
		fs.statSync(marker);
		return 'already-done';
	} catch { /* not migrated yet */ }

	fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
	let complete = true;
	for (const name of names) {
		if (dataDirEntryGroup(name) !== group) { continue; }
		const source = path.join(legacyDir, name);
		try {
			if (!isRegularFile(source)) { continue; }
			copyWithoutOverwrite(source, path.join(newDir, name));
		} catch {
			complete = false; // retried by the next run; the marker is not written
		}
	}
	if (!complete) { return 'incomplete'; }

	const markerTemp = tempPathFor(marker);
	fs.writeFileSync(markerTemp, `Copied ${group} from ${legacyDir} on ${new Date().toISOString()}\n`, { mode: 0o600 });
	publishWithoutOverwrite(markerTemp, marker);
	return 'migrated';
}

/** Test hook: forget which home directories were migrated in this process. */
export function resetDataDirMigrationForTests(): void {
	migrated.clear();
}
