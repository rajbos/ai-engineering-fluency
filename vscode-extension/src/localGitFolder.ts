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
import { isLocalProbePath, isLocalProbeTarget, resolveLocalGitdirPointer } from '../../src/localProbePath';

/** Enough for `gitdir: ` plus the longest path the local-path check accepts. */
const MAX_READ_BYTES = 8192;

/** Opening a FIFO without this waits for a writer. Windows has no such flag. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

/**
 * The start of a local file, or undefined when `file` is not a readable file or links off this
 * machine. It is opened first and judged through the handle, so what is read is what was judged.
 */
async function readLocalFile(file: string): Promise<string | undefined> {
	if (!(await isLocalProbeTarget(file))) { return undefined; }
	try {
		const handle = await fs.promises.open(file, OPEN_FLAGS);
		try {
			if (!(await handle.stat()).isFile()) { return undefined; }
			const { buffer, bytesRead } = await handle.read(Buffer.alloc(MAX_READ_BYTES), 0, MAX_READ_BYTES, 0);
			return buffer.toString('utf8', 0, bytesRead);
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

/**
 * Whether git's search is certain to end at the directory `gitDir`: the test git itself applies (a
 * valid `HEAD`, plus `objects` and `refs`), only stricter. When unsure this says no, because then the
 * parents are checked too, while a wrong yes would let git go on to a parent nobody looked at.
 */
async function isUsableGitDir(gitDir: string): Promise<boolean> {
	const head = await readLocalFile(path.join(gitDir, 'HEAD'));
	if (head === undefined || !/^(?:ref:[ \t\r\n\v\f]*refs\/|[0-9a-fA-F]{40})/.test(head)) { return false; }
	const isRealDirectory = (name: string) => fs.promises.lstat(path.join(gitDir, name)).then(s => s.isDirectory(), () => false);
	if (!(await isRealDirectory('objects')) || !(await isRealDirectory('refs'))) { return false; }
	// With a `commondir` file git looks for both directories somewhere else.
	return fs.promises.lstat(path.join(gitDir, 'commondir')).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
}

/**
 * What git's search finds in `folder`: `refused` for a `.git` that leads off this machine, `found`
 * when git stops here, `continue` when it goes on to the parent. Git skips a `.git` directory it
 * cannot use, but never searches past a `.git` file: it follows the pointer or fails.
 */
async function lookForGit(folder: string): Promise<'refused' | 'found' | 'continue'> {
	const dotGit = path.join(folder, '.git');
	if (!(await isLocalProbeTarget(dotGit))) { return 'refused'; }
	const pointer = await readLocalFile(dotGit);
	if (pointer !== undefined) {
		return (await isLocalProbeTarget(resolveLocalGitdirPointer(folder, pointer))) ? 'found' : 'refused';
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
