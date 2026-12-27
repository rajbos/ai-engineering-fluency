/**
 * The programs that a JavaScript, Python, Ruby or Perl file starts, read from its text. Whatever is not clear
 * becomes `$X`, and a command whose program is `$X` is one that the file only knows at runtime.
 */

const JS_NAMES = 'spawn|spawnSync|spawnAsync|exec|execSync|execAsync|execFile|execFileSync|execFileAsync|fork|execa|execaSync|execaCommand|execaCommandSync|execaNode|getExecOutput|Worker';
const OTHER_NAMES = 'spawn|exec|fork|system|popen|Popen|call|check_call|check_output|getoutput|getstatusoutput|capture2|capture2e|capture3';
const JS_MODULES = 'child_process|childProcess|cp|exec|execa|shell|Bun';
const OTHER_MODULES = 'os|subprocess|asyncio|IO|Kernel|Process|Open3';
/** Functions that give back what they are given, as a path or as text. */
const SAME = /^(?:(?:url\.)?fileURLToPath|(?:url\.)?URL|str|String|(?:pathlib\.)?(?:Pure)?(?:Posix)?Path|(?:shlex\.)?(?:split|quote)|require\.resolve|os\.fspath|(?:os\.path|path|posix)\.(?:normalize|abspath|realpath))$/;
const JOIN = /^(?:(?:[\w$]+\.)*(?:join|resolve)|File\.expand_path)$/;
/** Methods that do not change which program a text or list stands for. */
const SAME_METHOD = /^(?:trim|strip|rstrip|lstrip|split|format|toString|as_posix|resolve|absolute|href|pathname|filter|flat|freeze)$/;
const COMMAND_ARGUMENT = /^(?:args|cmd|command|popenargs)$/;
const EMPTY = /^(?:true|false|null|undefined|None|True|False|nil|undef)$/;
const X = '$X';
/**
 * What is read of a file, of one call and of all calls together, in characters, and how deep brackets may go. More
 * is not a script that a person wrote, and could keep the scan busy for hours.
 */
const MAX_CODE = 500_000;
const MAX_CALL = 20_000;
const MAX_CALLS = 2_000_000;
const MAX_DEPTH = 100;

const SHELL_TEMPLATE = /(?<![\w$])\$(?:\([^)`]{0,1000}\))?`((?:\\.|[^`\\])*)`/g;
const BACKTICKS = /`([^`\n]+)`|(?:%x|\bqx)(?:\(([^)\n]*)\)|\{([^}\n]*)\}|\[([^\]\n]*)\])/g;

const escaped = names => [...names].map(name => name.replaceAll('$', '\\$')).join('|');

/** The names under which this file can start a program, also when it imports or stores them under another name. */
function launcher(code, isJs) {
	const base = isJs ? JS_NAMES : OTHER_NAMES;
	const modules = new Set();
	const names = new Set();
	const all = (pattern, use) => { for (const [, ...found] of code.matchAll(pattern)) use(...found); };
	if (isJs) {
		const from = '[\'"](?:node:)?child_process[\'"]';
		all(new RegExp(`\\bimport\\s+(?:\\*\\s*as\\s+)?([\\w$]+)\\s*(?:,\\s*\\{[^}]{0,1000}\\}\\s*)?from\\s*${from}`, 'g'), name => modules.add(name));
		all(new RegExp(`(?<![\\w$])([\\w$]+)\\s*=\\s*(?:await\\s+import|require)\\s*\\(\\s*${from}`, 'g'), name => modules.add(name));
		all(new RegExp(`(?<![\\w$.])(?:${base})\\s*(?:\\bas\\b|:)\\s*([\\w$]+)`, 'g'), name => names.add(name));
		// `const run = spawnSync`, `{ run = spawnSync }`, `{ run: spawnSync }` and `const run = promisify(execFile)`
		all(new RegExp(`(?<![\\w$])([\\w$]+)\\s*[=:]\\s*(?:(?:util\\.)?promisify\\s*\\(\\s*)?(?:[\\w$]+\\.)?(?:${base})\\b(?!\\s*[(.:=])`, 'g'), name => names.add(name));
	} else {
		all(/\bimport[ \t]+subprocess[ \t]+as[ \t]+(\w+)/g, name => modules.add(name));
		all(/\bfrom[ \t]+(?:subprocess|os|asyncio)[ \t]+import[ \t]+(\([^)]{0,5000}\)|[^\n;]+)/g, list => {
			for (const [, name, alias] of list.matchAll(/(\w+)(?:\s+as\s+(\w+))?/g)) {
				if (new RegExp(`^(?:run|${base}|(?:exec|spawn)\\w+|create_subprocess_\\w+)$`).test(name)) names.add(alias ?? name);
			}
		});
		all(new RegExp(`(?<!\\w)(\\w+)\\s*=\\s*(?:subprocess\\.(?:run|${base})|os\\.(?:system|popen))\\b(?!\\s*\\()`, 'g'), name => names.add(name));
	}
	for (const name of base.split('|')) names.delete(name);
	const prefix = `(?:${isJs ? JS_MODULES : OTHER_MODULES}${modules.size ? `|${escaped(modules)}` : ''})`;
	const aliases = names.size ? `|(?:[\\w$]+\\.)?(${escaped(names)})` : '|(?!)()';
	const special = isJs ? 'Deno\\.Command' : `(?:${['subprocess', ...modules].join('|')})\\.run|os\\.(?:exec|spawn|posix_spawn)\\w+|asyncio\\.create_subprocess_\\w+`;
	return new RegExp(`(?<![\\w.$@])(?<!\\b(?:function|def)\\s{1,20})(?:(?:${prefix}\\.)?(${base})${aliases}|${special})(?![\\w$])`, 'g');
}

/** Reads the values of a call. `kind` is `js`, `py`, `rb` or `pl`. */
class Reader {
	constructor(code, kind) { Object.assign(this, { code, kind, at: 0, depth: 0 }); }

	/** Whether the text ended, or went too deep, before the call did. */
	get isCutOff() { return this.at > this.code.length; }

	match(pattern) {
		pattern.lastIndex = this.at;
		const found = pattern.exec(this.code);
		if (found) this.at = pattern.lastIndex;
		return found;
	}

	/** Text between quotes, with `$X` for what is filled in at runtime. */
	text(isFormat) {
		const quote = this.match(this.kind === 'py' ? /"""|'''|["']/y : /["'`]/y)[0];
		let text = '';
		while (this.at < this.code.length && !this.code.startsWith(quote, this.at)) {
			if (this.code[this.at] === '\\') {
				this.at++;
				text += this.code[this.at] === 'n' ? '\n' : this.code[this.at] ?? '';
			} else text += this.code[this.at];
			this.at++;
		}
		this.at += quote.length;
		if (quote === '`') return text.replace(/\$\{[^}]*\}/g, X);
		if (this.kind === 'rb') return text.replace(/#\{[^}]*\}/g, X);
		if (this.kind === 'pl') return quote === '"' ? text.replace(/[$@](?:\w+|\{\w+\})/g, X) : text;
		if (this.kind === 'py') return isFormat ? text.replace(/\{[^{}]*\}/g, X) : text.replace(/%(?:\(\w+\))?[sdr]|\{\w*\}/g, X);
		return text;
	}

	/** Skips an object, a function body or the like, from its opening bracket. */
	skipBlock() {
		let depth = 0;
		while (this.at < this.code.length) {
			const c = this.code[this.at];
			if (/["'`]/.test(c)) { this.text(); continue; }
			this.at++;
			if (/[([{]/.test(c)) depth++;
			if (/[)\]}]/.test(c) && --depth === 0) return;
		}
	}

	/** The values up to `close`, each as a list of words. */
	list(close) {
		const values = [];
		while (this.at < this.code.length) {
			this.match(close === '\n' ? /(?:[ \t]|,\s*)+/y : /[\s,]+/y);
			if (this.at >= this.code.length || this.code[this.at] === close || (close === '\n' && this.code[this.at] === ';')) break;
			const before = this.at;
			const named = this.kind === 'js' ? null : this.match(this.kind === 'py' ? /(\w+)\s*=(?!=)\s*/y : /(\w+):(?!:)\s*/y);
			const words = this.value(close);
			if (!named || (this.kind === 'py' && COMMAND_ARGUMENT.test(named[1]))) values.push(words);
			// A bracket that does not belong here.
			if (this.at === before) this.at++;
		}
		this.at++;
		return values;
	}

	/** One value up to a comma or closing bracket. Anything more than text, lists and `+` is `$X`. */
	value(close) {
		let words = null;
		let glue = '';
		let isClear = true;
		while (this.at < this.code.length) {
			this.match(close === '\n' ? /[ \t]+/y : /\s+/y);
			const c = this.code[this.at];
			if (c === undefined || /[,)\]}]/.test(c) || (close === '\n' && /[\n;]/.test(c))) break;
			if (close === '\n' && words && this.match(/(?:if|unless|or|and|do)\b[^\n]*|(?:\|\||&&)[^\n]*/y)) break;
			if (words && this.kind === 'js' && this.match(/as\s+[\w$.]+(?:<[^>]*>)?(?:\[\])*|!(?!=)/y)) continue;
			if (words && !glue) {
				if (this.match(this.kind === 'pl' ? /[+.](?!=)/y : /\+(?![+=])/y)) { glue = '+'; continue; }
				if (this.kind === 'py' && this.match(/\/(?!\/)/y)) { glue = '/'; continue; }
				if (this.kind === 'py' && this.match(/%/y)) { this.value(close); continue; }
				// Python joins texts that follow each other.
				if (this.kind === 'py' && /^[a-z]{0,2}["']/i.test(this.code.slice(this.at, this.at + 3))) glue = '+';
				else isClear = false;
			}
			const term = this.term();
			if (!term) { isClear = false; continue; }
			if (glue && words?.length) {
				const last = words.at(-1);
				const next = term[0] ?? X;
				words = glue === '+' && (words.isList || term.isList) ? list([...words, ...term]) : [...words.slice(0, -1), last + (glue === '/' ? '/' : '') + next, ...term.slice(1)];
			} else if (!words) words = term;
			glue = '';
		}
		return isClear && !glue ? words ?? [] : [X];
	}

	/** Text, a list, a name or a call, with what follows it; null for anything else, which is skipped. */
	term() {
		if (this.depth >= MAX_DEPTH) { this.at = this.code.length + 1; return null; }
		this.depth++;
		try { return this.plainTerm(); } finally { this.depth--; }
	}

	plainTerm() {
		while (this.match(/(?:new|await|typeof|void)\b\s*|\.{3}\s*/y));
		const c = this.code[this.at];
		const prefix = this.kind === 'py' ? this.match(/[rbfu]{1,2}(?=["'])/iy) : null;
		if (prefix || /["'`]/.test(c)) return this.rest([this.text(/f/i.test(prefix?.[0] ?? ''))]);
		if (c === '[' || c === '(') {
			this.at++;
			const values = this.list(c === '[' ? ']' : ')');
			const words = values.flat();
			// `(a)` is only a value between brackets.
			return this.rest(c === '(' && values.length === 1 ? words : list(words));
		}
		if (c === '{') { this.skipBlock(); return this.rest([]); }
		if (this.kind === 'py' && this.match(/\*\*/y)) { this.term(); return []; }
		if (this.kind === 'py') this.match(/\*/y);
		if (this.kind === 'js' && this.match(/\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y)) return this.rest([X]);
		const wordList = this.kind === 'rb' ? this.match(/%[wW]\[([^\]]*)\]/y) : this.kind === 'pl' ? this.match(/qw\(([^)]*)\)/y) : null;
		if (wordList) return this.rest(list(wordList[1].trim().split(/\s+/)));
		const name = this.match(/[$@:&]?[A-Za-z_$][\w$]*(?:(?:\?\.|::|\.)[A-Za-z_$][\w$]*)*/y)?.[0];
		if (!name) {
			if (this.match(/\d[\w.]*/y)) return [X];
			this.at++;
			return null;
		}
		if (EMPTY.test(name)) return [];
		if (/^process\.(?:execPath|argv0)$/.test(name)) return this.rest(['node']);
		if (name === 'sys.executable') return this.rest(['python']);
		if (!this.match(/[ \t]*(?:\?\.)?\(/y)) return this.rest([X]);
		const values = this.list(')');
		if (JOIN.test(name)) return this.rest([values.flat().join('/') || X]);
		if (SAME.test(name) && values.length) return this.rest(values[0].length ? values[0] : [X]);
		return this.rest([X]);
	}

	/** What follows a value: `.method(...)` and `[index]`. */
	rest(words) {
		let isList = words.isList;
		let result = words;
		for (;;) {
			const method = this.match(/\s*(?:\?\.|\.)([A-Za-z_$][\w$]*)/y)?.[1];
			if (method) {
				const values = this.match(/[ \t]*\(/y) ? this.list(')') : null;
				if (SAME_METHOD.test(method) && !(method === 'resolve' && values?.length)) continue;
				if (isList && (method === 'concat' || method === 'join') && values) {
					result = method === 'concat' ? [...result, ...values.flat()] : [result.join(values[0]?.[0] ?? ',')];
					isList = method === 'concat';
				} else if (method === 'joinpath' && values) result = [[...result, ...values.flat()].join('/')];
				else { result = [X]; isList = false; }
				continue;
			}
			// Not on the next line, where a new statement can begin.
			if (this.match(/[ \t]*(?:\?\.)?(?=\[)/y)) { this.skipBlock(); result = [X]; isList = false; continue; }
			if (this.match(/(?=\()/y)) { this.skipBlock(); result = [X]; isList = false; continue; }
			return isList ? list(result) : result;
		}
	}
}

/** Marks words as a list, which `+` makes longer instead of its last word. */
function list(words) {
	return Object.defineProperty([...words], 'isList', { value: true });
}

const DYNAMIC = '["\']?\\$(?:\\w+|\\{\\w+\\})(?!/|\\w)';
/** Programs that start the program that follows them. */
const RUNNER = '(?:env|sudo|nohup|time|exec|xargs|npx|pnpx|bunx|uvx|(?:npm|pnpm|yarn|bun)[ \\t]+(?:exec|dlx|x))(?:\\.cmd)?(?:[ \\t]+-\\S+)*|cmd(?:\\.exe)?(?:[ \\t]+/\\w)+';
const UNCLEAR = new RegExp(`(?:^|&&|[|;\\n])[ \\t]*(?:\\w+=\\S*[ \\t]+)*(?:(?:${RUNNER})[ \\t]+(?:\\w+=\\S*[ \\t]+)*)*${DYNAMIC}`);
/** Code that is an argument itself. */
const UNCLEAR_CODE = new RegExp(`(?:^|[\\s/])(?:(?:ba|z|da)?sh|pwsh|powershell|node|bun|python3?|ruby|perl)(?:\\.exe)?(?:[ \\t]+-\\S+)*[ \\t]+(?:-[a-z]*[cep]|--eval|--print|-command)[ \\t]+${DYNAMIC}`, 'i');

/** Whether it cannot be told which program this command line starts. */
export const isUnclear = command => {
	// Separators inside quotes are text.
	const plain = command.replace(/"[^"]*[|;&\n][^"]*"|'[^']*[|;&\n][^']*'/g, 'text');
	return UNCLEAR.test(plain) || UNCLEAR_CODE.test(plain);
};

/** The command lines that a JavaScript, Python, Ruby or Perl file starts. */
export function childCommands(code, path) {
	if (code.length > MAX_CODE) return [X];
	const kind = /\.(py|rb|pl)$/.exec(path)?.[1] ?? 'js';
	const isLoose = kind === 'rb' || kind === 'pl';
	const commands = [];
	let left = MAX_CALLS;
	for (const match of code.matchAll(launcher(code, kind === 'js'))) {
		const after = match.index + match[0].length;
		const isStatement = /(?:^|\n)[ \t]*$/.test(code.slice(Math.max(0, match.index - 200), match.index));
		const open = (!isLoose ? /^\s*(?:\?\.)?\(/ : isStatement ? /^(?:\s*\(|[ \t]+(?=['"$@:\w%\[]))/ : /^(?:\s*\(|[ \t]+(?=['"$@]))/).exec(code.slice(after, after + 50));
		if (!open) continue;
		const reader = new Reader(code.slice(after + open[0].length, after + open[0].length + MAX_CALL), kind);
		const values = reader.list(open[0].endsWith('(') ? ')' : '\n');
		left -= reader.at;
		if (left < 0) return [X];
		// `exec(command) {` is a method of that name.
		if (kind === 'js' && /^\s*(?::[^;{=()]+)?\{/.test(reader.code.slice(reader.at, reader.at + 100))) continue;
		if (reader.isCutOff && open[0].endsWith('(')) { commands.push(X); continue; }
		const words = values.flat();
		const line = words.length ? words.map((word, i) => (i && /[|;&\n]/.test(word) ? `"${word.replaceAll('"', '')}"` : word)).join(' ') : X;
		commands.push(/^(?:fork|Worker|execaNode)$/.test(match[1]) && kind === 'js' ? `node ${line}` : line);
		// `sh -c` and the like have a whole command line as one argument. Elsewhere it can also be a message.
		commands.push(...words.filter((word, i) => i && /\s/.test(word) && (/^(?:-\w*c|--?command|\/c)$/i.test(words[i - 1]) || !isUnclear(word))));
	}
	for (const [, ...texts] of code.matchAll(isLoose ? BACKTICKS : SHELL_TEMPLATE)) {
		commands.push(texts.find(text => text !== undefined).replace(/\$\{[^}]*\}|#\{[^}]*\}/g, X));
	}
	// It can start programs, but not in a way that is known here.
	const canStart = kind === 'js' ? /['"](?:node:)?child_process['"]/ : kind === 'py' ? /^[ \t]*(?:import[ \t]+subprocess\b|from[ \t]+subprocess[ \t]+import\b)/m : null;
	if (!commands.length && canStart?.test(code)) commands.push(X);
	return commands;
}
