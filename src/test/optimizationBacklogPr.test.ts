import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openBacklogPr, backlogBranchName, type CommandRunner } from '../optimizationBacklogPr';
import type { BacklogItem } from '../optimizationBacklog';

function setup(statusOutput = '', head = 'main') {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-pr-'));
	const file = path.join(root, '.github', 'skills', 'x', 'SKILL.md');
	const item: BacklogItem = {
		id: 'create-skill-abc', kind: 'create-skill', title: 'Create skill "x"', evidence: '3 sessions',
		apply: async () => ({ changes: [{ action: 'create', path: file, after: 'hi' }], notes: [] }),
	};
	const calls: string[][] = [];
	const run: CommandRunner = (cmd, args) => {
		calls.push([cmd, ...args]);
		if (args[0] === 'status') { return statusOutput; }
		if (args[0] === 'rev-parse') { return head; }
		if (cmd === 'gh') { return 'Creating pull request\nhttps://github.com/o/r/pull/7'; }
		return '';
	};
	return { root, file, item, calls, run };
}

test('opens a PR from a new branch, commits only touched paths, never merges', async () => {
	const { root, file, item, calls, run } = setup();
	try {
		const r = await openBacklogPr(item, root, run);
		assert.equal(r.branch, backlogBranchName(item));
		assert.equal(r.url, 'https://github.com/o/r/pull/7');
		assert.ok(fs.existsSync(file));
		const verbs = calls.map(c => c.slice(0, 2).join(' '));
		assert.deepEqual(verbs.filter(v => v.startsWith('git switch') || v.startsWith('git add') || v.startsWith('git push') || v.startsWith('gh')),
			['git switch', 'git add', 'git push', 'gh pr']);
		assert.deepEqual(calls.find(c => c[1] === 'add'), ['git', 'add', '--', path.join('.github', 'skills', 'x', 'SKILL.md')]);
		assert.ok(!calls.some(c => c.includes('merge')));
		assert.ok(calls.find(c => c[0] === 'gh')!.includes('main'));
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('refuses a dirty tree and a detached HEAD without touching anything', async () => {
	const dirty = setup(' M a.txt');
	const detached = setup('', 'HEAD');
	try {
		await assert.rejects(openBacklogPr(dirty.item, dirty.root, dirty.run), /uncommitted/);
		assert.ok(!dirty.calls.some(c => c[1] === 'switch'));
		await assert.rejects(openBacklogPr(detached.item, detached.root, detached.run), /Detached HEAD/);
		assert.ok(!fs.existsSync(detached.file));
	} finally { fs.rmSync(dirty.root, { recursive: true, force: true }); fs.rmSync(detached.root, { recursive: true, force: true }); }
});

test('an empty change set is an error, and a failed write returns to the base branch', async () => {
	const s = setup();
	try {
		const empty: BacklogItem = { ...s.item, apply: async () => ({ changes: [], notes: ['already exists'] }) };
		await assert.rejects(openBacklogPr(empty, s.root, s.run), /already exists/);
		const outside: BacklogItem = { ...s.item, apply: async () => ({ changes: [{ action: 'create', path: path.join(os.tmpdir(), 'elsewhere.txt'), after: 'x' }], notes: [] }) };
		await assert.rejects(openBacklogPr(outside, s.root, s.run), /Nothing was written/);
		assert.ok(s.calls.some(c => c[1] === 'branch' && c[2] === '-D'));
		assert.ok(!s.calls.some(c => c[1] === 'push'));
	} finally { fs.rmSync(s.root, { recursive: true, force: true }); }
});
