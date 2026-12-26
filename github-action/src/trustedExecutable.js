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
 * The rule for every path: what cannot be fully resolved and compared with the checkout is not
 * trusted. That covers read errors, link loops, and Windows network and device paths at any step.
 *
 * Same purpose as src/utils/trustedExecutable.ts at the repo root, plus the checkout exclusion.
 * It is a separate copy because the action's tests run these files directly on plain Node.
 */
import { accessSync, constants, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

import { toLogLine } from './sanitize.js';

/** Like the kernel: a path that takes more links than this is a loop. */
const MAX_LINKS = 40;

function isExecutableFile(candidate) {
	try {
		if (!statSync(candidate).isFile()) { return false; }
		if (process.platform !== 'win32') { accessSync(candidate, constants.X_OK); }
		return true;
	} catch {
		return false;
	}
}

/** The target of a link (Windows junctions included), or null for anything else. Throws when that cannot be read. */
function linkTarget(path) {
	return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
}

/** The links in a folder (Windows junctions included). Throws when it cannot be listed. */
function linksIn(dir) {
	return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => join(dir, entry.name));
}

/** The runner's checkout folder: everything below it can come from the pull request. */
export function checkoutDir(env = process.env) {
	return env.GITHUB_WORKSPACE || process.cwd();
}

/**
 * Returns a function that follows a path one name at a time, the way the OS does, and gives its
 * real location, or null when it does not exist. It throws when any step is refused by `check`,
 * cannot be read, or on Windows cannot be compared with other paths.
 *
 * A plain realpath is not enough: it hides a step inside the checkout when a link there points
 * out again. It is used per name for the file system's own spelling (letter case, short names).
 */
function createResolver({ windows, path, realpath, readLink, check = () => {} }) {
	/** The names after the root. Windows applies `..` to the text before it follows links; POSIX applies it after. */
	const split = (location) => {
		if (windows ? !/^[a-z]:[\\/]/i.test(location) : !location.startsWith('/')) { throw new Error('not a plain absolute path'); }
		const text = windows ? path.normalize(location) : location;
		const { root } = path.parse(text);
		return { root, names: text.slice(root.length).split(path.sep) };
	};

	/** The next step from a resolved folder: a link's target, or the real spelling of the name. */
	const step = (folder, name) => {
		// Windows drops dots and spaces at the end of a name, and a colon selects a drive or stream.
		if (windows && /[. ]$|:/.test(name)) { throw new Error('ambiguous Windows name'); }
		const here = path.join(folder, name);
		check(here);
		const target = readLink(here);
		if (target === null) { return { real: realpath(here) }; }
		// Not path.join on POSIX: it would drop `name/..` before `name` is followed.
		return { target: path.isAbsolute(target) ? target : `${folder}${path.sep}${target}` };
	};

	return (location) => {
		let { root: current, names } = split(location);
		let links = 0;
		while (names.length > 0) {
			const name = names.shift();
			if (name === '' || name === '.') { continue; }
			if (name === '..') { current = path.dirname(current); continue; }
			let next;
			try {
				next = step(current, name);
			} catch (error) {
				if (error.code === 'ENOENT' || error.code === 'ENOTDIR') { return null; }
				throw error;
			}
			if (next.target === undefined) {
				split(next.real); // a mapped Windows drive can turn out to be a network path here
				check(next.real);
				current = next.real;
				continue;
			}
			links += 1;
			if (links > MAX_LINKS) { throw new Error('too many links'); }
			const followed = split(next.target);
			current = followed.root;
			names = [...followed.names, ...names];
		}
		return current;
	};
}

/**
 * Lookup bound to one environment. The file system functions and `platform` are injectable so
 * tests can simulate a Windows runner on any OS.
 */
export function createLookup({
	env = process.env, checkout = checkoutDir(env), platform = process.platform,
	isExecutable = isExecutableFile, realpath = realpathSync.native, readLink = linkTarget, listLinks = linksIn,
} = {}) {
	const windows = platform === 'win32';
	const path = windows ? win32 : posix;

	/** The result of `action`, or null, with a warning, when it throws: the path is then not trusted. */
	const orUntrusted = (what, location, action) => {
		try {
			return action();
		} catch (error) {
			console.warn(`[pr-ai-cost] ignoring ${what}: ${toLogLine(`${location} (${error.message})`)}`);
			return null;
		}
	};

	// Without a location for the checkout nothing can be compared with it, so nothing is trusted.
	const checkoutRoot = orUntrusted('all of PATH, the checkout cannot be resolved', checkout, () => {
		const root = createResolver({ windows, path, realpath, readLink })(checkout);
		if (root === null) { throw new Error('it does not exist'); }
		return root;
	});

	/** Throws for a path below the checkout. The checkout folder itself is the runner's, not the pull request's. */
	const check = (location) => {
		const relative = path.relative(checkoutRoot, location);
		if (relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
			throw new Error('leads into the checkout');
		}
	};
	const follow = createResolver({ windows, path, realpath, readLink, check });

	/** The real location outside the checkout, or null when it does not exist. Throws when it is not trusted. */
	const resolveTrusted = (location) => {
		const real = follow(location);
		if (real !== null && path.relative(checkoutRoot, real) === '') { throw new Error('leads into the checkout'); }
		return real;
	};

	/**
	 * The real location of a folder, or null when it does not exist or is not trusted. Use only
	 * the returned path, never the one passed in.
	 */
	const resolveOutside = (dir) => (dir && checkoutRoot !== null ? orUntrusted('a folder', dir, () => resolveTrusted(dir)) : null);

	/** Whether the names in a resolved folder can be used: every link in it must be trusted too. */
	const isTrustedDir = (dir) => dir !== null && orUntrusted('a PATH folder', dir, () => {
		if (dir.includes(path.delimiter)) { throw new Error('a child process would split this path'); }
		for (const link of listLinks(dir)) {
			try {
				resolveTrusted(link);
			} catch (error) {
				throw new Error(`link ${path.basename(link)}: ${error.message}`);
			}
		}
		return true;
	}) === true;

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
			throw new Error(`${name} was not found on PATH (the checkout and folders that are not trusted are not searched)`);
		},

		/** A copy of `source` whose PATH holds only the trusted folders. */
		childEnv(source) {
			const child = Object.fromEntries(Object.entries(source).filter(([key]) => !isPathKey(key)));
			child[pathKey ?? 'PATH'] = pathDirs.join(path.delimiter);
			return child;
		},
	};
}
