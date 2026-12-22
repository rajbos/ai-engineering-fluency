/**
 * Resolve an executable name to an absolute path before spawning it (CWE-426).
 *
 * On Windows, `child_process` looks for a bare name such as `git` in the child's
 * working directory before `PATH`, so a `git.exe` committed to a repository would
 * run instead of the installed one. Every spawn of an installed tool goes through
 * {@link trustedExecutable}, which only searches the absolute entries of `PATH`.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface ExecutableLookupDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	/** Whether this path is a file that can be executed. Injectable for tests. */
	isExecutable?: (candidate: string) => boolean;
}

// Synchronous on purpose: most callers spawn synchronously, and the spawn itself searched
// these directories on the calling thread before the lookup moved here.
/* eslint-disable no-restricted-properties */
function isExecutableFile(candidate: string): boolean {
	try {
		if (!fs.statSync(candidate).isFile()) { return false; }
		if (process.platform !== 'win32') { fs.accessSync(candidate, fs.constants.X_OK); }
		return true;
	} catch {
		return false;
	}
}
/* eslint-enable no-restricted-properties */

/** The `PATH` directories that cannot depend on the working directory. */
function trustedPathEntries(env: NodeJS.ProcessEnv, windows: boolean): string[] {
	// Windows names it `Path`, and a copied environment object is no longer case-insensitive.
	const key = windows ? Object.keys(env).find(k => k.toUpperCase() === 'PATH') : 'PATH';
	const value = (key === undefined ? undefined : env[key]) ?? (windows ? '' : '/usr/bin:/bin');
	return value
		.split(windows ? ';' : ':')
		.map(entry => windows ? entry.replace(/"/g, '') : entry)
		// Drops empty, `.` and other relative entries, and on Windows drive-less `\dir` ones.
		.filter(entry => windows ? /^(?:[a-z]:[\\/]|\\\\)/i.test(entry) : entry.startsWith('/'));
}

/** The absolute path of `name` on `PATH`, or undefined when it is not installed. */
export function findExecutable(name: string, deps: ExecutableLookupDeps = {}): string | undefined {
	const windows = (deps.platform ?? process.platform) === 'win32';
	const join = windows ? path.win32.join : path.posix.join;
	const isExecutable = deps.isExecutable ?? isExecutableFile;
	// Only `.com` and `.exe` can be started without a shell, so `.cmd` shims are not candidates.
	const names = !windows ? [name] : path.win32.extname(name) ? [name] : [`${name}.com`, `${name}.exe`];
	for (const dir of trustedPathEntries(deps.env ?? process.env, windows)) {
		for (const candidate of names) {
			const full = join(dir, candidate);
			if (isExecutable(full)) { return full; }
		}
	}
	return undefined;
}

/**
 * The path to pass to `execFile`/`spawn` for an installed tool. When the tool is not on
 * `PATH`, this is an absolute path that does not exist, so the call fails with the usual
 * `ENOENT` instead of falling back to a search of the working directory.
 */
export function trustedExecutable(name: string, deps: ExecutableLookupDeps = {}): string {
	return findExecutable(name, deps)
		?? path.join(path.dirname(process.execPath), 'not-found-on-path', name);
}
