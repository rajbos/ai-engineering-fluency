/**
 * Whether the scripts that the steps of a workflow run started can have called a model. Reads the files from
 * the repository at one commit. Says "yes" as soon as a script names Copilot or cannot be found, because a
 * step that is wrongly suspected only leaves a cost unknown.
 */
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
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([\w., \t]+))/gm;

/** Calls that start another program, in JavaScript, Python, Ruby and Perl. Not `regex.exec(...)`. */
const LAUNCH = new RegExp('(?<!function\\s+|def\\s+)(?<![\\w.$])(?:'
	+ '(?:(?:child_process|childProcess|cp|exec|execa|shell|os|subprocess)\\.)?'
	+ '(spawn|spawnSync|spawnAsync|exec|execSync|execAsync|execFile|execFileSync|execFileAsync|fork|execa|execaSync|getExecOutput|Worker|Popen|popen|check_call|check_output|call|system)'
	+ '|subprocess\\.(?:run|getoutput|getstatusoutput)|os\\.(?:exec|spawn)\\w+|asyncio\\.create_subprocess_\\w+)\\b', 'g');
const SHELL_TEMPLATE = /(?<![\w$])\$(?:\([^)]*\))?`((?:\\.|[^`\\])*)`/g;
const BACKTICKS = /`([^`\n]+)`/g;
/** Words in the arguments of a call that are no argument themselves. */
const NO_VALUE = /^(?:new|await|true|false|null|undefined|None|True|False|import\.meta\.\w+)$/;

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

/**
 * The arguments of a call from `start`, just after its opening bracket, as words of a command line. Lists are
 * flattened, `path.join(...)` and `a + b` become one word, and what is not a literal becomes `$X`. Objects and
 * named arguments are options, so they are left out.
 */
function argumentWords(code, start, close = ')') {
	const words = [];
	let glue = false;
	let i = start;
	const push = word => {
		if (glue && words.length) words.push(words.pop() + word); else words.push(word);
		glue = false;
	};
	/** Skips to the end of a value: a comma or closing bracket at this level. */
	const skipValue = () => {
		for (let depth = 0; i < code.length; i++) {
			const c = code[i];
			if (/['"`]/.test(c)) { literal(); i--; continue; }
			if (depth === 0 && /[,)\]}]/.test(c)) return;
			if (/[([{]/.test(c)) depth++;
			if (/[)\]}]/.test(c)) depth--;
		}
	};
	const literal = () => {
		const quote = code[i];
		let text = '';
		for (i++; i < code.length && code[i] !== quote; i++) {
			if (code[i] === '\\') { i++; text += code[i] === 'n' ? '\n' : code[i] ?? ''; } else text += code[i];
		}
		i++;
		return quote === '`' ? text.replace(/\$\{[^}]*\}/g, '$X') : text;
	};
	for (let depth = 0; i < code.length;) {
		const c = code[i];
		if (depth === 0 && c === close) break;
		if (/['"`]/.test(c)) { push(literal()); continue; }
		if (c === '{') { i++; for (let braces = 1; i < code.length && braces; i++) { if (/['"`]/.test(code[i])) { literal(); i--; } else if (code[i] === '{') braces++; else if (code[i] === '}') braces--; } continue; }
		if (c === '+') glue = true;
		else if (/[([]/.test(c)) depth++;
		else if (/[)\]]/.test(c)) depth--;
		const name = /^\.{0,3}[A-Za-z_$][\w$.]*/.exec(code.slice(i, i + 200))?.[0].replace(/^\.+/, '');
		if (!name || code[i - 1] === ')') { i++; continue; }
		i += code.slice(i).indexOf(name) + name.length;
		const next = /^\s*(\(|=(?![=>]))?/.exec(code.slice(i, i + 50));
		if (next[1] === '=') { skipValue(); continue; }
		if (next[1] === '(') {
			if (!/(?:^|\.)(?:join|resolve)$/.test(name)) continue;
			const inner = argumentWords(code, i + next[0].length);
			push(inner.words.join('/'));
			i = inner.end + 1;
			continue;
		}
		if (/^[furbFURB]{1,2}$/.test(name) && /['"]/.test(code[i])) continue;
		if (/^process\.(?:execPath|argv0)$/.test(name)) push('node');
		else if (name === 'sys.executable') push('python');
		else if (!NO_VALUE.test(name)) push('$X');
	}
	return { words, end: i };
}

/**
 * The command lines that a JavaScript, Python, Ruby or Perl file starts. A command that begins with `$X` is
 * one that the file only knows at runtime.
 */
export function childCommands(code, path) {
	const commands = [];
	const loose = /\.(?:rb|pl)$/.test(path);
	for (const match of code.matchAll(LAUNCH)) {
		const after = match.index + match[0].length;
		const open = (loose ? /^(?:\s*\(|[ \t]+(?=['"]))/ : /^\s*\(/).exec(code.slice(after, after + 50));
		if (!open) continue;
		const { words } = argumentWords(code, after + open[0].length, open[0].endsWith('(') ? ')' : '\n');
		if (!words.length) continue;
		commands.push(`${/^(?:fork|Worker)$/.test(match[1]) ? 'node ' : ''}${words.join(' ')}`);
		// `sh -c` and the like have a whole command line as one argument.
		commands.push(...words.slice(1).filter(word => /\s/.test(word)));
	}
	for (const [, text] of code.matchAll(loose ? BACKTICKS : SHELL_TEMPLATE)) commands.push(text.replace(/\$\{[^}]*\}|#\{[^}]*\}/g, '$X'));
	return commands;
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
					for (const [, from, names] of code.matchAll(PYTHON_IMPORT)) {
						for (const name of from ? [from] : names.split(',').map(n => n.trim().split(/\s/)[0])) {
							// Without a file here it is a package or the standard library.
							const module = name.replace(/^\.+/, '').replaceAll('.', '/');
							if (module) for (const file of [`${module}.py`, `${module}/__init__.py`]) [join(path, file), file].filter(p => tree.has(p)).forEach(add);
						}
					}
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
					if (/^\s*\$X(?![/\w])/.test(command) || !await follow(startedBy(command))) return true;
				}
			} else if (!await follow(startedBy(code))) return true;
		}
		return false;
	};
}
