/**
 * SS-02 (docs/SECURITY-TESTING.md): the uploader / owner identity on every write and personal
 * route comes only from the authenticated principal (bearer token or session cookie). Identity
 * claims in the JSON body, the query string or request headers must never select or overwrite
 * another user's data.
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createApp } from '../app.js';
import { getDb, getUserFluencyScore, upsertUpload, type UserRow } from '../db.js';
import { api } from '../routes/api.js';
import { COOKIE_NAME, encodeSession, makeClaims } from '../session.js';
import { TODAY, useTeamFixture } from './teamFixture.js';

const { user } = useTeamFixture({ dirPrefix: '.uploader-identity-test-', firstGithubId: 820000 });
const app = new Hono().route('/api', api);

let tokenCounter = 0;

/** Stub GitHub so a fresh bearer token resolves to `viewer`, and return the request headers. */
function bearerFor(viewer: UserRow, peer: UserRow): Record<string, string> {
	globalThis.fetch = async () => Response.json({
		id: viewer.github_id, login: viewer.github_login,
		name: viewer.github_name, avatar_url: viewer.avatar_url,
	});
	return {
		Authorization: `Bearer gho_fixture00000000000000000000000000000-ss02-${viewer.github_id}-${++tokenCounter}`,
		'Content-Type': 'application/json',
		// Header identity claims a proxy or client might add: all must be ignored.
		'X-User-Id': String(peer.id),
		'X-GitHub-Id': String(peer.github_id),
		'X-GitHub-Login': peer.github_login,
		'X-Forwarded-User': peer.github_login,
	};
}

/** Every identity selector a client could try, aimed at `peer`. */
function spoofQuery(peer: UserRow): string {
	return `userId=${peer.id}&user_id=${peer.id}&uploaderId=${peer.id}&githubId=${peer.github_id}`
		+ `&login=${encodeURIComponent(peer.github_login)}&sub=${peer.id}`;
}

/** The same selectors as body fields. */
function spoofFields(peer: UserRow): Record<string, unknown> {
	return {
		userId: peer.id, user_id: peer.id, uploaderId: peer.id, githubId: peer.github_id,
		github_id: peer.github_id, login: peer.github_login, githubLogin: peer.github_login, sub: peer.id,
	};
}

function ownerRows(table: 'usage_uploads' | 'repo_ai_spend'): Array<{ user_id: number; n: number }> {
	return getDb().prepare(`SELECT user_id, COUNT(*) AS n FROM ${table} GROUP BY user_id ORDER BY user_id`)
		.all().map(row => ({ ...row })) as Array<{ user_id: number; n: number }>;
}

function entry(model: string, inputTokens: number) {
	return {
		day: TODAY, model, workspaceId: 'ss02-workspace', machineId: 'ss02-machine',
		datasetId: 'ss02-dataset', inputTokens, outputTokens: 0, interactions: 1,
	};
}

describe('SS-02: uploader identity comes only from the authenticated principal', () => {
	afterEach(() => getDb().exec('DELETE FROM repo_ai_spend;'));

	test('POST /api/upload stores rows for the token owner, ignoring body, query and header identity', async () => {
		const viewer = user();
		const peer = user();
		// The peer already has a row with the same dataset/day key the viewer uploads.
		upsertUpload(peer.id, entry('peer-model', 900));

		const response = await app.request(`/api/upload?${spoofQuery(peer)}`, {
			method: 'POST',
			headers: bearerFor(viewer, peer),
			body: JSON.stringify([{ ...entry('viewer-model', 100), ...spoofFields(peer) }]),
		});
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { uploaded: 1 });

		assert.deepEqual(ownerRows('usage_uploads'), [
			{ user_id: viewer.id, n: 1 },
			{ user_id: peer.id, n: 1 },
		].sort((a, b) => a.user_id - b.user_id));
		const viewerRow = getDb().prepare('SELECT model, input_tokens FROM usage_uploads WHERE user_id = ?')
			.get(viewer.id) as { model: string; input_tokens: number };
		assert.deepEqual({ ...viewerRow }, { model: 'viewer-model', input_tokens: 100 });
		// The viewer's delete-then-insert for that dataset/day never touches the peer's row.
		const peerRow = getDb().prepare('SELECT model, input_tokens FROM usage_uploads WHERE user_id = ?')
			.get(peer.id) as { model: string; input_tokens: number };
		assert.deepEqual({ ...peerRow }, { model: 'peer-model', input_tokens: 900 });
	});

	test('POST /api/fluency-score writes only the token owner\'s score', async () => {
		const viewer = user();
		const peer = user();
		const response = await app.request(`/api/fluency-score?${spoofQuery(peer)}`, {
			method: 'POST',
			headers: bearerFor(viewer, peer),
			body: JSON.stringify({ overallStage: 3, overallLabel: 'ss02', categories: [], ...spoofFields(peer) }),
		});
		assert.equal(response.status, 200);
		assert.equal(getUserFluencyScore(peer.id), null);
		assert.equal((JSON.parse(getUserFluencyScore(viewer.id)!) as { overallStage: number }).overallStage, 3);
	});

	test('POST /api/repos/:owner/:repo/ai-spend rejects body identity and ignores query/header identity', async () => {
		const viewer = user();
		const peer = user();
		const report = { period: '2026-03', windowDays: 30, sessions: 1, interactions: 2, tokens: 300 };
		const path = `/api/repos/acme/widget/ai-spend?${spoofQuery(peer)}`;

		// Identity fields are not accepted report fields, so a body claim is refused outright.
		for (const [key, value] of Object.entries(spoofFields(peer))) {
			const rejected = await app.request(path, {
				method: 'POST', headers: bearerFor(viewer, peer), body: JSON.stringify({ ...report, [key]: value }),
			});
			assert.equal(rejected.status, 400, `body field "${key}" must be rejected`);
		}
		assert.deepEqual(ownerRows('repo_ai_spend'), []);

		const accepted = await app.request(path, {
			method: 'POST', headers: bearerFor(viewer, peer), body: JSON.stringify(report),
		});
		assert.equal(accepted.status, 200);
		assert.deepEqual(ownerRows('repo_ai_spend'), [{ user_id: viewer.id, n: 1 }]);
	});

	test('GET /dashboard renders only the cookie owner\'s uploads, whatever the query asks for', async () => {
		const viewer = user();
		const peer = user();
		// getUploadsForUser windows on SQLite's current UTC date, not the mocked JavaScript clock.
		const { day } = getDb().prepare("SELECT date('now') AS day").get() as { day: string };
		upsertUpload(viewer.id, { ...entry('SS02-VIEWER-MODEL', 100), day });
		upsertUpload(peer.id, { ...entry('SS02-PEER-MODEL', 900), day });

		const response = await createApp().request(`/dashboard?${spoofQuery(peer)}`, {
			headers: {
				Cookie: `${COOKIE_NAME}=${encodeSession(makeClaims(viewer.id))}`,
				'X-User-Id': String(peer.id),
			},
		});
		assert.equal(response.status, 200);
		const html = await response.text();
		assert.ok(html.includes('SS02-VIEWER-MODEL'), 'viewer sees their own upload');
		assert.ok(!html.includes('SS02-PEER-MODEL'), 'peer upload must not render on the viewer dashboard');
	});

	test('unauthenticated writes are rejected even when the body names a user', async () => {
		const peer = user();
		globalThis.fetch = async () => new Response('{}', { status: 401 });
		for (const [path, body] of [
			['/api/upload', [{ ...entry('anon-model', 1), ...spoofFields(peer) }]],
			['/api/fluency-score', { overallStage: 1, categories: [], ...spoofFields(peer) }],
		] as const) {
			const response = await app.request(`${path}?${spoofQuery(peer)}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-User-Id': String(peer.id) },
				body: JSON.stringify(body),
			});
			assert.equal(response.status, 401, path);
		}
		assert.deepEqual(ownerRows('usage_uploads'), []);
		assert.equal(getUserFluencyScore(peer.id), null);
	});
});
