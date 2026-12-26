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
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { scanCustomizationFilesForWorkspace } from '../../src/analysis/workspaceCustomizationScan';
import { discoverGitHubRepos } from '../../src/githubPrService';
import { isLocalGitFolder } from '../../src/localGitFolder';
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

/** Records every fs call on a path naming the fake host and fails it like a missing file. */
function spyOnShareAccess(): { hits: string[]; restore: Restore } {
	// The real module object: `import * as fs` gives a getter-only copy under this compiler setup.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const rawFs = require('fs') as typeof fs;
	const hits: string[] = [];
	const undo: Restore[] = [];
	const wrap = (obj: Record<string, unknown>, key: string, isAsync: boolean) => {
		const original = obj[key] as (...args: unknown[]) => unknown;
		undo.push(() => { obj[key] = original; });
		obj[key] = Object.assign(function (this: unknown, ...args: unknown[]) {
			if (typeof args[0] !== 'string' || !args[0].includes(HOST)) { return original.apply(this, args); }
			hits.push(`${key}(${args[0]})`);
			const error = Object.assign(new Error('ENOENT (spy)'), { code: 'ENOENT' });
			if (isAsync) { return Promise.reject(error); }
			if (key === 'existsSync') { return false; }
			throw error;
		}, original);
	};
	for (const key of ['stat', 'lstat', 'access', 'open', 'readFile', 'readdir', 'readlink', 'realpath']) {
		wrap(rawFs.promises as unknown as Record<string, unknown>, key, true);
	}
	for (const key of ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'readdirSync', 'realpathSync']) {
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
	cp.execFile = (command: string, _args: string[], options: { cwd: string }, callback: (e: null, out: string, err: string) => void) => {
		calls.push({ command, cwd: options.cwd });
		setImmediate(() => callback(null, stdout, ''));
	};
	return { calls, restore: () => { cp.execFile = original; } };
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
				assert.deepEqual(scanCustomizationFilesForWorkspace(target), [], target);
				assert.deepEqual(scanCustomizationFilesForWorkspace(`${target}.code-workspace`), [], target);
			}
			assert.equal(scanCustomizationFilesForWorkspace(local).length, 1);
		} finally {
			git.restore();
			spy.restore();
			restorePlatform();
		}
		assert.deepEqual(git.calls.map(call => call.cwd), [local]);
		assert.deepEqual(spy.hits, []);
	});
});
