/**
 * Find installed tools (`gh`, `npx`) without ever looking in the checkout (CWE-426, CWE-829).
 *
 * The action's working directory is the pull request checkout, so its content is untrusted.
 * On Windows a bare name such as `gh` is looked up in the working directory before PATH, and
 * on any OS a relative PATH entry, or one that points into the checkout, has the same effect.
 * Every spawn therefore uses an absolute path from here, and hands the child the same filtered
 * PATH: `npx` itself starts `node` and `sh` through it, and the CLI may start other tools. The
 * child looks those up by name, so a folder that holds any link into the checkout is left out.
 *
 * Same rules as src/utils/trustedExecutable.ts at the repo root, plus the checkout exclusion.
 * It is a separate copy because the action's tests run these files directly on plain Node.
 */
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

import { toLogLine } from './sanitize.js';

function isExecutableFile(candidate) {
	try {
		if (!statSync(candidate).isFile()) { return false; }
		if (process.platform !== 'win32') { accessSync(candidate, constants.X_OK); }
		return true;
	} catch {
		return false;
	}
}

/** The real location of a path (symlinks and Windows short names resolved), or the path itself. */
function realPath(path) {
	try {
		return realpathSync.native(path);
	} catch {
		return path;
	}
}

/** The links in a folder (Windows junctions included), or null when it cannot be listed. */
function linksIn(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => join(dir, entry.name));
	} catch {
		return null;
	}
}

/** The runner's checkout folder: everything below it can come from the pull request. */
export function checkoutDir(env = process.env) {
	return env.GITHUB_WORKSPACE || process.cwd();
}

/**
 * Lookup bound to one environment. The file system functions and `platform` are injectable so
 * tests can simulate a Windows runner on any OS.
 */
export function createLookup({ env = process.env, checkout = checkoutDir(env), platform = process.platform, isExecutable = isExecutableFile, realpath = realPath, listLinks = linksIn } = {}) {
	const windows = platform === 'win32';
	const path = windows ? win32 : posix;
	const roots = [checkout, realpath(checkout)];

	/** Whether the path, as written or after resolving links, is the checkout or below it. */
	const inCheckout = (candidate) => [candidate, realpath(candidate)].some((p) => roots.some((root) => {
		const relative = path.relative(root, p);
		return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	}));

	/**
	 * Whether no name in the folder leads into the checkout. A folder that cannot be listed
	 * cannot be checked, so it does not pass (nor does one that does not exist).
	 */
	const isTrustedDir = (dir) => {
		if (inCheckout(dir)) { return false; }
		const links = listLinks(dir);
		const planted = links?.find(inCheckout);
		if (planted) { console.warn(`[pr-ai-cost] ignoring a PATH folder with a link into the checkout: ${toLogLine(planted)}`); }
		return links !== null && !planted;
	};

	// Windows names it `Path`, and a copied environment object is not case-insensitive.
	const isPathKey = (key) => (windows ? key.toUpperCase() === 'PATH' : key === 'PATH');
	const pathKey = Object.keys(env).find(isPathKey);
	const pathDirs = (env[pathKey] ?? (windows ? '' : '/usr/bin:/bin'))
		.split(path.delimiter)
		.map((entry) => (windows ? entry.replace(/"/g, '') : entry))
		// Drops empty, `.` and other relative entries, and on Windows drive-less `\dir` ones.
		.filter((entry) => (windows ? /^(?:[a-z]:[\\/]|\\\\)/i.test(entry) : entry.startsWith('/')))
		.filter(isTrustedDir);

	return {
		inCheckout,

		/** The absolute path of an installed tool; throws when it is not on the trusted PATH. */
		find(name) {
			// Without a shell Windows can only start `.com` and `.exe` files.
			const names = windows && !path.extname(name) ? [`${name}.com`, `${name}.exe`] : [name];
			for (const dir of pathDirs) {
				for (const candidate of names.map((n) => path.join(dir, n))) {
					if (isExecutable(candidate)) { return candidate; }
				}
			}
			throw new Error(`${name} was not found on PATH (the checkout and folders that link into it are not searched)`);
		},

		/** A copy of `source` whose PATH holds only the trusted folders. */
		childEnv(source) {
			const child = Object.fromEntries(Object.entries(source).filter(([key]) => !isPathKey(key)));
			child[pathKey ?? 'PATH'] = pathDirs.join(path.delimiter);
			return child;
		},
	};
}
