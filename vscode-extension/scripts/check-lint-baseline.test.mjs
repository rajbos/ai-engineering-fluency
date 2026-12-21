#!/usr/bin/env node
/** Unit tests for check-lint-baseline.mjs. Run with: node --test scripts/check-lint-baseline.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import { summarise, findRegressions, parseArgs, baselinePathFor, resolveEslint, LINT_PACKAGES } from './check-lint-baseline.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const extRoot = path.join(repoRoot, 'vscode-extension');
const abs = rel => path.join(repoRoot, ...rel.split('/'));

test('summarise: splits errors from per-rule per-file warning counts', () => {
	const { errors, counts } = summarise([
		{ filePath: abs('src/a.ts'), messages: [
			{ severity: 1, ruleId: 'complexity', line: 1, column: 1, message: 'm' },
			{ severity: 1, ruleId: 'complexity', line: 2, column: 1, message: 'm' },
			{ severity: 2, ruleId: 'max-lines', line: 3, column: 1, message: 'too long' },
		] },
	]);
	assert.deepEqual(counts, { complexity: { 'src/a.ts': 2 } });
	assert.equal(errors.length, 1);
	assert.match(errors[0], /^src\/a\.ts:3:1 max-lines too long$/);
});

test('findRegressions: growth and new pairs fail, shrinkage passes', () => {
	const baseline = { complexity: { 'src/a.ts': 2 } };
	assert.deepEqual(findRegressions({ complexity: { 'src/a.ts': 1 } }, baseline), []);
	assert.deepEqual(findRegressions({ complexity: { 'src/a.ts': 2 } }, baseline), []);
	assert.equal(findRegressions({ complexity: { 'src/a.ts': 3 } }, baseline).length, 1);
	assert.equal(findRegressions({ complexity: { 'src/b.ts': 1 } }, baseline).length, 1);
	assert.equal(findRegressions({ 'max-depth': { 'src/a.ts': 1 } }, baseline).length, 1);
});

test('parseArgs: scope options', async t => {
	const cases = [
		{ name: 'defaults to the extension folder and src + ../src', argv: [],
			want: { cwd: extRoot, targets: ['src', '../src'], updating: false } },
		{ name: '--update-baseline alone keeps the default scope', argv: ['--update-baseline'],
			want: { cwd: extRoot, targets: ['src', '../src'], updating: true } },
		{ name: 'alternate --cwd is resolved against the process cwd', argv: ['--cwd', '../cli'],
			want: { cwd: path.resolve('../cli'), targets: ['src', '../src'], updating: false } },
		{ name: 'multiple --targets', argv: ['--targets', 'src', 'test', 'scripts'],
			want: { cwd: extRoot, targets: ['src', 'test', 'scripts'], updating: false } },
		{ name: 'host script shape: --cwd . --targets src', argv: ['--cwd', '.', '--targets', 'src'],
			want: { cwd: path.resolve('.'), targets: ['src'], updating: false } },
		{ name: '--update-baseline after --targets is a flag, not a target',
			argv: ['--cwd', '.', '--targets', 'src', '--update-baseline'],
			want: { cwd: path.resolve('.'), targets: ['src'], updating: true } },
		{ name: '--targets with no values falls back to the default scope', argv: ['--targets', '--update-baseline'],
			want: { cwd: extRoot, targets: ['src', '../src'], updating: true } },
	];
	for (const c of cases) {
		await t.test(c.name, () => assert.deepEqual(parseArgs(c.argv), c.want));
	}
});

test('baselinePathFor: each host reads and writes its own lint-baseline.json', () => {
	for (const host of ['vscode-extension', 'cli', 'sharing-server']) {
		const cwd = path.join(repoRoot, host);
		assert.equal(baselinePathFor(cwd), path.join(repoRoot, host, 'lint-baseline.json'));
	}
	// The path follows --cwd, so the CLI and server scripts never touch the extension's baseline.
	const cliOpts = parseArgs(['--cwd', path.join(repoRoot, 'cli'), '--targets', 'src', '--update-baseline']);
	assert.equal(baselinePathFor(cliOpts.cwd), path.join(repoRoot, 'cli', 'lint-baseline.json'));
	assert.equal(baselinePathFor(parseArgs([]).cwd), path.join(extRoot, 'lint-baseline.json'));
});

test('resolveEslint: finds the extension install, reports every missing package elsewhere', () => {
	const found = resolveEslint(extRoot);
	assert.deepEqual(found.missing, []);
	assert.ok(fs.existsSync(found.bin), `expected the ESLint CLI at ${found.bin}`);

	// A folder with no node_modules above it stands in for a host where only its own install ran.
	const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-no-eslint-'));
	try {
		assert.deepEqual(resolveEslint(empty), { bin: undefined, missing: LINT_PACKAGES });
	} finally {
		fs.rmSync(empty, { recursive: true, force: true });
	}
});
