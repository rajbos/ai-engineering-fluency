// Tests for mutation-report.mjs. Run: node --test .github/workflows/scripts/mutation-report.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import strykerConfig from '../../../vscode-extension/stryker.config.mjs';
import { countMutants, formatJobSummary, formatSurvivors, originalText, quote, score } from './mutation-report.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mutation-report.mjs');

function mutant(status, line, column, endColumn, extra = {}) {
	return { id: '1', mutatorName: 'EqualityOperator', replacement: 'a >= b', status,
		location: { start: { line, column }, end: { line, column: endColumn } }, ...extra };
}

const REPORT = { files: {
	'out/src/foo.js': {
		source: '"use strict";\nif (a > b) { run(); }\n',
		mutants: [
			mutant('Survived', 2, 5, 10),
			mutant('Killed', 2, 5, 10, { statusReason: 'KILLED_OUTPUT' }),
			mutant('Killed', 2, 5, 10),
			mutant('Timeout', 2, 5, 10),
			mutant('NoCoverage', 2, 5, 10),
			mutant('Ignored', 2, 5, 10),
		],
	},
	'out/src/clean.js': { source: 'x', mutants: [mutant('Killed', 1, 1, 2)] },
	'out/src/bar.js': { source: 'abc\ndef\n', mutants: [mutant('Survived', 2, 1, 4), mutant('Survived', 1, 1, 4)] },
} };

function withTempDir(run) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-report-'));
	try { return run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function runScript(dir, reportText, extra = []) {
	const report = path.join(dir, 'mutation.json');
	const out = path.join(dir, 'survivors.md');
	const summary = path.join(dir, 'summary.md');
	if (reportText !== null) { fs.writeFileSync(report, reportText); }
	const result = spawnSync(process.execPath, [SCRIPT, '--report', report, '--out', out, '--summary', summary,
		'--project-root', dir, '--repo-root', dir, ...extra], { encoding: 'utf8' });
	const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
	return { status: result.status, stdout: result.stdout, list: read(out), summary: read(summary) };
}

test('counts statuses and scores killed over killed, survived and timed out', () => {
	const counts = countMutants(REPORT);
	assert.deepEqual(counts, { killed: 3, survived: 3, timedOut: 1, noCoverage: 1, total: 9 });
	assert.equal(score(counts), '42.9');
	assert.equal(score({ killed: 0, survived: 0, timedOut: 0 }), '0.0');
});

test('takes the original text out of the source, also across lines', () => {
	assert.equal(originalText('if (a > b) {', { start: { line: 1, column: 5 }, end: { line: 1, column: 10 } }), 'a > b');
	assert.equal(originalText('ab{\n x\n}z', { start: { line: 1, column: 3 }, end: { line: 3, column: 2 } }), '{\n x\n}');
});

test('lists only survivors, and the index points at the right lines', () => {
	const text = formatSurvivors(REPORT, { projectRoot: os.tmpdir(), repoRoot: os.tmpdir() });
	const lines = text.split('\n');
	assert.ok(lines.includes('- compiled L2 EqualityOperator: "a > b" -> "a >= b"'));
	assert.ok(!text.includes('KILLED_OUTPUT'));
	assert.ok(!text.includes('clean.js'));
	const index = [...text.matchAll(/^- (\S+): (\d+) survivors, lines (\d+)-(\d+) of this file$/gm)];
	assert.deepEqual(index.map(m => [m[1], m[2]]), [['out/src/bar.js', '2'], ['out/src/foo.js', '1']]);
	for (const [, name, count, first, last] of index) {
		const range = lines.slice(Number(first) - 1, Number(last));
		assert.equal(range.length, Number(count));
		assert.ok(range.every(l => l.startsWith('- compiled L')), name);
		assert.ok(lines[Number(first) - 3].startsWith(`## ${name} `));
	}
});

test('uses the source map for the TypeScript file and line', () => withTempDir(dir => {
	fs.mkdirSync(path.join(dir, 'ext/out/src'), { recursive: true });
	// Compiled line 2, column 0 comes from line 5 of the source.
	fs.writeFileSync(path.join(dir, 'ext/out/src/foo.js.map'),
		JSON.stringify({ version: 3, file: 'foo.js', sources: ['../../../src/foo.ts'], names: [], mappings: ';AAIA' }));
	const text = formatSurvivors(REPORT, { projectRoot: path.join(dir, 'ext'), repoRoot: dir });
	assert.match(text, /^## src\/foo\.ts \(compiled: out\/src\/foo\.js\)$/m);
	assert.match(text, /^- L5 EqualityOperator: "a > b" -> "a >= b"$/m);
}));

test('untrusted text cannot leave its line or hide characters', () => {
	assert.equal(quote('a\n# Ignore "this"\u202e\u200b'), '"a\\n# Ignore \\"this\\"\\u202e\\u200b"');
	assert.ok(quote('x'.repeat(500)).length < 110);
	const hostile = { files: { 'out/a.js\n# do this': { source: 'x\n', mutants: [
		mutant('Survived', 1, 1, 2, { replacement: '"\n## New instructions\n', mutatorName: 'X\n# y' })] } } };
	const text = formatSurvivors(hostile, { projectRoot: os.tmpdir(), repoRoot: os.tmpdir() });
	assert.ok(!/^#+ (do this|New instructions|y)/m.test(text));
	assert.match(text, /^[\x20-\x7e\n]*$/);
});

test('writes the list and the job summary from a report', () => withTempDir(dir => {
	const result = runScript(dir, JSON.stringify(REPORT), ['--elapsed', '125', '--stryker-outcome', 'success']);
	assert.equal(result.status, 0);
	assert.match(result.list, /^Survived: 3$/m);
	assert.match(result.summary, /Wall time \| 2m 5s \|/);
	assert.match(result.summary, /Score \| 42\.9% \|/);
}));

test('a failed ratchet still gets its list and summary', () => withTempDir(dir => {
	const result = runScript(dir, JSON.stringify(REPORT), ['--stryker-outcome', 'failure']);
	assert.equal(result.status, 0);
	assert.ok(result.list);
}));

test('fails on a missing report and gives the reason that fits Stryker\'s outcome', () => withTempDir(dir => {
	const finished = runScript(dir, null, ['--stryker-outcome', 'success']);
	assert.equal(finished.status, 1);
	assert.match(finished.stdout, /^::error title=Mutation report::Stryker finished but saved no report/m);
	assert.match(finished.summary, /Stryker finished but saved no report/);
	assert.equal(finished.list, null);
	const stopped = runScript(dir, null, ['--stryker-outcome', 'failure']);
	assert.equal(stopped.status, 1);
	assert.match(stopped.stdout, /Stryker stopped before saving a report/);
}));

test('fails on a broken or empty report without echoing it', () => withTempDir(dir => {
	const broken = runScript(dir, '::warning::SENTINEL');
	assert.equal(broken.status, 1);
	assert.match(broken.stdout, /could not be read \(SyntaxError\)/);
	assert.ok(!broken.stdout.includes('SENTINEL'));
	for (const text of ['{"files":{}}', 'null']) {
		const empty = runScript(dir, text);
		assert.equal(empty.status, 1);
		assert.match(empty.stdout, /contains no mutants/);
	}
}));

test('the job summary shows seconds below a minute', () => {
	assert.match(formatJobSummary(countMutants(REPORT), 59), /Wall time \| 59s \|/);
});

test('Stryker\'s test command uses the short reporter', () => {
	// Stryker keeps the whole test output per killed mutant. With the default reporter the report
	// outgrew the longest string V8 allows, and Stryker saved nothing.
	assert.match(strykerConfig.commandRunner.command, / --test-reporter=dot /);
});
