import test from 'node:test';
import * as assert from 'node:assert/strict';

import { assertPrivateRepository, listPrivateRepositories, listRepositoryFiles, listRepositoryTree, parseSyncRepository, readRepositoryBlob, updateRepositoryFile, type UsageSyncGithubDeps } from '../usageSyncGithub';

// Built at runtime so no token-shaped literal sits in the source.
const TOKEN = ['sync', 'SENTINEL', 'x'.repeat(20)].join('_');
const SHA = 'a'.repeat(40);
const PRIVATE = { private: true, visibility: 'private', permissions: { push: true } };

interface Call { method: string; url: string; body?: { sha?: string; content: string; message: string } }

/** Answers each request from `answer`; a number is an HTTP error status. */
function fake(answer: (call: Call, index: number) => unknown): { deps: UsageSyncGithubDeps; calls: Call[] } {
	const calls: Call[] = [];
	const fetchFn = (async (url: string, init: RequestInit) => {
		const call: Call = { method: init.method ?? 'GET', url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) };
		calls.push(call);
		assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
		const result = answer(call, calls.length - 1);
		return typeof result === 'number' ? new Response(`denied ${TOKEN}`, { status: result }) : new Response(JSON.stringify(result), { status: 200 });
	}) as typeof fetch;
	return { deps: { token: TOKEN, fetchFn, sleepFn: async () => undefined }, calls };
}

function stored(text: string, sha = SHA): unknown {
	return { type: 'file', sha, encoding: 'base64', content: Buffer.from(text).toString('base64') };
}

test('only owner/name is accepted as a repository', () => {
	assert.equal(parseSyncRepository(' octo/my.usage_1 '), 'octo/my.usage_1');
	for (const bad of [undefined, '', 'octo', 'octo/', 'a/b/c', 'octo/..', 'octo/.', '../x', 'octo/a?b', 'octo/a#b', 'https://github.com/a/b', 'a/b\nc']) {
		assert.equal(parseSyncRepository(bad), undefined, String(bad));
	}
});

test('a private, writable repository passes the check', async () => {
	const { deps, calls } = fake(() => PRIVATE);
	await assertPrivateRepository(deps, 'o/r');
	assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), ['GET https://api.github.com/repos/o/r']);
});

test('anything but a private, writable repository is refused', async () => {
	const cases: Array<[unknown, RegExp]> = [
		[{ private: false, visibility: 'public' }, /not a private repository/],
		[{ ...PRIVATE, visibility: 'internal' }, /not a private repository/],
		[{}, /not a private repository/],
		[null, /not a private repository/],
		[{ ...PRIVATE, archived: true }, /archived/],
		[{ ...PRIVATE, permissions: { push: false } }, /cannot write/],
		[404, /not found/],
		[401, /did not accept/],
		[500, /HTTP 500/],
	];
	for (const [answer, message] of cases) {
		await assert.rejects(assertPrivateRepository(fake(() => answer).deps, 'o/r'), message);
	}
});

test('the list has only private repositories that can be used', async () => {
	const { deps, calls } = fake(() => [
		{ full_name: 'octo/usage', ...PRIVATE },
		{ full_name: 'octo/older', private: true },
		{ full_name: 'octo/public', private: false, visibility: 'public' },
		{ full_name: 'octo/internal', private: true, visibility: 'internal' },
		{ full_name: 'octo/archived', ...PRIVATE, archived: true },
		{ full_name: 'octo/../x', ...PRIVATE },
		null,
	]);
	assert.deepEqual(await listPrivateRepositories(deps), ['octo/usage', 'octo/older']);
	assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), ['GET https://api.github.com/user/repos?visibility=private&affiliation=owner&sort=pushed&per_page=100']);
	await assert.rejects(listPrivateRepositories(fake(() => ({})).deps), /unreadable/);
	await assert.rejects(listPrivateRepositories(fake(() => 401).deps), /HTTP 401/);
});

test('a new file is created without a sha, an existing one with the sha that was read', async () => {
	const created = fake(call => call.method === 'GET' ? 404 : {});
	assert.equal(await updateRepositoryFile(created.deps, 'o/r', 'f.json', 'msg', text => { assert.equal(text, undefined); return 'new é'; }), true);
	assert.deepEqual(created.calls[1].body, { message: 'msg', content: Buffer.from('new é').toString('base64') });

	const updated = fake(call => call.method === 'GET' ? stored('old é') : {});
	await updateRepositoryFile(updated.deps, 'o/r', 'f.json', 'msg', text => `${text}+`);
	assert.equal(updated.calls[1].body?.sha, SHA);
	assert.equal(Buffer.from(updated.calls[1].body?.content ?? '', 'base64').toString(), 'old é+');
});

test('the files of a folder are listed; a missing folder is empty and a failure is not', async () => {
	const { deps, calls } = fake(() => ({ type: 'dir', entries: [{ type: 'file', name: '2026-12.json' }, { type: 'dir', name: 'old' }, null] }));
	assert.deepEqual(await listRepositoryFiles(deps, 'o/r', 'usage/v1/e'), ['2026-12.json']);
	assert.match(calls[0].url, /\/contents\/usage\/v1\/e$/);
	assert.deepEqual(await listRepositoryFiles(fake(() => 404).deps, 'o/r', 'x'), []);
	await assert.rejects(listRepositoryFiles(fake(() => 500).deps, 'o/r', 'x'), /HTTP 500/);
	await assert.rejects(listRepositoryFiles(fake(() => ({ type: 'file' })).deps, 'o/r', 'x'), /not a folder/);
});

test('the whole tree is listed in one request; a partial list or a failure is an error', async () => {
	const { deps, calls } = fake(() => ({ truncated: false, tree: [{ path: 'a', type: 'tree', sha: SHA }, { path: 'a/b.json', type: 'blob', sha: SHA }, { path: 'c', type: 'blob', sha: '../x' }, null] }));
	assert.deepEqual(await listRepositoryTree(deps, 'o/r'), [{ path: 'a/b.json', sha: SHA }]);
	assert.deepEqual(calls.map(c => [c.method, c.url]), [['GET', 'https://api.github.com/repos/o/r/git/trees/HEAD?recursive=1']]);
	assert.deepEqual(await listRepositoryTree(fake(() => 409).deps, 'o/r'), [], 'a repository without a commit');
	for (const [answer, message] of [[{ truncated: true, tree: [] }, /could not be listed/], [{}, /could not be listed/], [404, /was not found/], [401, /did not accept/], [500, /HTTP 500/]] as const) {
		await assert.rejects(listRepositoryTree(fake(() => answer).deps, 'o/r'), message);
	}
});

test('a blob in an unknown encoding is an error', async () => {
	await assert.rejects(readRepositoryBlob(fake(() => ({ encoding: 'utf-8', content: 'x' })).deps, 'o/r', SHA), /could not be read/);
});

test('nothing is written when the update leaves the file alone', async () => {
	const { deps, calls } = fake(() => stored('same'));
	assert.equal(await updateRepositoryFile(deps, 'o/r', 'f', 'm', () => undefined), false);
	assert.equal(calls.length, 1);
});

test('after a conflict the file is read and merged again', async () => {
	for (const conflict of [409, 422]) {
		const answers = [stored('one'), conflict, stored('two', 'b'.repeat(40)), {}];
		const { deps, calls } = fake((_call, index) => answers[index]);
		assert.equal(await updateRepositoryFile(deps, 'o/r', 'f', 'm', text => `${text}+mine`), true);
		assert.equal(calls[3].body?.sha, 'b'.repeat(40));
		assert.equal(Buffer.from(calls[3].body?.content ?? '', 'base64').toString(), 'two+mine');
	}
});

test('endless conflicts end in an error', async () => {
	const { deps, calls } = fake(call => call.method === 'GET' ? stored('x') : 409);
	await assert.rejects(updateRepositoryFile(deps, 'o/r', 'f', 'm', () => 'y'), /kept changing/);
	assert.equal(calls.filter(c => c.method === 'PUT').length, 4);
});

test('a file over 1 MB is read through the blobs API', async () => {
	const { deps, calls } = fake(call => {
		if (call.method === 'PUT') { return {}; }
		return call.url.includes('/git/blobs/') ? { encoding: 'base64', content: Buffer.from('big').toString('base64') } : { type: 'file', sha: SHA, encoding: 'none', content: '' };
	});
	await updateRepositoryFile(deps, 'o/r', 'f', 'm', text => { assert.equal(text, 'big'); return 'bigger'; });
	assert.equal(calls[1].url, `https://api.github.com/repos/o/r/git/blobs/${SHA}`);
});

test('a stored file that cannot be read is never overwritten', async () => {
	for (const answer of [[], { type: 'dir', sha: SHA }, { type: 'file', sha: '../x' }, 500, 403]) {
		const { deps, calls } = fake(() => answer);
		await assert.rejects(updateRepositoryFile(deps, 'o/r', 'f', 'm', () => 'y'));
		assert.equal(calls.some(c => c.method === 'PUT'), false);
	}
});

test('no error message holds the token', async () => {
	const failing = (async () => { throw new TypeError(`bad header Bearer ${TOKEN}`); }) as unknown as typeof fetch;
	const attempts = [
		...[401, 403, 404, 500].map(status => assertPrivateRepository(fake(() => status).deps, 'o/r')),
		...[401, 403, 404, 500].map(status => updateRepositoryFile(fake(call => call.method === 'GET' ? stored('x') : status).deps, 'o/r', 'f', 'm', () => 'y')),
		assertPrivateRepository({ token: TOKEN, fetchFn: failing }, 'o/r'),
		...[401, 403, 404, 500].map(status => listRepositoryTree(fake(() => status).deps, 'o/r')),
		listRepositoryTree({ token: TOKEN, fetchFn: failing }, 'o/r'),
	];
	for (const result of await Promise.allSettled(attempts)) {
		assert.equal(result.status, 'rejected');
		assert.ok(!String((result as PromiseRejectedResult).reason?.stack).includes(TOKEN));
	}
});
