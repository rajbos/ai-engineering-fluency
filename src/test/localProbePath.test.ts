/**
 * PA-02 (docs/SECURITY-TESTING.md): background probes that start from a path in a session log must
 * never touch a network share or device path, directly, through a `gitdir:` pointer or through a
 * symlink. Temp folders, synthetic `.invalid` hosts and fs spies only; nothing is ever contacted.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { isLocalProbePath, isLocalProbeTarget, resolveLocalGitdirPointer, type LocalProbeFs } from '../localProbePath';
import { readWorkspaceGitInfo, prefetchWorkspaceGroupingProbes } from '../workspaceGroupingProbes';
import {
	extractRepositoryFromContentReferences, findRepositoryRemoteForFolder, parseCodeWorkspaceFolders,
	resolveExactWorkspacePath, resolveWorkspaceFolderFromSessionPath, scanWorkspaceCustomizationFiles,
} from '../workspaceHelpers';
import { resolveWorkspaceRoot } from '../repoHeatmapCollector';
import { isGitRepoRoot, readGitOriginUrl, resolveRepoIdentity } from '../darkFactorySignals';
import { detectCodeNavTools } from '../codeNavTools';

const SHARE = '\\\\pa02-share.invalid\\share';
const onWindows = process.platform === 'win32';

// ── Shape rule ─────────────────────────────────────────────────────────────────────────────

test('isLocalProbePath refuses network, device, relative, ".." and NUL paths on Windows', () => {
	for (const p of [
		'\\\\host\\share\\repo', '//host/share/repo', '\\\\?\\C:\\repo', '\\\\?\\UNC\\host\\share', '\\\\.\\pipe\\x',
		'repo\\sub', 'C:repo', 'C:\\a\\..\\b', 'C:\\a\0b', '', 42, undefined,
	]) {
		assert.equal(isLocalProbePath(p, 'win32'), false, String(p));
	}
	for (const p of ['C:\\code\\repo', 'c:/code/repo', '\\\\wsl$\\Ubuntu\\home\\u\\repo', '\\\\wsl.localhost\\Ubuntu\\home\\u']) {
		assert.equal(isLocalProbePath(p, 'win32'), true, p);
	}
});

test('isLocalProbePath on POSIX: absolute paths only, no ".." or NUL', () => {
	assert.equal(isLocalProbePath('/home/u/repo', 'linux'), true);
	assert.equal(isLocalProbePath('home/u/repo', 'linux'), false);
	assert.equal(isLocalProbePath('/home/u/../../etc', 'linux'), false);
	assert.equal(isLocalProbePath('/home/u\0/x', 'darwin'), false);
});

test('resolveLocalGitdirPointer follows only local pointers', () => {
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', 'gitdir: C:\\code\\main\\.git\\worktrees\\wt\n', 'win32'), 'C:\\code\\main\\.git\\worktrees\\wt');
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', 'gitdir: ../main/.git/worktrees/wt', 'win32'), 'C:\\code\\main\\.git\\worktrees\\wt');
	assert.equal(resolveLocalGitdirPointer('/w/wt', 'gitdir: /w/main/.git/worktrees/wt', 'linux'), '/w/main/.git/worktrees/wt');
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', `gitdir: ${SHARE}\\repo\\.git\\worktrees\\wt`, 'win32'), undefined);
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', 'gitdir: //pa02-share.invalid/share/.git/worktrees/wt', 'win32'), undefined);
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', 'gitdir: \\\\?\\UNC\\pa02-share.invalid\\s\\.git', 'win32'), undefined);
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', 'not a pointer', 'win32'), undefined);
	assert.equal(resolveLocalGitdirPointer('C:\\code\\wt', undefined, 'win32'), undefined);
});

// ── Link following (injected fs: runs on every OS) ─────────────────────────────────────────

function fakeFs(links: Record<string, string>, lstatCalls: string[] = []): LocalProbeFs {
	return {
		lstat: async (p) => { lstatCalls.push(p); return { isSymbolicLink: () => p in links }; },
		readlink: async (p) => { if (p in links) { return links[p]; } throw new Error('EINVAL'); },
	};
}

test('isLocalProbeTarget: a link (or chain of links) into a share is refused without touching the share', async () => {
	const lstatCalls: string[] = [];
	const links = {
		'C:\\w\\direct': `${SHARE}\\x`,
		'C:\\w\\hop1': 'C:\\w\\hop2',
		'C:\\w\\hop2': '..\\hop3',
		'C:\\hop3': '\\\\?\\UNC\\pa02-share.invalid\\share\\x',
		'C:\\w\\fwd': '//pa02-share.invalid/share/x',
		'C:\\w\\dev': '\\\\.\\pipe\\pa02',
	};
	for (const p of ['C:\\w\\direct', 'C:\\w\\hop1', 'C:\\w\\fwd', 'C:\\w\\dev']) {
		assert.equal(await isLocalProbeTarget(p, 'win32', fakeFs(links, lstatCalls)), false, p);
	}
	assert.ok(lstatCalls.every(p => !p.includes('pa02')), `lstat reached a share: ${lstatCalls.join(', ')}`);
});

test('isLocalProbeTarget: local links, missing paths and plain files pass', async () => {
	const links = { 'C:\\w\\to-d': 'D:\\data', 'C:\\w\\long': '\\\\?\\C:\\real', 'C:\\w\\rel': 'sub\\x', 'C:\\w\\wsl': '\\\\wsl$\\Ubuntu\\x' };
	for (const p of ['C:\\w\\to-d', 'C:\\w\\long', 'C:\\w\\rel', 'C:\\w\\wsl', 'C:\\w\\plain']) {
		assert.equal(await isLocalProbeTarget(p, 'win32', fakeFs(links)), true, p);
	}
	assert.equal(await isLocalProbeTarget('/w/link', 'linux', fakeFs({ '/w/link': '../etc/x' })), true);
});

test('isLocalProbeTarget: a link loop or unreadable link is refused', async () => {
	assert.equal(await isLocalProbeTarget('C:\\w\\a', 'win32', fakeFs({ 'C:\\w\\a': 'C:\\w\\b', 'C:\\w\\b': 'C:\\w\\a' })), false);
	const unreadable: LocalProbeFs = { lstat: async () => ({ isSymbolicLink: () => true }), readlink: async () => { throw new Error('EACCES'); } };
	assert.equal(await isLocalProbeTarget('C:\\w\\x', 'win32', unreadable), false);
	assert.equal(await isLocalProbeTarget(`${SHARE}\\x`, 'win32', fakeFs({})), false);
});

test('isLocalProbeTarget (real fs): local links and missing paths pass', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa02-probe-'));
	try {
		const target = path.join(dir, 'target');
		fs.mkdirSync(target);
		const link = path.join(dir, 'link');
		let linked = true;
		try { fs.symlinkSync(target, link, 'junction'); } catch { linked = false; }
		if (linked) { assert.equal(await isLocalProbeTarget(link), true); }
		assert.equal(await isLocalProbeTarget(target), true);
		assert.equal(await isLocalProbeTarget(path.join(dir, 'missing')), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ── Every probe, end to end (Windows: UNC means SMB) ───────────────────────────────────────

type Patched = { obj: Record<string, unknown>; key: string; original: unknown };

/** Records every fs call whose path argument names the fake share, and lets it fail like ENOENT. */
function spyOnShareAccess(): { hits: string[]; restore: () => void } {
	// The real module object: `import * as fs` gives a getter-only copy under this compiler setup.
	const rawFs = require('fs') as typeof fs;
	const hits: string[] = [];
	const patched: Patched[] = [];
	const isShare = (arg: unknown) => typeof arg === 'string' && /pa02-share\.invalid/i.test(arg);
	const wrap = (obj: Record<string, unknown>, key: string) => {
		const original = obj[key] as (...args: unknown[]) => unknown;
		patched.push({ obj, key, original });
		// Keeps what hangs off the original, such as `realpathSync.native`.
		obj[key] = Object.assign(function (this: unknown, ...args: unknown[]) {
			if (isShare(args[0])) {
				hits.push(`${key}(${String(args[0])})`);
				const error = Object.assign(new Error('ENOENT (spy)'), { code: 'ENOENT' });
				if (obj === (rawFs.promises as unknown)) { return Promise.reject(error); }
				if (key === 'existsSync') { return false; }
				throw error;
			}
			return original.apply(this, args);
		}, original);
	};
	const promises = rawFs.promises as unknown as Record<string, unknown>;
	for (const key of ['stat', 'lstat', 'access', 'readFile', 'readdir', 'readlink', 'realpath']) { wrap(promises, key); }
	const sync = rawFs as unknown as Record<string, unknown>;
	for (const key of ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'readdirSync', 'readlinkSync', 'realpathSync']) { wrap(sync, key); }
	const realpathSync = rawFs.realpathSync as unknown as Record<string, unknown>;
	wrap(realpathSync, 'native');
	return { hits, restore: () => { for (const p of patched.reverse()) { p.obj[p.key] = p.original; } } };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa02-probe-'));
	try { await run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('every log-derived probe leaves a network share untouched: folder, file path and .git pointer', { skip: !onWindows && 'UNC paths are network paths only on Windows' }, async () => {
	await withTempDir(async (dir) => {
		// A local workspace whose .git file points into the share.
		const ws = path.join(dir, 'ws');
		fs.mkdirSync(ws);
		fs.writeFileSync(path.join(ws, '.git'), `gitdir: ${SHARE}\\repo\\.git\\worktrees\\ws\n`);
		const spy = spyOnShareAccess();
		try {
			const folder = `${SHARE}\\repo`;
			assert.equal(await readWorkspaceGitInfo(folder), undefined);
			assert.equal(await readWorkspaceGitInfo(ws), undefined);
			const probes = await prefetchWorkspaceGroupingProbes([{ path: folder, sessionCount: 1, interactionCount: 1 }, { path: ws, sessionCount: 1, interactionCount: 1 }], 'win32');
			assert.equal(probes.pathExists?.(folder) ?? false, false);
			assert.equal(await findRepositoryRemoteForFolder(folder), undefined);
			assert.equal(await findRepositoryRemoteForFolder(ws), undefined);
			assert.equal(await extractRepositoryFromContentReferences([
				{ kind: 'reference', reference: { fsPath: `${folder}\\src\\a.ts` } },
				{ kind: 'inlineReference', inlineReference: { fsPath: '//pa02-share.invalid/share/repo/b.ts' } },
			] as never), undefined);
			assert.equal(await resolveWorkspaceRoot(folder), folder);
			assert.equal(isGitRepoRoot(folder), false);
			assert.equal(readGitOriginUrl(folder), undefined);
			assert.equal(readGitOriginUrl(ws), undefined);
			resolveRepoIdentity(ws);
			assert.deepEqual(await detectCodeNavTools(path.join(dir, 'home'), [folder]), []);
		} finally {
			spy.restore();
		}
		assert.deepEqual(spy.hits, []);
	});
});

test('a .git symlinked into a share is not followed by the asynchronous probes', { skip: !onWindows && 'UNC paths are network paths only on Windows' }, async () => {
	await withTempDir(async (dir) => {
		const ws = path.join(dir, 'ws');
		fs.mkdirSync(ws);
		try { fs.symlinkSync(`${SHARE}\\repo\\.git`, path.join(ws, '.git'), 'dir'); } catch { return; /* no symlink right */ }
		const spy = spyOnShareAccess();
		try {
			assert.equal(await readWorkspaceGitInfo(ws), undefined);
			assert.equal(await findRepositoryRemoteForFolder(ws), undefined);
			assert.equal(await resolveWorkspaceRoot(path.join(ws, 'src')), path.join(ws, 'src'));
			// The synchronous dark-factory scan checks shapes only (see localProbePath.ts), so it is not run here.
		} finally {
			spy.restore();
		}
		assert.deepEqual(spy.hits, []);
	});
});

// ── Folders named by a workspace file (runs on every OS) ───────────────────────────────────

const SHARE_URI = 'file:////pa02-share.invalid/share/repo';

/** Runs `run` with `process.platform` reporting Windows, where a UNC path means a network share. */
function asWindows<T>(run: () => T): T {
	const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
	Object.defineProperty(process, 'platform', { ...original, value: 'win32' });
	try { return run(); } finally { Object.defineProperty(process, 'platform', original); }
}

/** Runs `run` as on Windows and asserts that no fs call named the share. */
function assertShareUntouched(run: () => void): void {
	const spy = spyOnShareAccess();
	try { asWindows(run); } finally { spy.restore(); }
	assert.deepEqual(spy.hits, []);
}

function writeWorkspaceStorage(dir: string, id: string, folder: string): string {
	const storage = path.join(dir, 'workspaceStorage', id);
	fs.mkdirSync(storage, { recursive: true });
	fs.writeFileSync(path.join(storage, 'workspace.json'), JSON.stringify({ folder }));
	return path.join(storage, 'chatSessions', 'session.json');
}

test('parseCodeWorkspaceFolders leaves out share and device folders untouched and keeps local ones', async () => {
	await withTempDir(async (dir) => {
		const local = path.join(dir, 'local');
		fs.mkdirSync(local);
		// The result has the long name; a temp folder can be a short one (`RUNNER~1`).
		const realLocal = fs.realpathSync.native(local);
		const file = path.join(dir, 'team.code-workspace');
		const folders: object[] = [{ uri: SHARE_URI }, { path: 'local' }, { path: local }];
		// Only Windows' own `path` module reads these as absolute.
		if (onWindows) { folders.push({ path: `${SHARE}\\repo` }, { path: '//pa02-share.invalid/share/repo' }, { path: '\\\\?\\UNC\\pa02-share.invalid\\share' }); }
		fs.writeFileSync(file, JSON.stringify({ folders }));
		assertShareUntouched(() => {
			assert.deepEqual(parseCodeWorkspaceFolders(file), [realLocal, realLocal]);
			assert.deepEqual(parseCodeWorkspaceFolders(`${SHARE}\\team.code-workspace`), []);
		});
	});
});

test('a workspace folder that is a local link to a share is never followed', async () => {
	await withTempDir(async (dir) => {
		const link = path.join(dir, 'link');
		const viaLink = path.join(dir, 'via-link');
		const local = path.join(dir, 'local');
		const localLink = path.join(dir, 'local-link');
		fs.mkdirSync(local);
		// A junction needs no privileges on Windows; elsewhere the type is ignored.
		fs.symlinkSync(local, localLink, 'junction');
		const file = path.join(dir, 'team.code-workspace');
		fs.writeFileSync(file, JSON.stringify({ folders: [{ path: 'link' }, { path: 'via-link' }, { path: 'local' }, { path: 'local-link' }] }));
		const session = writeWorkspaceStorage(dir, 'linked', link);
		const realLocal = fs.realpathSync.native(local);

		// A real link to an unreachable host cannot be made everywhere, so the two links are simulated.
		const raw = require('fs') as unknown as Record<string, (...args: unknown[]) => unknown>;
		const native = raw.realpathSync as unknown as { native: (p: string) => string };
		const original = { lstatSync: raw.lstatSync, readlinkSync: raw.readlinkSync, native: native.native };
		const links: Record<string, string> = { [link]: `${SHARE}\\repo`, [viaLink]: link };
		const followed: string[] = [];
		// Under Windows path rules the target of `via-link` is looked up as `\\tmp\\...` on Linux.
		const target = (p: unknown) => links[String(p)] ?? (onWindows ? undefined : links[String(p).replace(/\\/g, '/')]);
		raw.lstatSync = (p, ...rest) => target(p) !== undefined ? { isSymbolicLink: () => true } : original.lstatSync(p, ...rest);
		raw.readlinkSync = (p, ...rest) => target(p) ?? original.readlinkSync(p, ...rest);
		native.native = (p) => { if (target(p) !== undefined) { followed.push(p); } return original.native(p); };
		try {
			assertShareUntouched(() => {
				assert.deepEqual(parseCodeWorkspaceFolders(file), [realLocal, realLocal]);
				assert.equal(resolveWorkspaceFolderFromSessionPath(session, new Map()), link, 'the link stays the label');
			});
		} finally {
			Object.assign(raw, { lstatSync: original.lstatSync, readlinkSync: original.readlinkSync });
			native.native = original.native;
		}
		assert.deepEqual(followed, []);
	});
});

test('resolveWorkspaceFolderFromSessionPath keeps a share or device folder as a label without touching it', async () => {
	await withTempDir(async (dir) => {
		const device = '\\\\?\\UNC\\pa02-share.invalid\\share';
		const uriSession = writeWorkspaceStorage(dir, 'uri', SHARE_URI);
		const plainSession = writeWorkspaceStorage(dir, 'plain', `${SHARE}\\repo`);
		const deviceSession = writeWorkspaceStorage(dir, 'device', device);
		assertShareUntouched(() => {
			const cache = new Map<string, string | undefined>();
			assert.equal(resolveWorkspaceFolderFromSessionPath(uriSession, cache), `${SHARE}\\repo`);
			assert.equal(resolveWorkspaceFolderFromSessionPath(plainSession, cache), `${SHARE}\\repo`);
			assert.equal(resolveWorkspaceFolderFromSessionPath(deviceSession, cache), device);
			assert.equal(cache.get('uri'), `${SHARE}\\repo`);
		});
	});
});

test('the customization scan and the workspace file lookup never probe a share', () => {
	assertShareUntouched(() => {
		assert.deepEqual(scanWorkspaceCustomizationFiles(`${SHARE}\\repo`), []);
		assert.equal(resolveExactWorkspacePath(`${SHARE}\\repo`, 'AGENTS.md', false), undefined);
		assert.equal(resolveExactWorkspacePath(`${SHARE}\\repo`, 'AGENTS.md', true), undefined);
	});
});

test('local, mapped-drive and WSL workspace folders still resolve', async () => {
	await withTempDir(async (dir) => {
		const local = path.join(dir, 'local');
		fs.mkdirSync(local);
		const real = fs.realpathSync.native(local);
		assert.equal(resolveWorkspaceFolderFromSessionPath(writeWorkspaceStorage(dir, 'local', local), new Map()), real);
		const file = path.join(dir, 'team.code-workspace');
		fs.writeFileSync(file, JSON.stringify({ folders: [{ path: 'local' }] }));
		assert.deepEqual(parseCodeWorkspaceFolders(file), [real]);

		// The real path of a mapped drive is the share behind it: the drive path the user opened is kept.
		const wsl = '\\\\wsl.localhost\\Ubuntu\\home\\u\\repo';
		const wslSession = writeWorkspaceStorage(dir, 'wsl', 'file:////wsl.localhost/Ubuntu/home/u/repo');
		const mappedSession = writeWorkspaceStorage(dir, 'mapped', local);
		const realpathSync = (require('fs') as typeof fs).realpathSync as unknown as { native: (p: string) => string };
		const original = realpathSync.native;
		const resolved: string[] = [];
		realpathSync.native = (p) => { resolved.push(p); return p === wsl ? wsl : `${SHARE}\\repo`; };
		try {
			asWindows(() => {
				assert.equal(resolveWorkspaceFolderFromSessionPath(mappedSession, new Map()), local);
				assert.deepEqual(parseCodeWorkspaceFolders(file), [local]);
				assert.equal(resolveWorkspaceFolderFromSessionPath(wslSession, new Map()), wsl);
			});
		} finally {
			realpathSync.native = original;
		}
		assert.ok(resolved.includes(wsl), 'the WSL folder is still canonicalized');
	});
});

// ── Wiring (runs on every OS) ──────────────────────────────────────────────────────────────

test('wiring: each log-derived probe module goes through localProbePath', () => {
	const root = path.join(__dirname, '../../../..');
	const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
	const expectations: Array<[string, RegExp[]]> = [
		['src/workspaceGroupingProbes.ts', [/if \(!isLocalProbePath\(folderPath\)\)/, /resolveLocalGitdirPointer\(folderPath,/, /async function pathExistsAsync[^}]*isLocalProbeTarget/]],
		['src/workspaceHelpers.ts', [/function canonicalizeLocalFolder[^}]*isLocalProbeTargetSync/, /function buildPotentialGitRoots[^}]*isLocalProbePath\(filePath\)/, /resolveLocalGitdirPointer\(toPlatformPath\(potentialRoot\)/]],
		['src/repoHeatmapCollector.ts', [/function findGitRoot[\s\S]*?isLocalProbePath\(dir\)[\s\S]*?isLocalProbeTarget\(dotGit\)/]],
		['src/darkFactorySignals.ts', [/function probePath[^}]*isLocalProbePath\(target\)/, /function readPointerFile[^}]*isLocalProbePath\(target\)/, /function listDirEntries[\s\S]{0,200}isLocalProbePath\(dir\)/, /function canonicalPath[^}]*isLocalProbePath\(target\)/]],
		['src/codeNavTools.ts', [/async function exists[^}]*isLocalProbeTarget/]],
	];
	for (const [file, patterns] of expectations) {
		const src = read(file);
		for (const pattern of patterns) { assert.match(src, pattern, `${file}: ${pattern}`); }
	}
	// No probe parses a gitdir pointer on its own any more, outside darkFactorySignals' guarded reader.
	assert.doesNotMatch(read('src/workspaceGroupingProbes.ts'), /path\.resolve\(folderPath, pointer\)/);
	assert.doesNotMatch(read('src/workspaceHelpers.ts'), /match\[1\]\.trim\(\)[\s\S]{0,80}path\.resolve\(basePath/);
});
