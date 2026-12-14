/**
 * CL-03 (docs/SECURITY-TESTING.md): script and Markdown injection into the action from
 * attacker-influenced data — session titles, editor names and ids in the CLI payload, API error
 * bodies and CLI stderr that reach the job log, task ids from the agents API, and the inputs.
 * Synthetic sentinels only; no network, no GitHub, no CLI run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMMENT_MARKER, buildCommentBody } from './commentTemplate.js';
import { commentText, escapeMarkdown, isValidCliVersion, toLogLine } from './sanitize.js';
import { isSafeTaskId } from './cloudAgent.js';

const here = dirname(fileURLToPath(import.meta.url));

const zero = { sessions: 0, tokens: 0, interactions: 0, costUsd: 0, copilotCredits: 0, corrections: 0 };
function bodyWith(item, extra = {}) {
	return buildCommentBody({
		local: zero, server: zero, cloudCredits: 0,
		items: [{ id: 'ref:x', sessions: [{}], tokens: 1000, editors: ['Claude Code'], ...item }],
		repository: 'acme/widget', prNumber: 12, windowDays: 30,
		cliPackage: '@rajbos/ai-engineering-fluency@0.8.1', updatedAt: '2026-12-13T00:00:00.000Z',
		...extra,
	});
}
/** The single work-item line of the rendered comment. */
function itemLine(body) {
	const lines = body.split('\n').filter((l) => l.startsWith('- **'));
	assert.equal(lines.length, 1, 'exactly one work-item line');
	return lines[0];
}

test('a title with line breaks cannot add lines, headings or fake sections to the comment', () => {
	const clean = bodyWith({ title: 'ok' });
	const body = bodyWith({ title: 'ok\n\n### INJECTED-HEADING\r\n| a | b |\u2028- [x] task' });
	assert.equal(body.split('\n').length, clean.split('\n').length, 'same number of lines as a plain title');
	assert.ok(!/^#+ INJECTED-HEADING/m.test(body));
	assert.match(itemLine(body), /INJECTED-HEADING/);
});

test('links, images, emphasis, code spans and HTML entities in a title render literally', () => {
	const line = itemLine(bodyWith({ title: '![p](https://e.example/t) [c](javascript:x) `c` *em* _u_ ~~s~~ &#64;x' }));
	assert.ok(!/(^|[^\\])\]\(/.test(line), 'no unescaped ]( link/image syntax');
	assert.ok(!/(^|[^\\])`/.test(line), 'no unescaped backtick');
	assert.ok(!line.includes('://'), 'bare URL cannot autolink');
	assert.ok(line.includes('&amp;#&#8203;64;'), 'entity smuggling is neutralized');
	assert.ok(line.includes('\\*em\\*') && line.includes('\\_u\\_') && line.includes('\\~\\~s\\~\\~'));
});

test('mentions, team mentions and issue references in a title do not ping or link', () => {
	const line = itemLine(bodyWith({ title: '@octocat @acme/security fixes #1 and GH-2 www.evil.example' }));
	assert.ok(!/@(?!&#8203;)/.test(line), 'every @ is followed by a zero-width entity');
	assert.ok(!/#(?!&#8203;|8203;)/.test(line), 'every # is followed by a zero-width entity');
	assert.ok(!/www\./i.test(line), 'www. cannot autolink');
});

test('a title cannot forge or duplicate the bot marker', () => {
	const body = bodyWith({ title: COMMENT_MARKER });
	assert.equal(body.split(COMMENT_MARKER).length - 1, 1, 'marker appears exactly once');
});

test('template placeholders in a title are not expanded', () => {
	const line = itemLine(bodyWith({ title: 'x {{repository}} {{updatedAt}}' }));
	assert.ok(!line.includes('acme/widget'), 'placeholder was not filled');
	assert.ok(line.includes('\\{\\{repository\\}\\}'));
});

test('the id fallback, editor names and numeric fields are escaped or coerced too', () => {
	const line = itemLine(bodyWith({
		title: '',
		id: '[id](https://evil.example)',
		editors: ['**Bold**\n# Editor', 42, null],
		corrections: '3\n### FROM-CORRECTIONS',
		costUsd: '9.99',
		sessions: 'not-an-array',
	}));
	assert.ok(line.includes('\\[id\\]\\(https:'), 'id fallback is escaped');
	assert.ok(line.includes('\\*\\*Bold\\*\\* #&#8203; Editor'), 'editor escaped and single-line');
	assert.ok(!line.includes('FROM-CORRECTIONS'), 'non-numeric corrections are dropped');
	assert.ok(!line.includes('9.99'), 'non-numeric cost is dropped');
	assert.match(line, /— 0 session\(s\)/);
});

test('the CLI package name cannot ping a team through the comment', () => {
	const body = bodyWith({ title: 'x' });
	assert.ok(!body.includes('@rajbos/'), 'team-mention syntax is broken');
	assert.ok(body.includes('@&#8203;rajbos/ai-engineering-fluency@&#8203;0.8.1'));
});

test('escapeMarkdown and commentText handle non-strings', () => {
	assert.equal(escapeMarkdown(undefined), '');
	assert.equal(commentText({ toString: () => '*x*' }), '');
});

test('toLogLine keeps echoed stderr / API bodies from starting a workflow command', () => {
	const out = toLogLine('boom\n::error::INJECTED\r\n::add-mask::x\u2028::stop-commands::t\n');
	assert.ok(!/[\r\n\u2028\u2029]/.test(out), 'single line');
	assert.equal(toLogLine('x'.repeat(900)).length, 500);
	assert.equal(toLogLine(undefined), '');
	const logged = `[pr-ai-cost] CLI exited with 1; stderr: ${out}`;
	assert.ok(logged.split('\n').every((l) => !l.startsWith('::')));
});

test('cli-version accepts versions and dist-tags only', () => {
	for (const ok of ['latest', 'next', '0.8.1', '1.0.0-beta.2', '1.0.0+build.5']) {
		assert.ok(isValidCliVersion(ok), ok);
	}
	for (const bad of ['', ' latest', 'latest --registry=https://evil.example', 'https://evil.example/x.tgz',
		'git+https://evil.example/x.git', 'file:../x', '../x', '1.0.0 || 2', '^1.0.0', '-y', 'a;b', 'a\nb', undefined]) {
		assert.ok(!isValidCliVersion(bad), String(bad));
	}
});

test('agents-API task ids must be plain ids before they enter a gh api path', () => {
	for (const ok of [1, 123456, 'abc-DEF_123']) { assert.ok(isSafeTaskId(ok), String(ok)); }
	for (const bad of [0, -1, 1.5, Number.NaN, '', '../../user', '1/../../x', '1?x=y', 'a b', null, undefined, {}]) {
		assert.ok(!isSafeTaskId(bad), String(bad));
	}
});

test('action.yml has no run: steps and interpolates no expression but the token default', () => {
	const yml = readFileSync(join(here, '..', 'action.yml'), 'utf8');
	assert.match(yml, /using: 'node20'/);
	assert.ok(!/^\s*(-\s*)?run:/m.test(yml), 'no shell steps that could interpolate event data');
	const expressions = yml.match(/\$\{\{[^}]*\}\}/g) ?? [];
	assert.deepEqual(expressions, ['${{ github.token }}']);
});

test('the action source never runs a shell: argument arrays only', () => {
	const sources = readdirSync(here).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
	for (const file of sources) {
		const src = readFileSync(join(here, file), 'utf8');
		assert.ok(!/\bshell\s*:/.test(src), `${file}: no shell option`);
		assert.ok(!/\bexec(Sync)?\s*\(/.test(src), `${file}: no exec/execSync (shell-parsed command strings)`);
		assert.ok(!/\beval\s*\(|new Function\s*\(/.test(src), `${file}: no eval`);
	}
});
