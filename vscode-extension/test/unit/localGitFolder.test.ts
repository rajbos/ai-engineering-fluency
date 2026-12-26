/**
 * PA-02 / CWE-73 and CWE-426 for the extension's folder scans: a folder taken from a session log
 * must not reach the filesystem or `git` when it names a network share or device path, directly or
 * through a `.git` pointer, and `git` itself is never looked up in the scanned folder.
 *
 * `process.platform` is overridden so the Windows path rules also run on Linux CI. Hosts are
 * synthetic `.invalid` names and every fs / execFile call is spied on: nothing is ever contacted.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { trustedExecutable } from '../../../src/utils/trustedExecutable';
import { scanCustomizationFilesForWorkspace } from '../../src/analysis/workspaceCustomizationScan';
import { discoverGitHubRepos } from '../../src/githubPrService';
import { isLocalGitFolder } from '../../src/localGitFolder';
import { RepoHygieneService, type RepoHygieneServiceHost } from '../../src/services/repoHygieneService';
import { UsageStatsService } from '../../src/services/usageStatsService';
import { WorktreeService, type WorktreeServiceHost } from '../../src/services/worktreeService';

const HOST = 'cwe73-share.invalid';
/** Every spelling of a network or device path, all naming {@link HOST}. */
const NETWORK_PATHS = [
	`\\\\${HOST}\\share\\repo`,
	`//${HOST}/share/repo`,
	`\\/${HOST}\\share/repo`,
	`/\\${HOST}/share\\repo`,
	`\\\\?\\UNC\\${HOST}\\share\\repo`,
	`//?/unc/${HOST}/share/repo`,
	`\\\\.\\UNC\\${HOST}\\share\\repo`,
	`\\\\?\\GLOBALROOT\\Device\\Mup\\${HOST}\\share\\repo`,
];

type Restore = () => void;

function overridePlatform(platform: NodeJS.Platform): Restore {
	const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
	Object.defineProperty(process, 'platform', { ...original, value: platform });
	return () => Object.defineProperty(process, 'platform', original);
}

/**
 * Records every fs call on a path naming the fake host and fails it like a missing file. Each of
 * `links` acts as a symlink into the share: reading the link itself is fine, and any call that
 * would follow it (on the link, or on something below it) is recorded.
 */
function spyOnShareAccess(links: string[] = []): { hits: string[]; restore: Restore } {
	// The real module object: `import * as fs` gives a getter-only copy under this compiler setup.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const rawFs = require('fs') as typeof fs;
	const hits: string[] = [];
	const undo: Restore[] = [];
	const wrap = (obj: Record<string, unknown>, key: string, isAsync: boolean) => {
		const original = obj[key] as (...args: unknown[]) => unknown;
		undo.push(() => { obj[key] = original; });
		obj[key] = Object.assign(function (this: unknown, ...args: unknown[]) {
			const target = args[0];
			if (typeof target !== 'string') { return original.apply(this, args); }
			if (links.includes(target) && key === 'lstatSync') { return { isSymbolicLink: () => true }; }
			if (links.includes(target) && key === 'readlinkSync') { return NETWORK_PATHS[0]; }
			if (links.includes(target) && key === 'lstat') { return Promise.resolve({ isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false }); }
			if (links.includes(target) && key === 'readlink') { return Promise.resolve(NETWORK_PATHS[0]); }
			if (!target.includes(HOST) && !links.some(link => target === link || target.startsWith(link + path.sep))) { return original.apply(this, args); }
			hits.push(`${key}(${target})`);
			const error = Object.assign(new Error('ENOENT (spy)'), { code: 'ENOENT' });
			if (isAsync) { return Promise.reject(error); }
			if (key === 'existsSync') { return false; }
			throw error;
		}, original);
	};
	for (const key of ['stat', 'lstat', 'access', 'open', 'readFile', 'readdir', 'readlink', 'realpath']) {
		wrap(rawFs.promises as unknown as Record<string, unknown>, key, true);
	}
	// The real module's own `realpathSync.native`: the wrapper above only carries a copy of it.
	const realpathSync = rawFs.realpathSync as unknown as Record<string, unknown>;
	wrap(realpathSync, 'native', false);
	for (const key of ['statSync', 'lstatSync', 'readlinkSync', 'existsSync', 'readFileSync', 'readdirSync', 'realpathSync']) {
		wrap(rawFs as unknown as Record<string, unknown>, key, false);
	}
	return { hits, restore: () => undo.reverse().forEach(run => run()) };
}

/** Replaces `child_process.execFile` with a recorder that answers every call with `stdout`. */
function stubExecFile(stdout = ''): { calls: { command: string; cwd: string }[]; restore: Restore } {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const cp = require('child_process') as Record<string, unknown>;
	const original = cp.execFile;
	const calls: { command: string; cwd: string }[] = [];
	const originalSync = cp.execFileSync;
	cp.execFileSync = (command: string, _args: string[], options: { cwd: string }) => { calls.push({ command, cwd: options.cwd }); return stdout; };
	cp.execFile = (command: string, _args: string[], options: { cwd: string }, callback: (e: null, out: string, err: string) => void) => {
		calls.push({ command, cwd: options.cwd });
		setImmediate(() => callback(null, stdout, ''));
	};
	return { calls, restore: () => { cp.execFile = original; cp.execFileSync = originalSync; } };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-git-'));
	try { await run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function makeFolder(parent: string, name: string, pointer?: string): string {
	const dir = path.join(parent, name);
	fs.mkdirSync(dir, { recursive: true });
	if (pointer !== undefined) { fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${pointer}\n`); }
	return dir;
}

function makeService(initialState: Record<string, unknown>): { service: WorktreeService; state: Map<string, unknown>; posted: Record<string, unknown>[] } {
	const state = new Map(Object.entries(initialState));
	const posted: Record<string, unknown>[] = [];
	const host = {
		panels: { analysis: { viewColumn: 1, webview: { postMessage: async (m: Record<string, unknown>) => { posted.push(m); return true; } } } },
		diagnosticsPanel: { diagnosticsCachedFiles: [] },
		sessionDiscovery: { getDiagnosticCandidatePaths: () => [], getCopilotSessionFiles: async () => [] },
		context: { globalState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { state.set(key, value); } } },
		notifyBudget: { tryClaim: async () => false },
		runWithConcurrency: async (files: string[], fn: (file: string, index: number) => Promise<unknown>) => Promise.all(files.map(fn)),
		sleep: async () => undefined,
		log: () => undefined,
		warn: (message: string) => { throw new Error(message); },
	} as unknown as WorktreeServiceHost;
	return { service: new WorktreeService(host), state, posted };
}

const sessionsIn = (paths: string[]) => paths.map(workspacePath => ({ workspacePath })) as unknown as Parameters<WorktreeService['discoverAndSendWorktreeRoots']>[0];

test('isLocalGitFolder follows .git pointers: local ones pass, any path off this machine is refused untouched', async () => {
	await withTempDir(async (dir) => {
		const restorePlatform = overridePlatform('win32');
		const spy = spyOnShareAccess();
		try {
			const main = makeFolder(dir, 'main/.git/worktrees/wt');
			assert.equal(await isLocalGitFolder(makeFolder(dir, 'plain')), true);
			assert.equal(await isLocalGitFolder(makeFolder(dir, 'wt-absolute', main)), true);
			assert.equal(await isLocalGitFolder(makeFolder(dir, 'wt-relative', '../main/.git/worktrees/wt')), true);
			assert.equal(await isLocalGitFolder(path.join(dir, 'missing')), true);
			for (const [i, target] of NETWORK_PATHS.entries()) {
				assert.equal(await isLocalGitFolder(target), false, target);
				const linked = makeFolder(dir, `wt-${i}`, target);
				assert.equal(await isLocalGitFolder(linked), false, `pointer ${target}`);
				assert.equal(await isLocalGitFolder(makeFolder(linked, 'src/deep')), false, `below pointer ${target}`);
			}
		} finally {
			spy.restore();
			restorePlatform();
		}
		assert.deepEqual(spy.hits, []);
	});
});

test('worktree root discovery keeps local session folders and never touches a network one (CWE-73)', async () => {
	await withTempDir(async (dir) => {
		const local = makeFolder(dir, 'repo');
		const { service, state, posted } = makeService({ 'worktrees.scanRoots': [] });
		const restorePlatform = overridePlatform('win32');
		const spy = spyOnShareAccess();
		try {
			await service.discoverAndSendWorktreeRoots(sessionsIn([...NETWORK_PATHS, local, path.join(dir, 'missing')]));
		} finally {
			spy.restore();
			restorePlatform();
		}
		assert.deepEqual(spy.hits, []);
		assert.deepEqual(state.get('worktrees.scanRoots'), [local]);
		assert.deepEqual(posted, [{ command: 'worktreeRootsDiscovered', roots: [local] }]);
	});
});

test('worktree root discovery keeps POSIX folders', { skip: process.platform === 'win32' && 'needs POSIX paths' }, async () => {
	await withTempDir(async (dir) => {
		const { service, state } = makeService({});
		await service.discoverAndSendWorktreeRoots(sessionsIn([dir]));
		assert.deepEqual(state.get('worktrees.scanRoots'), [dir]);
	});
});

test('a long-path spelling of a local drive is still discovered', { skip: process.platform !== 'win32' && 'needs a Windows drive path' }, async () => {
	await withTempDir(async (dir) => {
		const { service, state } = makeService({});
		await service.discoverAndSendWorktreeRoots(sessionsIn([`\\\\?\\${dir}`]));
		assert.deepEqual(state.get('worktrees.scanRoots'), [dir]);
	});
});

test('scan roots typed or saved with the long-path prefix are scanned as plain drive paths', { skip: process.platform !== 'win32' && 'needs a Windows drive path' }, async () => {
	await withTempDir(async (dir) => {
		const wt = makeFolder(dir, 'wt', makeFolder(dir, 'main/.git/worktrees/wt'));
		const prefixed = `\\\\?\\${dir}`;
		const { service, state, posted } = makeService({ 'worktrees.scanRoots': [prefixed] });
		const git = stubExecFile();
		try {
			assert.deepEqual(service.buildInitialWorktreeRoots(), [dir]);
			await service.maybeStartBackgroundWorktreeScan();
			await service.discoverAndSendWorktreeRoots(sessionsIn([dir]));
			assert.deepEqual(state.get('worktrees.scanRoots'), [dir]);
			await service.diagHandleScanWorktrees({ rootPaths: [prefixed] });
		} finally {
			git.restore();
		}
		assert.deepEqual((state.get(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY) as { worktrees: { path: string }[] }).worktrees.map(w => w.path), [wt]);
		assert.deepEqual(state.get('worktrees.scanRoots'), [dir]);
		assert.deepEqual(posted.filter(m => m.command === 'worktreeScanRootSkipped'), []);
		assert.equal(posted.find(m => m.command === 'worktreeScanComplete')?.totalWorktrees, 1);
	});
});

test('a .git marker that became a link to a share after the walk is not opened', async () => {
	await withTempDir(async (dir) => {
		const marker = path.join(makeFolder(dir, 'wt'), '.git');
		const service = makeService({}).service as unknown as { resolveWorktreeRootFromMarker(marker: string, found: string[]): Promise<string | null> };
		await withShareLinks([marker], async () => {
			assert.equal(await service.resolveWorktreeRootFromMarker(marker, []), null);
		});
	});
});

test('both scans skip persisted network roots and worktrees whose .git points to one', async () => {
	await withTempDir(async (dir) => {
		const main = makeFolder(dir, 'main/.git/worktrees/good');
		const good = makeFolder(dir, 'good', main);
		for (const [i, target] of NETWORK_PATHS.entries()) { makeFolder(dir, `bad-${i}`, target); }
		const roots = [...NETWORK_PATHS, dir];
		const { service, state, posted } = makeService({ 'worktrees.scanRoots': roots });
		const restorePlatform = overridePlatform('win32');
		const spy = spyOnShareAccess();
		const git = stubExecFile();
		try {
			await service.maybeStartBackgroundWorktreeScan();
			await service.diagHandleScanWorktrees({ rootPaths: roots });
		} finally {
			git.restore();
			spy.restore();
			restorePlatform();
		}
		assert.deepEqual(spy.hits, []);
		const result = state.get(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY) as { worktrees: { path: string }[] };
		assert.deepEqual(result.worktrees.map(w => w.path), [good]);
		assert.deepEqual(posted.filter(m => m.command === 'worktreeScanRootSkipped').map(m => m.root), NETWORK_PATHS);
		assert.ok(git.calls.length > 0, 'git must run for the local worktree');
		assert.deepEqual([...new Set(git.calls.map(call => call.cwd))], [good]);
		// CWE-426: a bare `git` would be looked up in `cwd`, the scanned worktree, on Windows.
		for (const { command } of git.calls) {
			assert.ok(path.isAbsolute(command), `git started by a bare name: ${command}`);
			assert.ok(!command.startsWith(dir), `git resolved from the scanned folder: ${command}`);
		}
	});
});

test('the background scan completes when git is not on PATH, even with one in the worktree', async () => {
	await withTempDir(async (dir) => {
		const wt = makeFolder(dir, 'wt', makeFolder(dir, 'main/.git/worktrees/wt'));
		for (const name of ['git', 'git.exe']) { fs.writeFileSync(path.join(wt, name), '', { mode: 0o755 }); }
		const { service, state } = makeService({ 'worktrees.scanRoots': [dir] });
		const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
		const original = process.env[key];
		process.env[key] = ['.', ''].join(path.delimiter);
		try {
			await service.maybeStartBackgroundWorktreeScan();
		} finally {
			process.env[key] = original;
		}
		const result = state.get(WorktreeService.WORKTREE_BG_SCAN_RESULT_KEY) as { worktrees: { path: string; branch: string; pushed: string }[] };
		assert.deepEqual(result.worktrees.map(w => [w.path, w.branch, w.pushed]), [[wt, '?', '?']]);
	});
});

test('GitHub repo discovery and the customization scan leave network folders alone', async () => {
	await withTempDir(async (dir) => {
		const local = makeFolder(dir, 'repo');
		const linked = makeFolder(dir, 'linked', NETWORK_PATHS[0]);
		fs.mkdirSync(path.join(local, '.github'));
		fs.writeFileSync(path.join(local, '.github', 'copilot-instructions.md'), '# x\n');
		const restorePlatform = overridePlatform('win32');
		const spy = spyOnShareAccess();
		const git = stubExecFile('https://github.com/octo/repo.git\n');
		try {
			assert.deepEqual(await discoverGitHubRepos([...NETWORK_PATHS, linked, local]), [{ owner: 'octo', repo: 'repo' }]);
			for (const target of NETWORK_PATHS) {
				assert.deepEqual(await scanCustomizationFilesForWorkspace(target), [], target);
				assert.deepEqual(await scanCustomizationFilesForWorkspace(`${target}.code-workspace`), [], target);
			}
			assert.equal((await scanCustomizationFilesForWorkspace(local)).length, 1);
		} finally {
			git.restore();
			spy.restore();
			restorePlatform();
		}
		assert.deepEqual(git.calls.map(call => call.cwd), [local]);
		assert.deepEqual(spy.hits, []);
	});
});

/** Runs `body` under the Windows path rules with `links` acting as links into the share; nothing may follow them. */
async function withShareLinks(links: string[], body: (git: ReturnType<typeof stubExecFile>) => Promise<void>): Promise<void> {
	const restorePlatform = overridePlatform('win32');
	const spy = spyOnShareAccess(links);
	const git = stubExecFile();
	try { await body(git); } finally {
		git.restore();
		spy.restore();
		restorePlatform();
	}
	assert.deepEqual(spy.hits, []);
}

test('a .git that turns into a pointer after an earlier look at it is still judged by what is read', async () => {
	await withTempDir(async (dir) => {
		const swapped = makeFolder(dir, 'swapped', NETWORK_PATHS[0]);
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const promises = (require('fs') as typeof fs).promises as unknown as Record<string, unknown>;
		const original = promises.stat as (...args: unknown[]) => unknown;
		// A look by path sees a directory, as it would just before the swap.
		promises.stat = (target: string, ...rest: unknown[]) => original(target === path.join(swapped, '.git') ? dir : target, ...rest);
		const restorePlatform = overridePlatform('win32');
		try {
			assert.equal(await isLocalGitFolder(swapped), false);
		} finally {
			restorePlatform();
			promises.stat = original;
		}
	});
});

/** A folder `name` with a `.git` directory that git accepts, minus whatever `breakIt` does to it. */
function makeRepo(parent: string, name: string, breakIt: (gitDir: string) => void = () => undefined): string {
	const dir = path.join(parent, name);
	const gitDir = path.join(dir, '.git');
	for (const sub of ['objects', 'refs']) { fs.mkdirSync(path.join(gitDir, sub), { recursive: true }); }
	fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
	breakIt(gitDir);
	return dir;
}

/** Repositories git settles on, so nothing above them matters. */
function makeUsableRepos(outer: string): string[] {
	const pointed = makeRepo(outer, 'pointed-main');
	return [
		makeRepo(outer, 'valid'),
		makeFolder(makeRepo(outer, 'valid-deep'), 'src/deep'),
		makeRepo(outer, 'detached', g => fs.writeFileSync(path.join(g, 'HEAD'), `${'a1'.repeat(20)}\n`)),
		makeFolder(outer, 'worktree', path.join(pointed, '.git')),
		path.join(makeRepo(outer, 'bare-like'), '.git'),
	];
}

/** A `HEAD` that links to a valid one. Git looks at the link itself. Empty where links need privileges. */
function linkedHeadRepo(outer: string): string[] {
	const repo = makeRepo(outer, 'linked-head');
	const head = path.join(repo, '.git', 'HEAD');
	fs.renameSync(head, path.join(repo, 'local-head'));
	try {
		fs.symlinkSync('../local-head', head, 'file');
	} catch (e) {
		if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') { return []; }
		throw e;
	}
	return [repo];
}

/** `.git` directories git skips, so that its search goes on to the parent. */
function makeUnusableRepos(outer: string): string[] {
	return [
		makeFolder(outer, 'no-git'),
		makeRepo(outer, 'no-head', g => fs.rmSync(path.join(g, 'HEAD'))),
		makeRepo(outer, 'junk-head', g => fs.writeFileSync(path.join(g, 'HEAD'), 'junk\n')),
		...linkedHeadRepo(outer),
		makeRepo(outer, 'no-objects', g => fs.rmdirSync(path.join(g, 'objects'))),
		makeRepo(outer, 'no-refs', g => fs.rmdirSync(path.join(g, 'refs'))),
		makeRepo(outer, 'commondir', g => fs.writeFileSync(path.join(g, 'commondir'), '../nowhere\n')),
	];
}

test('a repository inside a folder whose .git points to a share is allowed, unless git would search past it', async () => {
	await withTempDir(async (dir) => {
		const outer = makeFolder(dir, 'outer', NETWORK_PATHS[0]);
		await withShareLinks([], async () => {
			for (const folder of makeUsableRepos(outer)) { assert.equal(await isLocalGitFolder(folder), true, folder); }
			for (const folder of makeUnusableRepos(outer)) { assert.equal(await isLocalGitFolder(folder), false, folder); }
			// The nearest .git is still judged itself.
			assert.equal(await isLocalGitFolder(makeFolder(makeRepo(dir, 'clean-outer'), 'inner', NETWORK_PATHS[0])), false);
		});
	});
});

test('a pointer is judged whole: long multibyte paths are followed to their end, unreadable ones refused', async () => {
	await withTempDir(async (dir) => {
		// Over 8192 bytes but under 4096 characters: cut short, it would name some missing local folder.
		const target = path.join(dir, ...Array(35).fill('\u6f22'.repeat(80)), 'link');
		assert.ok(target.length < 4096 && Buffer.byteLength(target) > 8192);
		const local = makeFolder(dir, 'long-local', target);
		const evil = [makeFolder(dir, 'long', target)];
		const write = (name: string, content: string | Buffer) => {
			evil.push(makeFolder(dir, name, 'x'));
			fs.writeFileSync(path.join(evil.at(-1)!, '.git'), content);
		};
		write('oversized', `gitdir: ${path.join(dir, 'x')}${'\n'.repeat(20_000)}`);
		write('not-utf8', Buffer.concat([Buffer.from(`gitdir: ${path.join(dir, 'x')}`), Buffer.from([0xff, 0x0a])]));
		assert.equal(await isLocalGitFolder(local), true, 'the same long path is fine when it is not a link');
		// Under Windows path rules the target is looked up as `\\tmp\\...` on Linux.
		await withShareLinks([target, path.win32.resolve(target)], async () => {
			for (const folder of evil) { assert.equal(await isLocalGitFolder(folder), false, folder); }
		});
	});
});

test('a pointer is read as git reads it: nothing trimmed or cut but the closing line breaks', async () => {
	await withTempDir(async (dir) => {
		// Each names a link into the share; without its tail, a missing local folder.
		const targets = ['\u00a0', '\u2028x'].map(tail => path.join(dir, `main${tail}`));
		await withShareLinks(targets.flatMap(t => [t, path.win32.resolve(t)]), async () => {
			for (const [i, target] of targets.entries()) { assert.equal(await isLocalGitFolder(makeFolder(dir, `wt-${i}`, target)), false, JSON.stringify(target)); }
		});
	});
});

test('an oversized HEAD, or a ref beyond the bytes git reads, does not end the search', async () => {
	await withTempDir(async (dir) => {
		const outer = makeFolder(dir, 'outer', NETWORK_PATHS[0]);
		const withHead = (name: string, head: string) => makeRepo(outer, name, g => fs.writeFileSync(path.join(g, 'HEAD'), head));
		await withShareLinks([], async () => {
			assert.equal(await isLocalGitFolder(withHead('long-branch', `ref: refs/heads/${'b'.repeat(300)}\n`)), true);
			assert.equal(await isLocalGitFolder(withHead('late-ref', `ref:${' '.repeat(260)}refs/heads/main\n`)), false);
			assert.equal(await isLocalGitFolder(withHead('huge', `ref: refs/heads/main\n${'x'.repeat(20_000)}`)), false);
		});
	});
});

test('the installed git stops, or searches on, exactly where the check above assumes', () => {
	return withTempDir(async (dir) => {
		const outer = makeRepo(dir, 'outer');
		const env = { ...process.env, GIT_CEILING_DIRECTORIES: dir };
		for (const key of Object.keys(env)) { if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY)$/i.test(key)) { delete (env as Record<string, unknown>)[key]; } }
		const found = (cwd: string) => fs.realpathSync.native(execFileSync(trustedExecutable('git'), ['rev-parse', '--absolute-git-dir'], { cwd, env, encoding: 'utf8' }).trim());
		const outerGit = fs.realpathSync.native(path.join(outer, '.git'));
		for (const folder of makeUsableRepos(outer)) { assert.notEqual(found(folder), outerGit, folder); }
		for (const folder of makeUnusableRepos(outer)) { assert.equal(found(folder), outerGit, folder); }
		// A .git file ends the search even when it is useless: git fails instead of using the parent.
		for (const text of ['junk\n', 'gitdir: ../nowhere\n']) {
			const folder = makeFolder(outer, 'bad-file');
			fs.writeFileSync(path.join(folder, '.git'), text);
			// The exit status, not the message: git's wording differs per version.
			assert.throws(() => found(folder), (e: { status?: unknown }) => typeof e.status === 'number' && e.status !== 0, text);
		}
	});
});

test('a FIFO named .git does not hang the check', { skip: process.platform === 'win32' && 'needs mkfifo', timeout: 10_000 }, async () => {
	await withTempDir(async (dir) => {
		execFileSync('mkfifo', [path.join(dir, '.git')]);
		assert.equal(await isLocalGitFolder(dir), true);
	});
});

test('a link to a local folder is judged by the .git above the folder it leads to', async () => {
	await withTempDir(async (dir) => {
		const outside = makeFolder(makeFolder(dir, 'repo', NETWORK_PATHS[0]), 'src');
		const inside = makeFolder(dir, 'plain/src');
		// A junction needs no privileges on Windows; elsewhere the type is ignored.
		fs.symlinkSync(outside, path.join(dir, 'to-outside'), 'junction');
		fs.symlinkSync(inside, path.join(dir, 'to-inside'), 'junction');
		const restorePlatform = overridePlatform('win32');
		try {
			assert.equal(await isLocalGitFolder(path.join(dir, 'to-outside')), false);
			assert.equal(await isLocalGitFolder(path.join(dir, 'to-inside')), true);
		} finally {
			restorePlatform();
		}
	});
});

test('the customization scan does not follow a workspace, workspace file or member folder that links to a share', async () => {
	await withTempDir(async (dir) => {
		const link = path.join(dir, 'link');
		const linkedFile = path.join(dir, 'linked.code-workspace');
		const multiRoot = path.join(dir, 'team.code-workspace');
		fs.writeFileSync(path.join(makeFolder(dir, 'repo/.github'), 'copilot-instructions.md'), '# x\n');
		fs.writeFileSync(multiRoot, JSON.stringify({ folders: [{ path: 'link' }, { path: 'repo' }] }));
		await withShareLinks([link, linkedFile], async () => {
			assert.deepEqual(await scanCustomizationFilesForWorkspace(link), []);
			assert.deepEqual(await scanCustomizationFilesForWorkspace(linkedFile), []);
			assert.equal((await scanCustomizationFilesForWorkspace(multiRoot)).length, 1);
		});
	});
});

test('the skill description lookup skips a workspace that links to a share', async () => {
	await withTempDir(async (dir) => {
		const link = path.join(dir, 'link');
		const local = makeFolder(dir, 'repo');
		for (const name of ['one', 'two']) {
			fs.writeFileSync(path.join(makeFolder(local, `.github/skills/${name}`), 'SKILL.md'), `---\nname: ${name}\ndescription: Skill ${name}\n---\n`);
		}
		const workspaces = new Set([link, local]);
		const service = {
			host: { stats: { usage: undefined } },
			_skillCallsByEditorAccum: new Map([['one', new Map()], ['two', new Map()], ['gone', new Map()]]),
			_skillWorkspacePathsAccum: new Map([['one', workspaces], ['two', workspaces], ['gone', new Set([link])]]),
		} as unknown as UsageStatsService;
		await withShareLinks([link], async () => {
			assert.deepEqual(await UsageStatsService.prototype._buildSkillDescriptions.call(service), { one: 'Skill one', two: 'Skill two' });
		});
	});
});

test('the hygiene analysis checks the open workspace when the message names no folder', async () => {
	await withTempDir(async (dir) => {
		const link = path.join(dir, 'link');
		const pointer = makeFolder(dir, 'pointer', NETWORK_PATHS[0]);
		const local = makeFolder(dir, 'repo');
		const posted: { command: string; error?: string }[] = [];
		const service = new RepoHygieneService({
			panels: { analysis: { webview: { postMessage: async (m: { command: string }) => { posted.push(m); return true; } } } },
			usageStats: { _lastCustomizationMatrix: undefined },
			log: () => undefined, warn: () => undefined, error: () => undefined,
		} as unknown as RepoHygieneServiceHost);
		const mock = (vscode as unknown as { __mock: { setWorkspaceFolders(folders: { fsPath: string }[]): void; reset(): void } }).__mock;
		try {
			await withShareLinks([link], async (git) => {
				for (const folder of [NETWORK_PATHS[0], link, pointer]) {
					mock.setWorkspaceFolders([{ fsPath: folder }]);
					await service.handleAnalyseRepository();
					assert.match(posted.at(-1)?.error ?? '', /not on this machine/, folder);
				}
				assert.equal(git.calls.length, 0);
				mock.setWorkspaceFolders([{ fsPath: local }]);
				await service.handleAnalyseRepository();
				assert.deepEqual([...new Set(git.calls.map(call => call.cwd))], [local], 'a local workspace is still analysed');
			});
		} finally {
			mock.reset();
		}
	});
});

test('the cleanup report and "open in editor" do not follow a worktree that links to a share', async () => {
	await withTempDir(async (dir) => {
		const link = path.join(dir, 'link');
		const { service, posted } = makeService({});
		const mock = (vscode as unknown as { __mock: { setNextPick(value: string): void; reset(): void } }).__mock;
		try {
			await withShareLinks([link], async (git) => {
				mock.setNextPick('Clean Up');
				await service.diagHandleCleanupPushedWorktrees({ worktrees: [{ path: link, branch: 'b', repoLabel: 'r', pushed: 'yes' }] });
				await service.diagHandleOpenWorktreeInEditor({ path: link });
				assert.deepEqual(git.calls, []);
			});
		} finally {
			mock.reset();
		}
		assert.equal(posted.find(m => m.command === 'cleanupWorktreeResult')?.status, 'error');
	});
});
