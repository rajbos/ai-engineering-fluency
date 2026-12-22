/**
 * CL-01 (docs/SECURITY-TESTING.md): spawned processes get an argument array and no shell.
 *
 * A source scan over every first-party JS/TS file that imports `child_process`:
 *  - `exec`/`execSync` run their first argument through a shell, so they may only be called with a
 *    plain string literal (a fixed command, nothing interpolated). Anything built from variables
 *    must use `execFile`/`execFileSync`/`spawn`/`spawnSync` with an argument array.
 *  - The `shell` option may only be set (to anything but `false`) in the allowlisted files below,
 *    each of which runs fixed command strings and documents why it needs a shell.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

function findRepoRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 10; i++) {
		if (fs.existsSync(path.join(dir, 'AGENTS.md')) && fs.existsSync(path.join(dir, 'vscode-extension'))) { return dir; }
		dir = path.dirname(dir);
	}
	throw new Error(`Could not locate the repo root from ${__dirname}`);
}

const REPO_ROOT = findRepoRoot();

/** Folders (relative to the repo root) holding first-party code that may spawn processes. */
const SCAN_ROOTS = [
	'src', 'vscode-extension/src', 'vscode-extension/scripts', 'vscode-extension/esbuild.js',
	'cli/src', 'cli/esbuild.js', 'desktop/src', 'desktop/esbuild.js', 'sharing-server/src',
	'github-action/src', 'github-action/esbuild.js', 'copilot-app', 'scripts', 'release-video/src',
	'badge-app/tools', '.github/skills', '.github/workflows/scripts',
];
const SKIP_DIRS = new Set(['node_modules', 'out', 'dist', 'build', '.vscode-test', 'coverage']);
const SOURCE_EXT = /\.(?:ts|js|mjs|cjs)$/;

/** Files allowed to pass a `shell` option, with the reason. Every command they run is a fixed string. */
const SHELL_ALLOWLIST: Record<string, string> = {
	'copilot-app/com.github.copilot/extensions/ai-fluency/cli.mjs': 'fixed npx/CLI command strings; the shell resolves npm .cmd shims on Windows',
	'scripts/preflight.js': 'only for `npm` on Windows (a .cmd shim), with fixed arguments from the check table',
};

function listSourceFiles(rel: string, out: string[]): void {
	const abs = path.join(REPO_ROOT, rel);
	if (!fs.existsSync(abs)) { return; }
	const stat = fs.statSync(abs);
	if (stat.isFile()) {
		if (SOURCE_EXT.test(rel) && !rel.endsWith('.d.ts')) { out.push(rel.split(path.sep).join('/')); }
		return;
	}
	for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
		if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) { continue; }
		listSourceFiles(path.join(rel, entry.name), out);
	}
}

/** Drops block comments and `//` line comments (not `://` inside URLs) so prose cannot trip the scan. */
function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;{}(),])\/\/.*$/gm, '$1');
}

const CHILD_PROCESS = String.raw`['"](?:node:)?child_process['"]`;

/** Names a file calls `exec`/`execSync` by: imported/destructured names, and `alias.exec` for a namespace alias. */
function shellExecCallees(source: string): string[] {
	const callees: string[] = [];
	const named = new RegExp(String.raw`(?:import\s*\{([^}]*)\}\s*from\s*${CHILD_PROCESS})|(?:\{([^}]*)\}\s*=\s*require\(\s*${CHILD_PROCESS}\s*\))`, 'g');
	for (const m of source.matchAll(named)) {
		for (const spec of (m[1] ?? m[2]).split(',')) {
			const [imported, local] = spec.trim().split(/\s+as\s+|\s*:\s*/).map(s => s.trim());
			if (imported === 'exec' || imported === 'execSync') { callees.push(local || imported); }
		}
	}
	const alias = new RegExp(String.raw`(?:import\s*\*\s*as\s+(\w+)\s+from\s*${CHILD_PROCESS})|(?:(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*${CHILD_PROCESS}\s*\))`, 'g');
	for (const m of source.matchAll(alias)) {
		const name = m[1] ?? m[2];
		callees.push(`${name}.exec`, `${name}.execSync`);
	}
	return callees;
}

/**
 * References to a shell-running `exec`/`execSync` other than a direct call: `promisify(exec)`,
 * `const run = cp.execSync`, `require('child_process').exec(...)`. Each would hide the call from
 * the literal-command check above, so they are not allowed at all.
 */
function indirectExecRefs(code: string): string[] {
	const refs: string[] = [];
	const inline = new RegExp(String.raw`require\(\s*${CHILD_PROCESS}\s*\)\s*\.\s*exec(?:Sync)?(?![\w$])`, 'g');
	for (const m of code.matchAll(inline)) { refs.push(m[0]); }
	const imports = new RegExp(String.raw`import\s*\{[^}]*\}\s*from\s*${CHILD_PROCESS}|\{[^}]*\}\s*=\s*require\(\s*${CHILD_PROCESS}\s*\)`, 'g');
	const body = code.replace(imports, '');
	for (const callee of shellExecCallees(code)) {
		const escaped = callee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		for (const m of body.matchAll(new RegExp(String.raw`(?<![\w.$])${escaped}(?![\w$]|\s*\()`, 'g'))) {
			refs.push(`${m[0]}${body.slice(m.index + m[0].length, m.index + m[0].length + 30).replace(/\s+/g, ' ')}`);
		}
	}
	return refs;
}

/** Violations in one file's source: shell-run calls whose command is not a plain string literal, and `shell` options. */
function scanSource(source: string): { execCalls: string[]; shellOptions: string[] } {
	const code = stripComments(source);
	if (!new RegExp(CHILD_PROCESS).test(code)) { return { execCalls: [], shellOptions: [] }; }
	const execCalls: string[] = indirectExecRefs(code).map(ref => `indirect reference ${ref}`);
	for (const callee of shellExecCallees(code)) {
		const escaped = callee.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const call = new RegExp(String.raw`(?<![\w.$])${escaped}\s*\(\s*`, 'g');
		for (const m of code.matchAll(call)) {
			const rest = code.slice(m.index + m[0].length);
			if (!/^(['"])[^'"\n\\]*\1\s*[,)]/.test(rest)) {
				execCalls.push(`${callee}(${rest.slice(0, 60).replace(/\s+/g, ' ')}`);
			}
		}
	}
	const shellOptions = [...code.matchAll(/\bshell\s*:\s*([^,}\n]+)/g)]
		.map(m => m[1].trim())
		.filter(value => value !== 'false');
	return { execCalls, shellOptions };
}

test('the scanner flags interpolated exec commands and shell options, and passes argument arrays', () => {
	const bad = [
		"const { execSync } = require('child_process');\nexecSync(`git diff \"${file}\"`);",
		"import { exec as run } from 'node:child_process';\nrun('gh api ' + repo, cb);",
		"import * as cp from 'child_process';\ncp.execSync(command, {});",
		// Indirect references hide the command from the literal check (PA-04).
		"import { exec } from 'child_process';\nconst run = promisify(exec);\nrun(`git ${x}`);",
		"import * as cp from 'node:child_process';\nconst run = cp.execSync;",
		"require('child_process').execSync(cmd);",
	];
	for (const source of bad) {
		assert.equal(scanSource(source).execCalls.length, 1, source);
	}
	assert.deepEqual(scanSource("const cp = require('child_process');\ncp.spawn(cmd, args, { shell: true });").shellOptions, ['true']);
	assert.deepEqual(scanSource("import { spawn } from 'child_process';\nspawn(cmd, args, { shell: isWin });").shellOptions, ['isWin']);

	const good = [
		"const { execSync } = require('child_process');\nexecSync('npm run compile', { cwd });",
		"import * as cp from 'child_process';\ncp.execFileSync('git', ['diff', '--', file]);\nconst m = /x/.exec(s);",
		"const { spawn } = require('child_process');\nspawn(cmd, args, { shell: false });",
		"// execSync(`git ${x}`) in a comment\nconst { execSync } = require('child_process');",
		"const text = 'this file is the shell: it owns the deck';", // no child_process import
		"import { exec, execFile } from 'child_process';\nconst run = promisify(execFile);\nexec('git status', cb);",
		"import * as cp from 'child_process';\nconst f = cp.execFileSync;\nconst g = cp.execSyncLike;",
	];
	for (const source of good) {
		assert.deepEqual(scanSource(source), { execCalls: [], shellOptions: [] }, source);
	}
});

test('every child_process call in first-party code uses an argument array and no shell (CL-01)', () => {
	const files: string[] = [];
	for (const root of SCAN_ROOTS) { listSourceFiles(root, files); }
	assert.ok(files.length > 100, `expected to scan the repository, found only ${files.length} files`);

	const problems: string[] = [];
	const shellFilesSeen = new Set<string>();
	for (const file of files) {
		const { execCalls, shellOptions } = scanSource(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
		for (const call of execCalls) {
			problems.push(`${file}: shell-run command is not a fixed string literal: ${call}… Use execFile/spawn with an argument array.`);
		}
		if (shellOptions.length > 0) {
			if (SHELL_ALLOWLIST[file]) { shellFilesSeen.add(file); }
			else { problems.push(`${file}: sets the \`shell\` option (${shellOptions.join(', ')}). Pass an argument array without a shell.`); }
		}
	}
	assert.deepEqual(problems, []);
	for (const file of Object.keys(SHELL_ALLOWLIST)) {
		assert.ok(shellFilesSeen.has(file), `${file} no longer sets a shell option: remove it from SHELL_ALLOWLIST`);
	}
});

/** Folders whose code runs on a user's machine, often with a repository as the working directory. */
const TRUSTED_PATH_ROOTS = ['src', 'vscode-extension/src', 'cli/src', 'desktop/src'];

/**
 * Calls that could search the working directory for their executable (CWE-426): anything whose
 * first argument is not `trustedExecutable(...)` or `process.execPath`, any shell-run
 * `exec`/`execSync`, and references that hide a call from this scan.
 */
function untrustedSpawns(source: string): string[] {
	const code = stripComments(source);
	if (!new RegExp(CHILD_PROCESS).test(code)) { return []; }
	const methods = 'execFile|execFileSync|spawn|spawnSync|exec|execSync';
	const callees: string[] = [];
	for (const m of code.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${CHILD_PROCESS}`, 'g'))) {
		for (const spec of m[1].split(',')) {
			const [imported, local] = spec.trim().split(/\s+as\s+/);
			if (new RegExp(`^(?:${methods})$`).test(imported)) { callees.push(local ?? imported); }
		}
	}
	for (const m of code.matchAll(new RegExp(String.raw`import\s*\*\s*as\s+(\w+)\s+from\s*${CHILD_PROCESS}`, 'g'))) {
		callees.push(...methods.split('|').map(method => `${m[1]}\\.${method}`));
	}
	const body = code.replace(/^import .*$/gm, '');
	const found: string[] = [];
	for (const callee of callees) {
		for (const m of body.matchAll(new RegExp(String.raw`(?<![\w.$])${callee}(?![\w$])`, 'g'))) {
			const rest = body.slice(m.index + m[0].length);
			if (!/^\s*\(\s*(?:trustedExecutable\(|process\.execPath\b)/.test(rest)) {
				found.push(`${m[0]}${rest.slice(0, 40).replace(/\s+/g, ' ')}`);
			}
		}
	}
	return found;
}

test('the trusted-path scan flags bare names and passes resolved executables', () => {
	const named = "import { execFile } from 'child_process';\n";
	const spaced = "import * as cp from 'node:child_process';\n";
	for (const source of [
		`${named}execFile('git', ['status'], { cwd }, cb);`,
		`${named}execFile(command, args, cb);`,
		`${named}const run = promisify(execFile);`,
		`${spaced}cp.spawn(\n\t'gh', []);`,
		`${spaced}cp.execSync('git status', { cwd });`,
	]) {
		assert.equal(untrustedSpawns(source).length, 1, source);
	}
	for (const source of [
		`${named}execFile(trustedExecutable('git'), ['status'], { cwd }, cb);`,
		`${spaced}cp.spawn(\n\tprocess.execPath, [script]);`,
		`${spaced}const match = /x/.exec(text);`,
	]) {
		assert.deepEqual(untrustedSpawns(source), [], source);
	}
});

test('no spawn can pick up an executable from the working directory (CWE-426)', () => {
	const files: string[] = [];
	for (const root of TRUSTED_PATH_ROOTS) { listSourceFiles(root, files); }
	const problems = files
		.filter(file => !/(?:^|\/)test\/|\.test\./.test(file))
		.flatMap(file => untrustedSpawns(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))
			.map(call => `${file}: ${call}… Pass trustedExecutable(name) from src/utils/trustedExecutable.`));
	assert.deepEqual(problems, []);
});
