import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	chooseTeamServerBearerToken,
	describeTeamServerFailure,
	isTeamServerUploadToken,
	isUploadTokenRequiredResponse,
} from '../teamServer/uploadToken';
import { SharingServerUploadService } from '../teamServer/sharingServerUploadService';

const VALID = `aef_${'Ab1_-'.repeat(8)}xyz`; // 4 + 43 characters

test('isTeamServerUploadToken accepts only the exact aef_ shape', () => {
	assert.equal(VALID.length, 47);
	assert.equal(isTeamServerUploadToken(VALID), true);
	for (const bad of [undefined, '', 'aef_', `aef_${'A'.repeat(42)}`, `aef_${'A'.repeat(44)}`, `AEF_${'A'.repeat(43)}`, `aef_${'A'.repeat(42)}=`, 'gho_abc', ` ${VALID}`]) {
		assert.equal(isTeamServerUploadToken(bad), false, String(bad));
	}
});

test('chooseTeamServerBearerToken prefers the upload token and falls back to GitHub', () => {
	assert.equal(chooseTeamServerBearerToken(VALID, 'gho_x'), VALID);
	assert.equal(chooseTeamServerBearerToken(undefined, 'gho_x'), 'gho_x');
	assert.equal(chooseTeamServerBearerToken('not-a-token', 'gho_x'), 'gho_x');
	assert.equal(chooseTeamServerBearerToken(undefined, ''), undefined);
	assert.equal(chooseTeamServerBearerToken(undefined, undefined), undefined);
});

test('an upload_token_required 401 gets actionable guidance; other failures keep the server text', () => {
	const body = JSON.stringify({ error: 'Unauthorized', code: 'upload_token_required' });
	assert.equal(isUploadTokenRequiredResponse(401, body), true);
	assert.equal(isUploadTokenRequiredResponse(403, body), false);
	assert.equal(isUploadTokenRequiredResponse(401, '{"error":"Unauthorized"}'), false);
	assert.equal(isUploadTokenRequiredResponse(401, 'not json'), false);
	assert.match(describeTeamServerFailure(401, body), /requires an upload token/);
	assert.equal(describeTeamServerFailure(500, 'boom'), 'HTTP 500: boom');
});

test('uploadRollups reports the upload-token guidance when the server refuses a GitHub token', async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Unauthorized', code: 'upload_token_required' }), { status: 401 })) as typeof fetch;
	try {
		const warnings: string[] = [];
		const result = await new SharingServerUploadService(1000).uploadRollups(
			'https://team.example.test', 'gho_legacy',
			[{ day: '2026-12-01', model: 'm', workspaceId: 'w', machineId: 'mc', inputTokens: 1, outputTokens: 1, interactions: 1 } as never],
			() => undefined, (m) => warnings.push(m),
		);
		assert.equal(result.success, false);
		assert.match(result.message, /requires an upload token/);
		assert.ok(warnings.every((w) => !w.includes('gho_legacy')), 'token never logged');
	} finally {
		globalThis.fetch = realFetch;
	}
});
