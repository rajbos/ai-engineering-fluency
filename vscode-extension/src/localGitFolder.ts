/**
 * Gate for running `git` in a folder that came from a session log or a disk scan (PA-02).
 *
 * `git` follows a `.git` file's `gitdir:` pointer by itself, so a local folder is not enough: a
 * pointer (or a linked `.git`) into a network share would make Windows connect to that host and
 * offer the user's NTLM credentials. Paths *inside* a git directory (`commondir`, alternates,
 * config includes) are not inspected.
 *
 * Known limit: each path is checked just before it is used, but whoever can write to the folder can
 * still swap in a link between the two. That window cannot be closed here. Windows gives Node no
 * no-follow open (`O_NOFOLLOW` is undefined there), a check after opening comes too late because the
 * open is what contacts the share, and `git` opens the same paths again by name afterwards. It needs
 * a program already running on this machine, not just a crafted log or repository.
 */
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { isLocalProbePath, isLocalProbeTarget } from '../../src/localProbePath';

/**
 * More than any pointer the local-path check accepts: 4096 characters of at most 3 UTF-8 bytes each,
 * plus `gitdir: ` and a line break. A longer file is not judged by its first part.
 */
const MAX_READ_BYTES = 16 * 1024;

/** Opening a FIFO without this waits for a writer. Windows has no such flag. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/** The whole text of a small file; `absent` when there is no such file; `unusable` when it cannot be judged. */
type LocalFile = { text: string } | 'absent' | 'unusable';

/** The file's bytes up to one past the limit, so that a longer file shows. */
async function readBounded(handle: fs.promises.FileHandle): Promise<Buffer> {
	const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
	let length = 0;
	while (length < buffer.length) {
		const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
		if (bytesRead === 0) { break; }
		length += bytesRead;
	}
	return buffer.subarray(0, length);
}

/**
 * Reads a small file, which the caller has checked to be local. It is opened first and judged through
 * the handle, so what is read is what was judged. A file that is too long, not valid UTF-8 or not
 * readable is `unusable`: git might read a path from it that was never checked.
 */
async function readSmallFile(file: string): Promise<LocalFile> {
	try {
		const handle = await fs.promises.open(file, OPEN_FLAGS);
		try {
			if (!(await handle.stat()).isFile()) { return 'absent'; }
			const bytes = await readBounded(handle);
			if (bytes.length > MAX_READ_BYTES) { return 'unusable'; }
			return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
		} finally {
			await handle.close();
		}
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unusable';
	}
}

/**
 * The path a `.git` file sends git to, or undefined when git would reject the file. Reads it exactly
 * as git does: `gitdir: ` opens the file, and everything after it but the closing line breaks is the
 * path. The shared `resolveLocalGitdirPointer` also trims spaces and stops at an inner line break.
 * That is fine for callers that open its result themselves, but here git would open another path.
 */
function gitdirPointerTarget(folder: string, text: string): string | undefined {
	const prefix = 'gitdir: ';
	if (!text.startsWith(prefix)) { return undefined; }
	let end = text.length;
	while (end > prefix.length && (text[end - 1] === '\n' || text[end - 1] === '\r')) { end--; }
	if (end === prefix.length) { return undefined; }
	return (process.platform === 'win32' ? path.win32 : path.posix).resolve(folder, text.slice(prefix.length, end));
}

/**
 * Whether git accepts this `HEAD`. It reads the first 255 bytes only. A linked `HEAD` never counts:
 * git judges it by the text of the link, not by the file it leads to, so the contents say nothing.
 */
async function isValidHead(file: string): Promise<boolean> {
	if (await fs.promises.readlink(file).then(() => true, () => false)) { return false; }
	const head = await readSmallFile(file);
	return typeof head === 'object' && /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/.test(head.text.slice(0, 255));
}

/**
 * Whether git's search is certain to end at the directory `gitDir`: the test git itself applies (a
 * valid `HEAD`, plus `objects` and `refs`), only stricter. When unsure this says no, because then the
 * parents are checked too, while a wrong yes would let git go on to a parent nobody looked at.
 */
async function isUsableGitDir(gitDir: string): Promise<boolean> {
	if (!(await isValidHead(path.join(gitDir, 'HEAD')))) { return false; }
	const isRealDirectory = (name: string) => fs.promises.lstat(path.join(gitDir, name)).then(s => s.isDirectory(), () => false);
	if (!(await isRealDirectory('objects')) || !(await isRealDirectory('refs'))) { return false; }
	// With a `commondir` file git looks for both directories somewhere else.
	return fs.promises.lstat(path.join(gitDir, 'commondir')).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
}

/**
 * What git's search finds in `folder`: `refused` for a `.git` that leads off this machine or cannot
 * be judged, `found` when git stops here, `continue` when it goes on to the parent. Git skips a `.git`
 * directory it cannot use, but never searches past a `.git` file: it follows the pointer or fails.
 */
async function lookForGit(folder: string): Promise<'refused' | 'found' | 'continue'> {
	const dotGit = path.join(folder, '.git');
	if (!(await isLocalProbeTarget(dotGit))) { return 'refused'; }
	const pointer = await readSmallFile(dotGit);
	if (pointer === 'unusable') { return 'refused'; }
	if (pointer !== 'absent') {
		return (await isLocalProbeTarget(gitdirPointerTarget(folder, pointer.text))) ? 'found' : 'refused';
	}
	// The folder itself can be a bare repository, or the inside of a `.git` directory.
	return (await isUsableGitDir(dotGit)) || (await isUsableGitDir(folder)) ? 'found' : 'continue';
}

/**
 * `folder` with its links resolved, or `folder` itself when it is missing. Not `realpath.native`,
 * which turns a mapped network drive the user set up (`Z:\repo`) into its share path.
 */
async function physicalFolder(folder: string): Promise<string> {
	try { return await promisify(fs.realpath)(folder); } catch { return folder; }
}

/**
 * True when `git` may run in `folder`: the folder is local, and so is every `.git` that git looks at
 * while searching from it towards the root, up to the repository it settles on. Git searches the
 * parents of the folder a link leads to, not those of the link. A missing folder passes; git then
 * just fails.
 */
export async function isLocalGitFolder(folder: string): Promise<boolean> {
	if (!(await isLocalProbeTarget(folder))) { return false; }
	const start = await physicalFolder(folder);
	if (!isLocalProbePath(start)) { return false; }
	for (let dir = start; ; dir = path.dirname(dir)) {
		const result = await lookForGit(dir);
		if (result !== 'continue') { return result === 'found'; }
		if (path.dirname(dir) === dir) { return true; }
	}
}
