/**
 * Whether the scripts that the steps of a workflow run started can have called a model. Reads the files from
 * the repository at one commit. Says "yes" as soon as a script names Copilot or cannot be found, because a
 * step that is wrongly suspected only leaves a cost unknown.
 */
import { childCommands, isUnclear } from './launches.mjs';
import { mayCallModel, withoutComments } from './workflow.mjs';

/** More files than this for one run is not worth the calls. */
const MAX_FILES = 60;
const EXTENSIONS = 'sh|bash|zsh|js|mjs|cjs|ts|mts|cts|py|ps1|rb|pl';
const SCRIPT = new RegExp(`[\\w.$\\{\\}/\\\\-]*[\\w-]\\.(?:${EXTENSIONS})(?![\\w-]|\\.\\w)`, 'g');
const COMMAND = '(?:^|[|;&(`]|\\brun:|\\b(?:sudo|exec|time|then|do|else)\\s)[ \\t]*(?:\\w+=\\S*[ \\t]+)*';
const INTERPRETER = new RegExp(`${COMMAND}(node|bun|tsx|ts-node|python3?|py|bash|sh|zsh|pwsh|powershell|ruby|perl|source|\\.)[ \\t]+([^\\n|;&]+)`, 'gm');
const LOCAL_COMMAND = new RegExp(`${COMMAND}["']?((?:\\.\\.?|\\$\\{?\\w+\\}?)/[^\\s"';|&)]+)`, 'gm');
/** A Makefile, or a script that comes in through a pipe. */
const OPAQUE = new RegExp(`${COMMAND}(?:make|just)(?![\\w.-])|\\|[ \\t]*(?:sudo[ \\t]+)?(?:ba|z)?sh[ \\t]*(?:-s\\b.*)?$`, 'm');
const PACKAGE_MANAGER = /\b(?:npm|pnpm|yarn|bun)[ \t]+([^\n|;&]+)/g;
/** Flags after which the code itself follows, or that run nothing. */
const INLINE = /^(?:-[a-z]*c|-|-command|--version|-v|<<.*)$/i;
const INLINE_E = /^(?:-[a-z]*[ep]|--eval|--print)$/;
/** Flags of package managers that have a value. */
const VALUE_FLAG = /^(?:-C|-F|-w|--dir|--filter|--prefix|--workspace|--cwd)$/;
const IMPORT = /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"](\.{1,2}\/[^'"\n]+)['"]/g;
const RUBY_IMPORT = /\brequire_relative[\s(]+['"]([^'"\n]+)['"]/g;
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+(\.*)[ \t]*([\w.]*)[ \t]+import[ \t]*(\([^)]*\)|[^\n;]+)|import[ \t]+([\w., \t]+))/gm;

const FOLDER = /\$\((?:dirname|pwd|cd|git rev-parse)\b[^()]*\)/g;

/** A path as written in a step, without quotes and without what a variable stands for. */
const plainPath = path => path.replace(/\$\{\{[^}]*\}\}/g, '$X').replace(/["']/g, '').replaceAll('\\', '/')
	.replace(/^.*\$(?:\w+|\{[^}]*\})/, '').replace(/^\/+|^(?:\.\.?\/)+/g, '');

/**
 * What shell code starts: `files` it names, `required` ones that it certainly runs, `packageScripts` of
 * package.json (`required` when called with `run`), and `opaque` when that cannot be told.
 */
export function startedBy(code) {
	const plain = withoutComments(code).replace(/^\s*(?:-\s+)?shell:.*$/gm, '').replace(/\\\r?\n\s*/g, ' ').replace(/\$\{\{[^}]*\}\}/g, '$X');
	// The folder of a script is as good as a variable; twice, for `$(cd "$(dirname "$0")" && pwd)`.
	const text = plain.replace(FOLDER, '$X').replace(FOLDER, '$X');
	const files = new Set(text.match(SCRIPT) ?? []);
	const required = new Set();
	let opaque = OPAQUE.test(text);
	for (const [, program, rest] of text.matchAll(INTERPRETER)) {
		const inline = word => INLINE.test(word) || (/^(?:node|bun|ruby|perl)$/.test(program) && INLINE_E.test(word));
		const words = rest.trim().split(/\s+/);
		const first = words.findIndex(word => !word.startsWith('-') || inline(word));
		if (words.includes('--test')) opaque = true;
		else if (first >= 0 && !inline(words[first]) && !/^[<>]|^\d>/.test(words[first])) required.add(words[first]);
	}
	for (const [, path] of text.matchAll(LOCAL_COMMAND)) required.add(path);
	const packageScripts = new Map();
	for (const [, rest] of text.matchAll(PACKAGE_MANAGER)) {
		const words = rest.trim().split(/\s+/).map(word => word.replace(/["']/g, ''));
		const [command, called] = words.filter((word, i) => !word.startsWith('-') && !VALUE_FLAG.test(words[i - 1] ?? ''));
		const isRun = command === 'run' || command === 'run-script';
		const names = isRun ? [called] : ['install', 'i', 'ci', 'add'].includes(command)
			? (words.includes('--ignore-scripts') ? [] : ['preinstall', 'install', 'postinstall', 'prepare'])
			: [command === 't' ? 'test' : command];
		for (const name of names) if (name) packageScripts.set(name, isRun || (packageScripts.get(name) ?? false));
	}
	return { files: [...files], required: [...required], packageScripts, opaque };
}

/** Joins a relative path to the folder of `from`. */
function join(from, path) {
	const parts = from.split('/').slice(0, -1);
	for (const part of path.split('/')) {
		if (part === '..') parts.pop();
		else if (part !== '.' && part) parts.push(part);
	}
	return parts.join('/');
}

/**
 * The files that the imports of a Python file can stand for, and whether one of its own modules is missing. An
 * absolute import without a file here is a package or the standard library.
 */
function pythonImports(code, path, tree) {
	const files = new Set();
	let isMissing = false;
	/** Adds a module and the packages it is in, from one folder; whether the module itself is there. */
	const addModule = (folder, parts) => {
		const at = count => [...folder, ...parts.slice(0, count)].join('/');
		for (let i = 0; i < parts.length; i++) if (tree.has(`${at(i)}/__init__.py`)) files.add(`${at(i)}/__init__.py`);
		const base = at(parts.length);
		const found = [`${base}.py`, `${base}/__init__.py`].filter(p => tree.has(p));
		found.forEach(p => files.add(p));
		return found.length > 0;
	};
	const own = path.split('/').slice(0, -1);
	for (const [, dots, module, list, plain] of code.matchAll(PYTHON_IMPORT)) {
		if (plain !== undefined) {
			for (const name of plain.split(',').map(n => n.trim().split(/\s/)[0]).filter(Boolean)) for (const folder of [own, []]) addModule(folder, name.split('.'));
			continue;
		}
		const parts = module.split('.').filter(Boolean);
		const names = list.replace(/#.*$/gm, '').replace(/[()]/g, '').split(',').map(n => /^\w+/.exec(n.trim())?.[0]).filter(Boolean);
		for (const folder of dots ? [own.slice(0, Math.max(0, own.length - dots.length + 1))] : [own, []]) {
			const hasModule = addModule(folder, parts);
			// Each name can be a module of its own, or something that the module defines.
			const hasNames = names.map(name => addModule(folder, [...parts, name]));
			if (dots && !hasModule && !(hasNames.length && hasNames.every(Boolean))) isMissing = true;
		}
	}
	return { files: [...files], isMissing };
}

/**
 * Reads the scripts of a repository. Files are kept by content, so commits that share them take no extra calls.
 * @returns {(sha: string, steps: string[]) => Promise<boolean>} whether these steps can have called a model
 */
export function scriptCheck(rest, repo) {
	const trees = new Map();
	const blobs = new Map();
	const cached = (map, key, read) => {
		if (!map.has(key)) map.set(key, read());
		return map.get(key);
	};
	/** Path to blob of every file at a commit, or null when GitHub does not list them all. */
	const treeAt = sha => cached(trees, sha, async () => {
		try {
			const tree = await rest.json(`/repos/${repo}/git/trees/${encodeURIComponent(sha)}?recursive=1`);
			return tree.truncated ? null : new Map(tree.tree.filter(f => f.type === 'blob').map(f => [f.path, f.sha]));
		} catch (error) {
			if (error.status === 404) return null;
			throw error;
		}
	});
	const blob = sha => cached(blobs, sha, () => rest.text(`/repos/${repo}/git/blobs/${sha}`, { Accept: 'application/vnd.github.raw' }));

	return async (sha, steps) => {
		const started = steps.map(startedBy);
		if (started.some(s => s.opaque)) return true;
		if (started.every(s => !s.files.length && !s.required.length && !s.packageScripts.size)) return false;
		const tree = await treeAt(sha);
		if (!tree) return true;
		const paths = [...tree.keys()];
		const find = path => {
			const plain = plainPath(path);
			return plain ? paths.filter(p => p === plain || p.endsWith(`/${plain}`)) : [];
		};

		const seen = new Set();
		const queue = [];
		const add = path => { if (!seen.has(path)) { seen.add(path); queue.push(path); } };
		const packages = [];
		const packageSeen = new Set();
		/** Adds what shell code starts; false when a part of it cannot be found. */
		const follow = async ({ files, required, packageScripts, opaque }) => {
			if (opaque) return false;
			for (const file of files) find(file).forEach(add);
			for (const file of required) {
				const found = find(file);
				if (!found.length) return false;
				found.forEach(add);
			}
			if (!packageScripts.size) return true;
			if (!packages.length) {
				for (const path of paths.filter(p => /(?:^|\/)package\.json$/.test(p))) {
					try { packages.push(JSON.parse(await blob(tree.get(path))).scripts ?? {}); } catch (error) {
						if (!(error instanceof SyntaxError)) throw error;
					}
				}
			}
			for (const [name, isRequired] of packageScripts) {
				const code = packages.flatMap(scripts => [`pre${name}`, name, `post${name}`].filter(key => Object.hasOwn(scripts, key)).map(key => String(scripts[key])));
				if (!code.length && isRequired) return false;
				for (const line of code) {
					if (packageSeen.has(line)) continue;
					packageSeen.add(line);
					if (mayCallModel(line) || !await follow(startedBy(line))) return false;
				}
			}
			return true;
		};

		for (const s of started) if (!await follow(s)) return true;
		while (queue.length) {
			if (seen.size > MAX_FILES) return true;
			const path = queue.shift();
			const code = withoutComments(await blob(tree.get(path)));
			if (mayCallModel(code)) return true;
			if (/\.(?:[cm]?[jt]s|py|rb|pl)$/.test(path)) {
				for (const [, target] of code.matchAll(IMPORT)) {
					const base = join(path, target);
					const file = [base, ...['js', 'mjs', 'cjs', 'ts', 'json'].flatMap(e => [`${base}.${e}`, `${base}/index.${e}`]), base.replace(/\.([cm]?)js$/, '.$1ts')].find(p => tree.has(p));
					if (!file) return true;
					add(file);
				}
				if (path.endsWith('.py')) {
					const { files, isMissing } = pythonImports(code, path, tree);
					if (isMissing) return true;
					files.forEach(add);
				}
				if (path.endsWith('.rb')) {
					for (const [, target] of code.matchAll(RUBY_IMPORT)) {
						const file = join(path, target.replace(/(?:\.rb)?$/, '.rb'));
						if (!tree.has(file)) return true;
						add(file);
					}
				}
				for (const file of code.match(SCRIPT) ?? []) if (file.includes('/')) find(file).forEach(add);
				for (const command of childCommands(code, path)) {
					if (isUnclear(command) || !await follow(startedBy(command))) return true;
				}
			} else if (!await follow(startedBy(code))) return true;
		}
		return false;
	};
}
