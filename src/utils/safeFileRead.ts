/**
 * Bounded reads for untrusted, on-disk session-log files written by other tools
 * (Copilot Chat, Copilot CLI, Claude Code, JetBrains, Gemini CLI, Antigravity,
 * OpenCode, ...). These files are attacker-influenceable — a corrupted, crafted,
 * or runaway log file should never be able to force the extension to load an
 * unbounded amount of data into memory.
 *
 * Real-world JSONL/JSON session files are KBs to tens of MBs. 100 MB is a
 * generous cap that comfortably covers legitimate long-running sessions while
 * still bounding worst-case memory use for a single file.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Bounded companion metadata for synchronous editor-label lookups; missing files are normal. */
export function readSmallMetadataFileSync(filePath: string, context: string, warn: (message: string) => void = console.warn): string | undefined {
	return readTextFileWithSizeGuardSync(filePath, context, 64 * 1024, warn);
}

/** Maximum number of bytes read from a single untrusted session-log file. */
export const MAX_SESSION_FILE_BYTES = 100 * 1024 * 1024; // 100 MB

/** A session file that was not read because it is larger than the size cap. */
export interface SkippedSessionFile {
	/** Local path; private, only for the local Diagnostics view, never uploaded or shared. */
	file: string;
	size: number;
	/** The cap in force when the file was skipped. */
	limit: number;
	reason: 'oversized';
}

const skippedSessionFiles = new Map<string, SkippedSessionFile>();

/** Records a file skipped for being over the cap (deduped by path; the latest size wins). */
export function recordSkippedSessionFile(file: string, size: number, limit: number = MAX_SESSION_FILE_BYTES): void {
	skippedSessionFiles.set(file, { file, size, limit, reason: 'oversized' });
}

/** Files skipped so far in this process, largest first. */
export function getSkippedSessionFiles(): SkippedSessionFile[] {
	return [...skippedSessionFiles.values()].sort((a, b) => b.size - a.size);
}

/** Forgets one path (it was read fine on a later attempt) or, without an argument, every record. */
export function clearSkippedSessionFiles(file?: string): void {
	if (file === undefined) { skippedSessionFiles.clear(); } else { skippedSessionFiles.delete(file); }
}

/** Memoized result of {@link getSystemTempRoots}; computed lazily on first use. */
let cachedSystemTempRoots: string[] | undefined;

function systemTempRootPaths(): string[] {
	const envRoots = [
		process.env.TMPDIR,
		process.env.TMP,
		process.env.TEMP,
		process.env.WINDIR ? path.join(process.env.WINDIR, 'Temp') : undefined,
	].filter((value): value is string => Boolean(value && value.trim().length > 0));

	// Only add platform-appropriate fallback roots: POSIX-style paths are
	// meaningless on win32 (and vice versa) and, worse, path.resolve() would
	// silently reinterpret them as CWD-relative paths on the "wrong" platform.
	const fallbackRoots = process.platform === 'win32'
		? ['C:\\Windows\\Temp', 'C:\\Temp']
		: ['/tmp', '/var/tmp'];
	return [...envRoots, ...fallbackRoots];
}

function getSystemTempRoots(): string[] {
	if (cachedSystemTempRoots) { return cachedSystemTempRoots; }
	const roots = new Set<string>();
	for (const root of systemTempRootPaths()) {
		try {
			roots.add(fs.realpathSync.native(root));
		} catch {
			roots.add(path.resolve(root));
		}
	}
	cachedSystemTempRoots = [...roots];
	return cachedSystemTempRoots;
}

let asyncSystemTempRoots: Promise<string[]> | undefined;

async function realpathOrResolve(filePath: string): Promise<string> {
	try { return await fs.promises.realpath(filePath); } catch { return path.resolve(filePath); }
}

/** Asynchronous {@link isPathInsideSystemTempDir}, for async code: resolving a path can block on a slow or network drive. */
export async function isPathInsideSystemTempDirAsync(filePath: string): Promise<boolean> {
	asyncSystemTempRoots ??= Promise.all(systemTempRootPaths().map(realpathOrResolve));
	const [resolvedPath, roots] = await Promise.all([realpathOrResolve(filePath), asyncSystemTempRoots]);
	return roots.some(root => {
		const relative = path.relative(root, resolvedPath);
		return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
	});
}

/** Asynchronous bounded metadata read with the same temp and symlink protection as the sync reader. */
export async function readSmallMetadataFile(filePath: string, context: string, warn: (message: string) => void = console.warn): Promise<string | undefined> {
	if (await isPathInsideSystemTempDirAsync(filePath)) {
		warn(`[${context}] Refusing to read metadata from OS temp directory.`);
		return undefined;
	}
	let handle: fs.promises.FileHandle | undefined;
	try {
		handle = await fs.promises.open(filePath, 'r', 0o600);
		const stat = await handle.stat();
		if (stat.size > 64 * 1024) {
			warn(`[${context}] Skipped oversized Copilot client metadata.`);
			return undefined;
		}
		const buffer = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) { break; }
			offset += bytesRead;
		}
		const after = await handle.stat();
		if (metadataChanged(stat, after, offset)) {
			warn(`[${context}] Copilot client metadata changed during reading.`);
			return undefined;
		}
		return buffer.toString('utf8', 0, offset);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') { warn(`[${context}] Unable to read Copilot client metadata (${code ?? 'unknown'}).`); }
		return undefined;
	} finally {
		if (handle) { await handle.close(); }
	}
}

function metadataChanged(before: fs.Stats, after: fs.Stats, bytesRead: number): boolean {
	return bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs;
}

function syncMetadataChanged(fd: number, before: fs.Stats, bytesRead: number): boolean {
	// This is only used by the synchronous reader; extension-host metadata reads are asynchronous.
	// eslint-disable-next-line no-restricted-properties
	return metadataChanged(before, fs.fstatSync(fd), bytesRead);
}

/** Whether a path resolves inside an OS temp directory (session data is never read from there). */
function isPathInsideSystemTempDir(filePath: string): boolean {
	const resolvedPath = (() => {
		try {
			return fs.realpathSync.native(filePath);
		} catch {
			return path.resolve(filePath);
		}
	})();

	for (const tempRoot of getSystemTempRoots()) {
		const relative = path.relative(tempRoot, resolvedPath);
		if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
			return true;
		}
	}
	return false;
}

/** Opens the file, checks its size and hands the open handle to `read`; see the exported readers. */
async function readWithSizeGuard<T>(
	filePath: string,
	context: string,
	maxBytes: number,
	read: (handle: fs.promises.FileHandle, size: number) => Promise<T>
): Promise<T | undefined> {
	if (await isPathInsideSystemTempDirAsync(filePath)) {
		console.error(`[${context}] Refusing to read file from OS temp directory: ${filePath}`);
		return undefined;
	}
	// Open once and stat/read the same file handle (not the path) so the file
	// can't be swapped out for something larger between the size check and the
	// read (TOCTOU race).
	let handle: fs.promises.FileHandle;
	try {
		handle = await fs.promises.open(filePath, 'r', 0o600);
	} catch (err) {
		console.error(`[${context}] Failed to open ${filePath}:`, err);
		return undefined;
	}
	try {
		const stat = await handle.stat();
		if (stat.size > maxBytes) {
			console.debug(`[${context}] Skipping oversized file (${stat.size} bytes > ${maxBytes} byte cap): ${filePath}`);
			recordSkippedSessionFile(filePath, stat.size, maxBytes);
			return undefined;
		}
		return await read(handle, stat.size);
	} catch (err) {
		console.error(`[${context}] Failed to read ${filePath}:`, err);
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * Reads a UTF-8 text file, refusing to load files larger than `maxBytes`.
 * Returns `undefined` (after a debug-level log) when the file is over the cap
 * or can't be read/stat'd — callers should treat this the same as "file missing
 * or unparsable" and fall back to their existing empty/default result.
 */
export async function readTextFileWithSizeGuard(
	filePath: string,
	context: string,
	maxBytes: number = MAX_SESSION_FILE_BYTES
): Promise<string | undefined> {
	return readWithSizeGuard(filePath, context, maxBytes, handle => handle.readFile({ encoding: 'utf8' }));
}

/** Binary counterpart of {@link readTextFileWithSizeGuard}. */
export async function readBinaryFileWithSizeGuard(
	filePath: string,
	context: string,
	maxBytes: number = MAX_SESSION_FILE_BYTES
): Promise<Buffer | undefined> {
	return readWithSizeGuard(filePath, context, maxBytes, async (handle, size) => {
		// Bound the read even if the writer appends after the stat.
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
			if (bytesRead === 0) { break; }
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	});
}

/** Synchronous counterpart of {@link readTextFileWithSizeGuard}, for call sites that can't go async. */
export function readTextFileWithSizeGuardSync(
	filePath: string,
	context: string,
	maxBytes: number = MAX_SESSION_FILE_BYTES,
	metadataWarning?: (message: string) => void
): string | undefined {
	return readBinaryFileWithSizeGuardSync(filePath, context, maxBytes, metadataWarning)?.toString('utf8');
}

/** Synchronous counterpart of {@link readBinaryFileWithSizeGuard}. */
export function readBinaryFileWithSizeGuardSync(
	filePath: string,
	context: string,
	maxBytes: number = MAX_SESSION_FILE_BYTES,
	metadataWarning?: (message: string) => void
): Buffer | undefined {
	if (isPathInsideSystemTempDir(filePath)) {
		if (metadataWarning) { metadataWarning(`[${context}] Refusing to read metadata from OS temp directory.`); }
		else { console.error(`[${context}] Refusing to read file from OS temp directory: ${filePath}`); }
		return undefined;
	}
	const reportError = (err: unknown, phase: string) => {
		if (!metadataWarning) { console.error(`[${context}] Failed to ${phase} ${filePath}:`, err); return; }
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'ENOTDIR') { metadataWarning(`[${context}] Unable to read Copilot client metadata (${code ?? 'unknown'}).`); }
	};
	// Open once and fstat/read the same file descriptor (not the path) so the
	// file can't be swapped out for something larger between the size check
	// and the read (TOCTOU race).
	let fd: number;
	try {
		// The mode is ignored for a read-only open (nothing is created); it tells
		// static analysis (js/insecure-temporary-file) that this is not a temp-file write.
		fd = fs.openSync(filePath, 'r', 0o600);
	} catch (err) {
		reportError(err, 'open');
		return undefined;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (stat.size > maxBytes) {
			if (metadataWarning) { metadataWarning(`[${context}] Skipped oversized Copilot client metadata.`); }
			else {
				console.debug(`[${context}] Skipping oversized file (${stat.size} bytes > ${maxBytes} byte cap): ${filePath}`);
				recordSkippedSessionFile(filePath, stat.size, maxBytes);
			}
			return undefined;
		}
		// Bound the read even if the writer appends after fstat.
		const buffer = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < buffer.length) {
			const bytes = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
			if (bytes === 0) { break; }
			offset += bytes;
		}
		if (metadataWarning && syncMetadataChanged(fd, stat, offset)) {
			metadataWarning(`[${context}] Copilot client metadata changed during reading.`);
			return undefined;
		}
		return buffer.subarray(0, offset);
	} catch (err) {
		reportError(err, 'read');
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}
