/**
 * PA-04 (docs/SECURITY-TESTING.md): no shipped source evaluates a string as code.
 *
 * Session logs, settings, webview messages and uploads are untrusted input. If any of it
 * can reach `eval`, `new Function`, the `vm` module, a string-argument timer or a
 * non-literal `require`, a crafted file becomes code execution. ESLint (`no-eval`,
 * `no-new-func`, `no-implied-eval`) covers src/, vscode-extension/ and cli/; this scan
 * also covers desktop/, sharing-server/ and github-action/, which have no ESLint run, and
 * the JavaScript embedded in template-literal webview/dashboard HTML, which ESLint parses
 * as a string.
 *
 * Tests are out of scope (some deliberately run an embedded script in a sandbox).
 * `child_process` argument handling is CL-01's check, not this one.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Rule { id: string; re: RegExp; why: string }

const RULES: Rule[] = [
	{ id: 'eval', re: /(?<![\w$.])eval\s*\(/, why: 'evaluates a string as code' },
	{ id: 'new-function', re: /(?<![\w$.])(?:new\s+)?Function\s*\(/, why: 'compiles a string into a function' },
	{ id: 'vm-module', re: /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)['"`](?:node:)?vm['"`]/, why: 'the vm module runs strings as code and is not a sandbox' },
	{ id: 'string-timer', re: /(?<![\w$])set(?:Timeout|Interval|Immediate)\s*\(\s*['"`]/, why: 'a string timer argument is evaluated like eval' },
	{ id: 'execute-javascript', re: /\.executeJavaScript\s*\(/, why: 'runs a string as code in an Electron page' },
	{ id: 'dynamic-require', re: /(?<![\w$.])require\s*\(\s*(?!['"]|`[^`$]*`)/, why: 'a non-literal require loads a module chosen at run time' },
];

/**
 * Sites reviewed and accepted, keyed `<repo-relative path>:<rule id>`, with the reason.
 * Keep this empty if you can: prefer removing the dynamic evaluation.
 */
const ALLOWED: Record<string, string> = {};

/** Blanks block comments and whole-line `//` comments, keeping line numbers. */
function stripComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
		.split('\n')
		.map(line => (/^\s*\/\//.test(line) ? '' : line))
		.join('\n');
}

function findViolations(text: string): Array<{ line: number; rule: Rule }> {
	const out: Array<{ line: number; rule: Rule }> = [];
	stripComments(text).split('\n').forEach((line, i) => {
		for (const rule of RULES) {
			if (rule.re.test(line)) { out.push({ line: i + 1, rule }); }
		}
	});
	return out;
}

function findRepoRoot(): string {
	for (let dir = __dirname; ; dir = path.dirname(dir)) {
		if (fs.existsSync(path.join(dir, 'src', 'sessionParser.ts')) && fs.existsSync(path.join(dir, 'AGENTS.md'))) { return dir; }
		assert.notEqual(path.dirname(dir), dir, 'repository root found from the compiled test');
	}
}

const SCANNED_ROOTS = ['src', 'vscode-extension/src', 'cli/src', 'desktop/src', 'sharing-server/src', 'github-action/src'];
const SKIPPED_DIRS = new Set(['test', 'tests', '__tests__', 'node_modules', 'dist', 'out']);

function listSourceFiles(root: string): string[] {
	const files: string[] = [];
	const walk = (d: string): void => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const f = path.join(d, e.name);
			if (e.isDirectory()) {
				if (!SKIPPED_DIRS.has(e.name)) { walk(f); }
			} else if (/\.(?:[cm]?[jt]s|tsx)$/.test(e.name) && !/\.d\.ts$|\.test\.[cm]?[jt]s$|\.spec\.[cm]?[jt]s$/.test(e.name)) {
				files.push(f);
			}
		}
	};
	walk(root);
	return files;
}

test('the scanner flags each dynamic-code construct', () => {
	const flagged = (snippet: string): string[] => findViolations(snippet).map(v => v.rule.id);
	assert.deepEqual(flagged('const r = eval(input);'), ['eval']);
	assert.deepEqual(flagged('const f = new Function("a", body);'), ['new-function']);
	assert.deepEqual(flagged('const f = Function(body);'), ['new-function']);
	assert.deepEqual(flagged("import { runInNewContext } from 'node:vm';"), ['vm-module']);
	assert.deepEqual(flagged("const vm = require('vm');"), ['vm-module']);
	assert.deepEqual(flagged('setTimeout("doIt()", 10);'), ['string-timer']);
	assert.deepEqual(flagged('win.webContents.executeJavaScript(code);'), ['execute-javascript']);
	assert.deepEqual(flagged('const m = require(name);'), ['dynamic-require']);
	assert.deepEqual(flagged('const m = require(`./${name}`);'), ['dynamic-require']);
	// Embedded webview script inside a template literal is still scanned.
	assert.deepEqual(flagged('return `<script>eval(msg.data)</script>`;'), ['eval']);
});

test('the scanner leaves ordinary code alone', () => {
	const clean = [
		"const fs = require('fs');",
		'const p = require(`./static-path`);',
		"const r = require.resolve('chart.js');",
		'setTimeout(() => tick(), 10);',
		'setInterval(updateElapsed, 1000);',
		"if (typeof cb === 'function') { cb(); }",
		'const retrieval = evaluate(x); obj.eval(y);',
		'type Fn = (a: number) => void;',
		'// eval(this) only in a comment',
		'/* new Function(body) in a block comment */',
	].join('\n');
	assert.deepEqual(findViolations(clean), []);
});

test('no shipped source evaluates strings as code (PA-04)', () => {
	const repoRoot = findRepoRoot();
	const violations: string[] = [];
	const used = new Set<string>();
	let scanned = 0;
	for (const rel of SCANNED_ROOTS) {
		const root = path.join(repoRoot, rel);
		if (!fs.existsSync(root)) { continue; }
		for (const file of listSourceFiles(root)) {
			scanned++;
			const relFile = path.relative(repoRoot, file).split(path.sep).join('/');
			for (const v of findViolations(fs.readFileSync(file, 'utf8'))) {
				const key = `${relFile}:${v.rule.id}`;
				if (ALLOWED[key]) { used.add(key); continue; }
				violations.push(`${relFile}:${v.line} [${v.rule.id}] ${v.rule.why}`);
			}
		}
	}
	assert.ok(scanned > 100, `expected to scan the shipped sources, scanned ${scanned} files`);
	assert.deepEqual(violations, [], 'Dynamic code evaluation found. Remove it, or add a reviewed entry to ALLOWED in this test.');
	assert.deepEqual(Object.keys(ALLOWED).filter(k => !used.has(k)), [], 'stale ALLOWED entries');
});
