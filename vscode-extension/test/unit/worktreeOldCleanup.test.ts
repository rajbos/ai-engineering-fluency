/**
 * The cleanup of old worktrees deletes uncommitted work on request, so these tests run it with real
 * git in temporary repositories: what goes, and above all what must stay.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { WorktreeService, type WorktreeServiceHost } from '../../src/services/worktreeService';
import {
	collectSessionActivity,
	isAbandonedAgentLock,
	isSameOrInside,
	parseOldWorktreeDays,
	parseStatusPaths,
	parseWorktreeList,
	sessionUseOfWorktree,
} from '../../src/worktreeStaleCleanup';

const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_AGO = new Date(Date.now() - 60 * DAY_MS);
/** Above every real process id, so never running. */
const DEAD_PID = 2 ** 30 + 1;

const mock = (vscode as unknown as { __mock: { setNextPick(value: string): void; reset(): void } }).__mock;

function git(cwd: string, ...args: string[]): string {
	const date = LONG_AGO.toISOString();
	return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
		cwd, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
	});
}

/** Dates a folder and everything in it two months back. */
function makeOld(folder: string): void {
	for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
		const full = path.join(folder, entry.name);
		if (entry.isDirectory()) { makeOld(full); } else { fs.utimesSync(full, LONG_AGO, LONG_AGO); }
	}
	fs.utimesSync(folder, LONG_AGO, LONG_AGO);
}

interface Fixture {
	repo: string;
	claudeDir: string;
	/** Adds a worktree inside the repository, where Claude Code puts them. */
	add(name: string, ...options: string[]): string;
	/** Runs the cleanup, answering the confirmation with `pick`, and returns each worktree's result by name. */
	clean(worktrees: string[], pick?: string, days?: number): Promise<{ results: Record<string, { status: string; reason?: string }>; posted: Record<string, unknown>[] }>;
}

async function withRepository(fn: (f: Fixture) => Promise<void>): Promise<void> {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'old-worktrees-')));
	const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	const repo = path.join(dir, 'repo');
	const claudeDir = path.join(dir, 'claude');
	fs.mkdirSync(repo);
	fs.mkdirSync(claudeDir);
	Object.assign(process.env, { CLAUDE_CONFIG_DIR: claudeDir, HOME: dir, USERPROFILE: dir });
	try {
		git(repo, 'init', '-q', '-b', 'main');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
		git(repo, 'add', '.');
		git(repo, 'commit', '-q', '-m', 'first');
		await fn({
			repo,
			claudeDir,
			add: (name, ...options) => {
				const worktree = path.join(repo, '.claude', 'worktrees', name);
				git(repo, 'worktree', 'add', '-q', ...(options.length > 0 ? options : ['-b', name]), worktree);
				makeOld(worktree);
				return worktree;
			},
			clean: async (worktrees, pick = 'Delete All', days = 7) => {
				const posted: Record<string, unknown>[] = [];
				const host = {
					panels: { analysis: { viewColumn: 1, webview: { postMessage: async (m: Record<string, unknown>) => { posted.push(m); return true; } } } },
					diagnosticsPanel: { diagnosticsCachedFiles: [] },
					sessionDiscovery: { getCopilotSessionFiles: async () => [] },
					log: () => undefined,
				} as unknown as WorktreeServiceHost;
				mock.setNextPick(pick);
				await new WorktreeService(host).diagHandleCleanupOldWorktrees({ days, worktrees: worktrees.map(p => ({ path: p, branch: 'b', repoLabel: 'r' })) });
				const results = Object.fromEntries(posted.filter(m => m.command === 'cleanupWorktreeResult')
					.map(m => [path.basename(String(m.path)), { status: String(m.status), reason: m.reason as string | undefined }]));
				return { results, posted };
			},
		});
	} finally {
		mock.reset();
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
		}
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

test('"Delete All" removes old worktrees inside the repository, clean or not, and keeps their branches', async () => {
	await withRepository(async (f) => {
		const clean = f.add('clean');
		const dirty = f.add('dirty');
		fs.writeFileSync(path.join(dirty, 'a.txt'), 'changed\n');
		fs.writeFileSync(path.join(dirty, 'new.txt'), 'new\n');
		makeOld(dirty);

		const { results } = await f.clean([clean, dirty]);
		assert.deepEqual([results.clean, results.dirty].map(r => r.status), ['deleted', 'deleted'], JSON.stringify(results));
		assert.equal(fs.existsSync(clean) || fs.existsSync(dirty), false);
		assert.match(git(f.repo, 'branch', '--list'), /clean[\s\S]*dirty/);
	});
});

test('"Only Without Changes" keeps a worktree with uncommitted or untracked files', async () => {
	await withRepository(async (f) => {
		const clean = f.add('clean');
		const dirty = f.add('dirty');
		fs.writeFileSync(path.join(dirty, 'new.txt'), 'new\n');
		makeOld(dirty);

		const { results } = await f.clean([clean, dirty], 'Only Without Changes');
		assert.equal(results.clean.status, 'deleted');
		assert.deepEqual(results.dirty, { status: 'skipped', reason: 'Has uncommitted or untracked changes.' });
		assert.equal(fs.existsSync(path.join(dirty, 'new.txt')), true);
	});
});

test('nothing is deleted when the confirmation is dismissed or the age is not one the tab offers', async () => {
	await withRepository(async (f) => {
		const worktree = f.add('wt');
		for (const [pick, days] of [['Cancel', 7], ['Delete All', 0], ['Delete All', Number.NaN]] as const) {
			const { posted } = await f.clean([worktree], pick, days);
			assert.deepEqual(posted.map(m => m.command), ['cleanupDeclined'], `${pick} ${days}`);
		}
		assert.equal(fs.existsSync(worktree), true);
	});
});

test('a worktree that turns out to be in use is kept, whatever the webview says', async () => {
	await withRepository(async (f) => {
		// A file deep down does not change the date of the worktree's own folder.
		const edited = f.add('edited');
		fs.mkdirSync(path.join(edited, 'src', 'deep'), { recursive: true });
		fs.writeFileSync(path.join(edited, 'src', 'deep', 'x.ts'), 'x\n');
		makeOld(path.join(edited, 'src', 'deep'));
		fs.utimesSync(path.join(edited, 'src', 'deep', 'x.ts'), new Date(), new Date());
		for (const folder of [path.join(edited, 'src'), edited]) { fs.utimesSync(folder, LONG_AGO, LONG_AGO); }

		const transcript = f.add('transcript');
		const project = path.join(f.claudeDir, 'projects', transcript.replace(/[^A-Za-z0-9]/g, '-'));
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(path.join(project, 's.jsonl'), '{}\n');

		const { results } = await f.clean([edited, transcript]);
		for (const name of ['edited', 'transcript']) {
			assert.equal(results[name].status, 'skipped', name);
			assert.match(results[name].reason ?? '', /used in the last 7 days/, name);
		}
		assert.equal(fs.existsSync(edited) && fs.existsSync(transcript), true);
	});
});

test('a worktree with an open agent session is left out before the confirmation', async () => {
	await withRepository(async (f) => {
		const open = f.add('open');
		const crashed = f.add('crashed');
		const sessions = path.join(f.claudeDir, 'sessions');
		fs.mkdirSync(sessions);
		fs.writeFileSync(path.join(sessions, '1.json'), JSON.stringify({ pid: process.pid, cwd: path.join(open, 'src') }));
		fs.writeFileSync(path.join(sessions, '2.json'), JSON.stringify({ pid: DEAD_PID, cwd: crashed }));

		const { results } = await f.clean([open, crashed]);
		assert.deepEqual(Object.keys(results), ['crashed']);
		assert.equal(results.crashed.status, 'deleted');
		assert.equal(fs.existsSync(open), true);
	});
});

test('commits that are on no branch or remote are never deleted', async () => {
	await withRepository(async (f) => {
		const detached = f.add('detached', '--detach');
		git(detached, 'commit', '-q', '--allow-empty', '-m', 'only here');
		makeOld(detached);
		const { results } = await f.clean([detached]);
		assert.equal(results.detached.status, 'skipped');
		assert.match(results.detached.reason ?? '', /on no branch or remote/);
		assert.equal(fs.existsSync(detached), true);
	});
});

test('a lock left by a Claude agent that no longer runs is lifted, any other lock is respected', async () => {
	await withRepository(async (f) => {
		const reasons = { gone: `claude agent agent-1 (pid ${DEAD_PID})`, running: `claude agent agent-2 (pid ${process.pid})`, mine: 'on a USB disk' };
		const worktrees = Object.entries(reasons).map(([name, reason]) => {
			const worktree = f.add(name);
			git(f.repo, 'worktree', 'lock', '--reason', reason, worktree);
			return worktree;
		});
		const { results } = await f.clean(worktrees);
		assert.deepEqual(Object.entries(results).map(([name, r]) => `${name} ${r.status}`), ['gone deleted', 'running error', 'mine error']);
		assert.deepEqual(worktrees.map(w => fs.existsSync(w)), [false, true, true]);
	});
});

test('a worktree is kept while another worktree inside it is in use', async () => {
	await withRepository(async (f) => {
		const outer = f.add('outer');
		const inner = path.join(outer, '.claude', 'worktrees', 'inner');
		git(outer, 'worktree', 'add', '-q', '-b', 'inner', inner);
		makeOld(outer);
		fs.writeFileSync(path.join(inner, 'work.txt'), 'today\n');
		for (const folder of [path.join(outer, '.claude', 'worktrees'), path.join(outer, '.claude'), outer]) { fs.utimesSync(folder, LONG_AGO, LONG_AGO); }

		const { results } = await f.clean([outer]);
		assert.equal(results.outer.status, 'skipped');
		assert.match(results.outer.reason ?? '', /Another worktree inside it/);
		assert.equal(fs.existsSync(path.join(inner, 'work.txt')), true);
	});
});

test('Copilot sessions count when a process has them open or they were used recently', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sessions-'));
	try {
		const session = (id: string, files: Record<string, string>, old: boolean) => {
			fs.mkdirSync(path.join(dir, id));
			for (const [name, text] of Object.entries({ 'events.jsonl': '', ...files })) { fs.writeFileSync(path.join(dir, id, name), text); }
			if (old) { fs.utimesSync(path.join(dir, id, 'events.jsonl'), LONG_AGO, LONG_AGO); }
		};
		session('open', { 'workspace.yaml': 'id: open\ncwd: /wt/open\n', 'inuse.1.lock': '' }, true);
		session('recent', { 'workspace.yaml': 'cwd: "/wt/recent"\r\nbranch: x\r\n', 'inuse.2.lock': '' }, false);
		session('old', { 'workspace.yaml': 'cwd: /wt/old\n', 'inuse.2.lock': '' }, true);
		session('no-folder', {}, false);
		const cutoff = Date.now() - 7 * DAY_MS;
		const found = await collectSessionActivity(cutoff, { claudeDir: path.join(dir, 'none'), copilotSessionStateDir: dir, isAlive: pid => pid === 1 });
		assert.deepEqual(['open', 'recent', 'old'].map(name => sessionUseOfWorktree(`/wt/${name}`, found, cutoff)), ['open', 'recent', undefined]);
		assert.equal(found.length, 2);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('the helpers read git output and paths exactly', () => {
	assert.deepEqual([7, 90, 1, '7', undefined].map(parseOldWorktreeDays), [7, 90, undefined, undefined, undefined]);
	assert.equal(isSameOrInside('/wt/a/src', '/wt/a'), true);
	assert.equal(isSameOrInside('/wt/a/', '/wt/a'), true);
	assert.equal(isSameOrInside('/wt/ab', '/wt/a'), false);
	const oid = '0'.repeat(40);
	assert.deepEqual(parseStatusPaths([
		`1 .M N... 100644 100644 100644 ${oid} ${oid} src/with space.ts`,
		`2 R. N... 100644 100644 100644 ${oid} ${oid} R100 new.ts`, '1 original.ts',
		`u UU N... 100644 100644 100644 100644 ${oid} ${oid} ${oid} both.ts`,
		'? notes.md', '',
	].join('\0')), ['src/with space.ts', 'new.ts', 'both.ts', 'notes.md']);
	assert.deepEqual(parseWorktreeList('worktree C:/r\nHEAD 1\nbranch refs/heads/main\n\nworktree C:/r/w\nHEAD 2\ndetached\nlocked why\n\nworktree C:/r/x\nlocked\n'),
		[{ path: 'C:/r' }, { path: 'C:/r/w', lockReason: 'why' }, { path: 'C:/r/x', lockReason: '' }]);
	assert.equal(isAbandonedAgentLock('claude agent a-1 (pid 5)', () => false), true);
	assert.equal(isAbandonedAgentLock('claude agent a-1 (pid 5)', () => true), false);
	assert.equal(isAbandonedAgentLock('backup job (pid 5)', () => false), false);
});
