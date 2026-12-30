/** Boundary tests for workspaceHelpers (mutation-testing issue #3311). Synthetic data only. */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
	detectVibeSessionEditorVariant, extractWorkspaceIdFromSessionPath, getRepoDisplayName, MISTRAL_VIBE_DESKTOP_LABEL,
	MISTRAL_VIBE_LABEL, parseCodeWorkspaceFolders, resetVibeSessionEditorVariantCacheForTests,
} from '../workspaceHelpers';

test('extractWorkspaceIdFromSessionPath: marker followed by a segment, last, or missing', () => {
	assert.equal(extractWorkspaceIdFromSessionPath('/u/Code/User/workspaceStorage/abc123/chatSessions/s.json'), 'abc123');
	assert.equal(extractWorkspaceIdFromSessionPath('/u/Code/User/workspaceStorage/abc123'), 'abc123');
	assert.equal(extractWorkspaceIdFromSessionPath('/u/Code/User/workspaceStorage'), undefined);
	assert.equal(extractWorkspaceIdFromSessionPath('/u/Code/User/globalStorage/x'), undefined);
});

test('getRepoDisplayName: SSH, colon-before-at, and exactly two or one path parts', () => {
	assert.equal(getRepoDisplayName('git@github.com:owner/repo.git'), 'owner/repo');
	assert.equal(getRepoDisplayName('https://github.com/owner/repo'), 'owner/repo');
	assert.equal(getRepoDisplayName('https://github.com/a/b/owner/repo'), 'owner/repo');
	assert.equal(getRepoDisplayName('https://github.com/repo'), 'repo');
	assert.equal(getRepoDisplayName('https://user:pw@host.example/owner/repo'), 'owner/repo');
	assert.equal(getRepoDisplayName('Unknown'), 'Unknown');
});

const dirs: string[] = [];
after(() => { for (const d of dirs) { fs.rmSync(d, { recursive: true, force: true }); } });

test('parseCodeWorkspaceFolders: null, string, {} and non-array folders yield no folders', () => {
	// Probe paths under the OS temp dir may be refused, so keep fixtures beside the compiled test.
	const dir = fs.mkdtempSync(path.join(__dirname, 'ws-folders-'));
	dirs.push(dir);
	const write = (content: string): string => {
		const file = path.join(dir, `w${dirs.length}-${Math.random().toString(36).slice(2)}.code-workspace`);
		fs.writeFileSync(file, content);
		return file;
	};
	for (const content of ['null', '"text"', '{}', '{"folders":"x"}']) {
		assert.deepEqual(parseCodeWorkspaceFolders(write(content)), [], content);
	}
	assert.deepEqual(parseCodeWorkspaceFolders(write('{"folders":[{"path":"sub"}]}')), [path.join(dir, 'sub')]);
});

test('detectVibeSessionEditorVariant: only meta.json inside a logs/session folder is read', () => {
	const dir = fs.mkdtempSync(path.join(__dirname, 'vibe-meta-'));
	dirs.push(dir);
	const write = (rel: string): string => {
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '{"runtime_path":"session_api"}');
		return file;
	};
	resetVibeSessionEditorVariantCacheForTests();
	assert.equal(detectVibeSessionEditorVariant(write('logs/session/a/meta.json')), MISTRAL_VIBE_DESKTOP_LABEL);
	assert.equal(detectVibeSessionEditorVariant(write('other/a/meta.json')), MISTRAL_VIBE_LABEL, 'meta.json outside logs/session');
	assert.equal(detectVibeSessionEditorVariant(write('logs/session/a/other.json')), MISTRAL_VIBE_LABEL, 'not a meta.json');
	resetVibeSessionEditorVariantCacheForTests();
});

test('detectVibeSessionEditorVariant: the variant cache is cleared on the insert after it holds exactly 50,000 entries', () => {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const realFs = require('fs') as { readFileSync: unknown };
	const realRead = realFs.readFileSync;
	let firstRuntimePath = 'session_api';
	realFs.readFileSync = (file: unknown, ...rest: unknown[]) =>
		String(file).startsWith('/fake-vibe/') ? `{"runtime_path":"${String(file).includes('/logs/session/0/') ? firstRuntimePath : 'session_api'}"}` : (realRead as (...a: unknown[]) => unknown)(file, ...rest);
	try {
		resetVibeSessionEditorVariantCacheForTests();
		const pathOf = (i: number): string => `/fake-vibe/logs/session/${i}/meta.json`;
		for (let i = 0; i < 50_000; i++) { detectVibeSessionEditorVariant(pathOf(i)); }
		firstRuntimePath = 'other';
		assert.equal(detectVibeSessionEditorVariant(pathOf(0)), MISTRAL_VIBE_DESKTOP_LABEL, 'still cached at exactly the maximum');
		assert.equal(detectVibeSessionEditorVariant(pathOf(50_000)), MISTRAL_VIBE_DESKTOP_LABEL, 'the 50,001st entry is inserted');
		assert.equal(detectVibeSessionEditorVariant(pathOf(0)), MISTRAL_VIBE_LABEL, 'cache was cleared by the 50,001st insert');
	} finally {
		realFs.readFileSync = realRead;
		resetVibeSessionEditorVariantCacheForTests();
	}
});
