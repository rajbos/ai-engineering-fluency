/**
 * PA-02 (docs/SECURITY-TESTING.md): paths read from session logs — a session's `cwd`, the file
 * paths in its tool calls — must not let a crafted log climb out of a workspace with `..`, and the
 * disk probes that start from such a folder must surface no more than they mean to, also through
 * a symlink. Temp folders and synthetic sentinels only.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { buildRepoHeatmapViewData, toRepoRelativePath } from '../repoHeatmapViewBuilder';
import { readWorkspaceGitInfo } from '../workspaceGroupingProbes';

const SENTINEL = 'PA02-SENTINEL-do-not-surface';

function withTempDir(run: (dir: string) => Promise<void>): () => Promise<void> {
	return async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa02-'));
		try { await run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
	};
}

/** Creates a directory symlink, or returns false where this process may not (Windows without the right). */
function trySymlinkDir(target: string, link: string): boolean {
	try { fs.symlinkSync(target, link, 'junction'); return true; } catch { return false; }
}

// ── Repository heatmap: log-derived file paths and workspace roots ──────────────────────────

test('toRepoRelativePath: a ".." segment cannot pass a file outside the root off as a repository file', () => {
	const root = 'C:\\code\\repo';
	assert.equal(toRepoRelativePath('C:/code/repo/../other/secret.txt', root), undefined);
	assert.equal(toRepoRelativePath('C:\\code\\repo\\..\\repo-evil\\x.ts', root), undefined);
	assert.equal(toRepoRelativePath('C:/code/repo/src/../../../Windows/win.ini', root), undefined);
	assert.equal(toRepoRelativePath('/home/u/repo/../../../etc/passwd', '/home/u/repo'), undefined);
	assert.equal(toRepoRelativePath('C:/code/repo/..', root), undefined);
	// A drive root reached through ".." stays absolute (not the relative name "C:").
	assert.equal(toRepoRelativePath('C:/a/..', root), undefined);
});

test('toRepoRelativePath: relative log paths that climb out are refused wherever the ".." sits', () => {
	assert.equal(toRepoRelativePath('../outside.txt', '/w'), undefined);
	assert.equal(toRepoRelativePath('src/../../outside.txt', '/w'), undefined);
	assert.equal(toRepoRelativePath('a/b/../../../outside.txt', '/w'), undefined);
	assert.equal(toRepoRelativePath('src/..', '/w'), undefined);
	assert.equal(toRepoRelativePath('..\\..\\outside.txt', '/w'), undefined);
});

test('toRepoRelativePath: dot segments that stay inside still resolve to the canonical file', () => {
	assert.equal(toRepoRelativePath('C:/code/repo/src/../lib/./a.ts', 'C:\\code\\repo'), 'lib/a.ts');
	assert.equal(toRepoRelativePath('./src/./b.ts', '/w'), 'src/b.ts');
	assert.equal(toRepoRelativePath('src//c.ts', '/w'), 'src/c.ts');
	// The root comes from the log too: it is resolved the same way.
	assert.equal(toRepoRelativePath('/home/u/repo/a.ts', '/home/u/tmp/../repo'), 'a.ts');
	assert.equal(toRepoRelativePath('/home/u/repo/a.ts', '/home/u/repo/sub/..'), 'a.ts');
});

test('heatmap: a touch that climbs out of the workspace is counted as outside and never shown', () => {
	const data = buildRepoHeatmapViewData([{
		repository: 'https://example.invalid/acme/widget.git',
		workspaceFolderPath: 'C:\\code\\widget',
		fallbackDayKey: '2026-12-01',
		touches: [
			{ path: 'C:/code/widget/src/ok.ts', kind: 'read' },
			{ path: `C:/code/widget/../${SENTINEL}/secret.txt`, kind: 'edited' },
			{ path: `src/../../${SENTINEL}.txt`, kind: 'read' },
		],
	}], new Date('2026-12-02T12:00:00Z'));
	assert.equal(data.outsideRepoTouches, 2);
	assert.deepEqual(data.repos.flatMap(r => r.files.map(f => f.path)), ['src/ok.ts']);
	assert.ok(!JSON.stringify(data).includes(SENTINEL));
});

// ── Workspace git probe: starts from a log-derived folder ──────────────────────────────────

test('readWorkspaceGitInfo: a .git pointer that climbs out but not into a worktrees folder is ignored', withTempDir(async (dir) => {
	const outside = path.join(dir, 'outside');
	fs.mkdirSync(path.join(outside, 'x'), { recursive: true });
	fs.writeFileSync(path.join(outside, 'config'), `[remote "origin"]\n\turl = https://example.invalid/${SENTINEL}.git\n`);
	const ws = path.join(dir, 'ws');
	fs.mkdirSync(ws);
	fs.writeFileSync(path.join(ws, '.git'), 'gitdir: ../outside/x\n');
	assert.equal(await readWorkspaceGitInfo(ws), undefined);
}));

test('readWorkspaceGitInfo: whatever config a pointer reaches, only the remote URL and checkout folder come back', withTempDir(async (dir) => {
	const main = path.join(dir, 'elsewhere', '.git');
	fs.mkdirSync(path.join(main, 'worktrees', 'wt'), { recursive: true });
	fs.writeFileSync(path.join(main, 'config'), [
		'[remote "origin"]', '\turl = https://example.invalid/acme/widget.git',
		'[credential]', `\thelper = store --file ${SENTINEL}`,
		'[http]', `\textraheader = AUTHORIZATION: bearer ${SENTINEL}`, '',
	].join('\n'));
	const ws = path.join(dir, 'ws');
	fs.mkdirSync(ws);
	fs.writeFileSync(path.join(ws, '.git'), `gitdir: ${path.relative(ws, path.join(main, 'worktrees', 'wt'))}\n`);

	const info = await readWorkspaceGitInfo(ws);
	assert.deepEqual(Object.keys(info ?? {}).sort(), ['mainWorktreePath', 'remote']);
	assert.equal(info?.remote, 'https://example.invalid/acme/widget.git');
	assert.equal(info?.mainWorktreePath, path.dirname(main));
	assert.ok(!JSON.stringify(info).includes(SENTINEL));
}));

test('readWorkspaceGitInfo: a .git symlinked out of the workspace yields only the remote', withTempDir(async (dir) => {
	const target = path.join(dir, 'outside-git');
	fs.mkdirSync(target);
	fs.writeFileSync(path.join(target, 'config'), `[remote "origin"]\n\turl = https://example.invalid/acme/widget.git\n[user]\n\tname = ${SENTINEL}\n`);
	const ws = path.join(dir, 'ws');
	fs.mkdirSync(ws);
	if (!trySymlinkDir(target, path.join(ws, '.git'))) { return; }
	const info = await readWorkspaceGitInfo(ws);
	assert.deepEqual(info, { remote: 'https://example.invalid/acme/widget.git' });
}));

test('readWorkspaceGitInfo: traversal, missing and NUL-containing folders from a log read nothing and do not throw', withTempDir(async (dir) => {
	assert.equal(await readWorkspaceGitInfo(path.join(dir, 'a', '..', '..', 'no-such-folder-pa02')), undefined);
	assert.equal(await readWorkspaceGitInfo(path.join(dir, 'missing')), undefined);
	assert.equal(await readWorkspaceGitInfo(`${dir}\0/x`), undefined);
}));
