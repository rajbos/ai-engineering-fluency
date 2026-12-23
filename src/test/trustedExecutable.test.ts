import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { findExecutable, trustedExecutable } from '../utils/trustedExecutable';

/** A lookup over a fake file system, recording every candidate that was probed. */
function lookup(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, files: string[], name = 'git') {
	const probed: string[] = [];
	const found = findExecutable(name, { platform, env, isExecutable: c => { probed.push(c); return files.includes(c); } });
	return { found, probed };
}

test('findExecutable only searches absolute PATH entries on Windows', () => {
	const env = { Path: ['', '.', 'tools', '\\rooted', 'C:relative', '"C:\\Program Files\\Git\\cmd"'].join(';') };
	const { found, probed } = lookup('win32', env, ['C:\\Program Files\\Git\\cmd\\git.exe']);
	assert.equal(found, 'C:\\Program Files\\Git\\cmd\\git.exe');
	assert.deepEqual(probed, ['C:\\Program Files\\Git\\cmd\\git.com', 'C:\\Program Files\\Git\\cmd\\git.exe']);
});

test('findExecutable never picks a .cmd shim and keeps an explicit extension', () => {
	const env = { PATH: 'C:\\shims;\\\\server\\tools' };
	assert.equal(lookup('win32', env, ['C:\\shims\\git.cmd']).found, undefined);
	assert.equal(lookup('win32', env, ['\\\\server\\tools\\wsl.exe'], 'wsl.exe').found, '\\\\server\\tools\\wsl.exe');
});

test('findExecutable only searches absolute PATH entries elsewhere', () => {
	const { found, probed } = lookup('linux', { PATH: ':.:bin:/usr/bin' }, ['/usr/bin/git']);
	assert.equal(found, '/usr/bin/git');
	assert.deepEqual(probed, ['/usr/bin/git']);
	assert.equal(lookup('linux', {}, ['/bin/git']).found, '/bin/git');
});

test('trustedExecutable returns an absolute path that does not exist when the tool is missing', () => {
	const missing = trustedExecutable('git', { env: { PATH: '' }, platform: 'win32' });
	assert.ok(path.isAbsolute(missing));
	assert.throws(() => execFileSync(missing, ['--version']), { code: 'ENOENT' });
});

test('a git planted in the working directory is not the one that runs', () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-exec-'));
	try {
		// A real program under git's name: without resolution Windows would start this one.
		const planted = path.join(repo, process.platform === 'win32' ? 'git.exe' : 'git');
		fs.copyFileSync(process.platform === 'win32' ? path.join(process.env.SystemRoot!, 'System32', 'whoami.exe') : '/bin/echo', planted);
		fs.chmodSync(planted, 0o755);
		const git = trustedExecutable('git');
		assert.notEqual(path.dirname(git), repo);
		assert.match(execFileSync(git, ['--version'], { cwd: repo, encoding: 'utf8' }), /^git version /);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});
