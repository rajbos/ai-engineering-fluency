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
 * Each folder is resolved to its real location once. Only that resolved path is checked, searched
 * and passed on, so the folder that was checked is always the folder that is used.
 *
 * Same purpose as src/utils/trustedExecutable.ts at the repo root, plus the checkout exclusion.
 * It is a separate copy because the action's tests run these files directly on plain Node.
 */
import { accessSync, constants, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

import { toLogLine } from './sanitize.js';

/** Like the kernel: more links than this in one path is a loop. */
const MAX_LINK_DEPTH = 40;

function isExecutableFile(candidate) {
	try {
		if (!statSync(candidate).isFile()) { return false; }
		if (process.platform !== 'win32') { accessSync(candidate, constants.X_OK); }
		return true;
	} catch {
		return false;
	}
}

/** The path with the spelling the file system uses (letter case, Windows long names), or null when it does not exist. */
function realPath(path) {
	try {
		return realpathSync.native(path);
	} catch {
		return null;
	}
}

/** The target of a link (Windows junctions included), or null when the path is not a link. */
function linkTarget(path) {
	try {
		return readlinkSync(path);
	} catch {
		return null;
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
 * Follow a path one name at a time, the way the OS does. Returns `real`, its final location (null
 * when it does not exist), and `viaCheckout`, whether any step was a file, folder or link inside
 * the checkout. A plain realpath hides such a step when a link in the checkout points out again.
 */
function createTracer({ windows, path, isInside, realpath, readLink }) {
	const cache = new Map();

	function trace(raw, depth = 0) {
		// Windows applies `..` to the text before it follows links; POSIX applies it after.
		const location = windows ? path.normalize(raw) : raw;
		let result = cache.get(location);
		if (!result) {
			result = follow(location, depth);
			cache.set(location, result);
		}
		return result;
	}

	function follow(location, depth) {
		if (location === path.parse(location).root) { return { real: location, viaCheckout: false }; }
		const parent = trace(path.dirname(location), depth);
		const name = path.basename(location);
		if (parent.real === null || name === '' || name === '.') { return parent; }
		if (name === '..') { return { ...parent, real: path.dirname(parent.real) }; }

		const here = path.join(parent.real, name);
		const viaCheckout = parent.viaCheckout || isInside(here);
		const target = readLink(here);
		if (target === null) {
			const real = realpath(here);
			return { real, viaCheckout: viaCheckout || (real !== null && isInside(real)) };
		}
		if (depth >= MAX_LINK_DEPTH) { return { real: null, viaCheckout }; }
		// Not path.join on POSIX: it would drop `name/..` before `name` is followed.
		const next = windows ? path.resolve(parent.real, target) : path.isAbsolute(target) ? target : `${parent.real}/${target}`;
		const end = trace(next, depth + 1);
		return { real: end.real, viaCheckout: viaCheckout || end.viaCheckout };
	}

	return trace;
}

/**
 * Lookup bound to one environment. The file system functions and `platform` are injectable so
 * tests can simulate a Windows runner on any OS.
 */
export function createLookup({
	env = process.env, checkout = checkoutDir(env), platform = process.platform,
	isExecutable = isExecutableFile, realpath = realPath, readLink = linkTarget, listLinks = linksIn,
} = {}) {
	const windows = platform === 'win32';
	const path = windows ? win32 : posix;
	const checkoutRoot = createTracer({ windows, path, isInside: () => false, realpath, readLink })(checkout).real ?? checkout;

	/** Whether a resolved path is below the checkout folder. The folder itself is the runner's, not the pull request's. */
	const isInside = (location) => {
		const relative = path.relative(checkoutRoot, location);
		return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	const trace = createTracer({ windows, path, isInside, realpath, readLink });
	const leadsIntoCheckout = ({ real, viaCheckout }) => viaCheckout || (real !== null && path.relative(checkoutRoot, real) === '');

	/** Whether the path is absolute, on a drive on Windows: `\dir` depends on the current drive, and a `\\` path can name a local folder in a form that cannot be compared. */
	const isPlainAbsolute = (location) => (windows ? /^[a-z]:[\\/]/i.test(location) : location.startsWith('/'));

	/**
	 * The real location of a folder, or null when it does not exist, is not absolute, or is
	 * reached through the checkout. Use only the returned path, never the one passed in.
	 */
	const resolveOutside = (dir) => {
		if (!dir || !isPlainAbsolute(dir)) { return null; }
		const traced = trace(dir);
		if (traced.real === null || leadsIntoCheckout(traced) || !isPlainAbsolute(traced.real)) { return null; }
		// Windows programs drop dots and spaces at the end of a name, and so open another folder.
		return windows && /[. ](?:\\|$)/.test(traced.real) ? null : traced.real;
	};

	/** Whether the names in a resolved folder can be used. One that cannot be listed cannot be checked. */
	const isTrustedDir = (dir) => {
		// The child would split such a path into other folders.
		if (dir === null || dir.includes(path.delimiter)) { return false; }
		const links = listLinks(dir);
		const planted = links?.find((link) => leadsIntoCheckout(trace(link)));
		if (planted) { console.warn(`[pr-ai-cost] ignoring a PATH folder with a link into the checkout: ${toLogLine(planted)}`); }
		return links !== null && !planted;
	};

	// Windows names it `Path`, and a copied environment object is not case-insensitive.
	const isPathKey = (key) => (windows ? key.toUpperCase() === 'PATH' : key === 'PATH');
	const pathKey = Object.keys(env).find(isPathKey);
	const entries = (env[pathKey] ?? (windows ? '' : '/usr/bin:/bin'))
		.split(path.delimiter)
		.map((entry) => resolveOutside(windows ? entry.replace(/"/g, '') : entry));
	const pathDirs = [...new Set(entries)].filter(isTrustedDir);

	return {
		resolveOutside,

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
