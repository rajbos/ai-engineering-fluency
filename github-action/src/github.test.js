/**
 * The action updates only its own marker comment (CWE-345): anyone who can comment can write the
 * marker, so the author decides. GitHub is a stubbed `fetch`; no network, no real token.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { COMMENT_MARKER } from './commentTemplate.js';
import { upsertPrComment } from './github.js';

const BOT = { login: 'github-actions[bot]', id: 41898282 };
const PAT_USER = { login: 'octo-maintainer', id: 1001 };
const STRANGER = { login: 'stranger', id: 2002 };

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const marked = (id, user) => ({ id, user, body: `${COMMENT_MARKER}\nreport` });
const plain = (id) => ({ id, user: STRANGER, body: 'hello' });

/** Stub GitHub with these comments; `viewer` is the token's account, or null when it is refused. */
function stubGitHub(comments, viewer) {
	const calls = [];
	globalThis.fetch = async (url, { method }) => {
		const { pathname, searchParams } = new URL(url);
		calls.push(`${method} ${pathname.split('/').slice(-2).join('/')}`);
		const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
		if (pathname.endsWith('/graphql')) {
			return viewer ? json({ data: { viewer: { login: viewer.login, databaseId: viewer.id } } }) : json({ message: 'refused' }, 403);
		}
		if (method === 'GET') {
			const size = Number(searchParams.get('per_page'));
			const start = (Number(searchParams.get('page') ?? 1) - 1) * size;
			return json(comments.slice(start, start + size));
		}
		return json({ id: method === 'PATCH' ? Number(pathname.split('/').at(-1)) : 999 });
	};
	return calls;
}

const upsert = () => upsertPrComment('synthetic', 'acme', 'widget', 7, 'new body');

test('a marker comment by someone else is ignored and a new comment is posted', async () => {
	for (const author of [STRANGER, { login: 'github-actions', id: 3 }, null, undefined]) {
		const calls = stubGitHub([marked(1, author)], BOT);
		assert.equal((await upsert()).id, 999);
		assert.ok(!calls.some((c) => c.startsWith('PATCH')), calls.join(', '));
	}
});

test('the own comment is updated behind a planted one, for GITHUB_TOKEN and for a PAT', async () => {
	for (const viewer of [BOT, PAT_USER]) {
		const calls = stubGitHub([marked(1, STRANGER), marked(2, viewer), marked(3, viewer)], viewer);
		assert.equal((await upsert()).id, 2);
		assert.ok(calls.includes('PATCH comments/2'), calls.join(', '));
		assert.ok(!calls.includes('POST 7/comments'));
	}
});

test('a comment by the Actions bot is not reused when the token is a PAT', async () => {
	const calls = stubGitHub([marked(1, BOT)], PAT_USER);
	assert.equal((await upsert()).id, 999);
	assert.ok(!calls.some((c) => c.startsWith('PATCH')));
});

test('the own comment is found beyond the first page of 100', async () => {
	const first = Array.from({ length: 100 }, (_, i) => plain(i + 1));
	const calls = stubGitHub([...first, plain(101), marked(102, BOT)], BOT);
	assert.equal((await upsert()).id, 102);
	assert.ok(calls.includes('PATCH comments/102'));
});

test('without a marker comment the account is not looked up', async () => {
	const calls = stubGitHub([plain(1)], BOT);
	assert.equal((await upsert()).id, 999);
	assert.deepEqual(calls, ['GET 7/comments', 'POST 7/comments']);
});

test('when the token account is unknown, no existing comment is touched', async () => {
	const calls = stubGitHub([marked(1, STRANGER), marked(2, BOT)], null);
	assert.equal((await upsert()).id, 999);
	assert.ok(!calls.some((c) => c.startsWith('PATCH')));
});
