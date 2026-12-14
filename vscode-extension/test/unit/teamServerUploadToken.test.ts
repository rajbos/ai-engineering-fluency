import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';
import { t } from '../../src/l10n';
import {
	TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY,
	clearTeamServerUploadToken,
	promptForTeamServerUploadToken,
	teamServerBearerToken,
} from '../../src/teamServerUploadToken';

const mock = (vscode as any).__mock;
const TOKEN = `aef_${'Zz9_-'.repeat(8)}abc`;

function fakeSecrets(): vscode.SecretStorage & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return {
		data,
		get: async (key: string) => data.get(key),
		store: async (key: string, value: string) => { data.set(key, value); },
		delete: async (key: string) => { data.delete(key); },
		keys: async () => [...data.keys()],
		onDidChange: (() => ({ dispose() { /* no-op */ } })) as any,
	} as any;
}

test('setting an upload token stores it in SecretStorage and prefers it over the GitHub token', async () => {
	const secrets = fakeSecrets();
	assert.equal(teamServerBearerToken('gho_signin'), 'gho_signin', 'GitHub token is the fallback');
	mock.setNextPick(`  ${TOKEN}  `);
	await promptForTeamServerUploadToken(secrets);
	assert.equal(secrets.data.get(TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY), TOKEN);
	assert.equal(teamServerBearerToken('gho_signin'), TOKEN);
	assert.ok(!mock.state.lastInfoMessages.some((m: string) => m.includes(TOKEN)), 'never echoes the token');

	await clearTeamServerUploadToken(secrets);
	assert.equal(secrets.data.has(TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY), false);
	assert.equal(teamServerBearerToken('gho_signin'), 'gho_signin');
});

test('a value that is not an upload token is not stored', async () => {
	const secrets = fakeSecrets();
	for (const value of ['gho_notanuploadtoken', 'aef_short', undefined]) {
		mock.setNextPick(value);
		await promptForTeamServerUploadToken(secrets);
	}
	assert.equal(secrets.data.size, 0);
});

test('l10n: team-server upload token strings resolve in English and zh-cn', () => {
	try {
		mock.setLanguage('en');
		assert.equal(t('teamServer.uploadToken.promptTitle'), 'Team Server Upload Token');
		assert.match(t('teamServer.uploadToken.prompt'), /starts with aef_/);
		assert.match(t('teamServer.uploadToken.invalid'), /aef_ followed by 43 characters/);
		assert.match(t('teamServer.uploadToken.saved'), /upload token saved/);
		assert.match(t('teamServer.uploadToken.cleared'), /upload token removed/);
		mock.setLanguage('zh-cn');
		assert.equal(t('teamServer.uploadToken.promptTitle'), '团队服务器上传令牌');
		assert.match(t('teamServer.uploadToken.saved'), /已保存团队服务器上传令牌/);
		assert.match(t('teamServer.uploadToken.cleared'), /已移除团队服务器上传令牌/);
	} finally {
		mock.setLanguage('en');
	}
});
