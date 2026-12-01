import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCliEnv } from './runCli.js';

test('buildCliEnv strips every credential env var but keeps the runner basics', () => {
	const env = buildCliEnv({
		PATH: '/usr/bin',
		HOME: '/home/runner',
		NODE_ENV: 'production',
		GH_TOKEN: 'gh-secret',
		GITHUB_TOKEN: 'github-secret',
		INPUT_GITHUB_TOKEN: 'input-github-secret',
		INPUT_SHARING_SERVER_TOKEN: 'input-server-secret',
		ACTIONS_RUNTIME_TOKEN: 'runtime-secret',
		INPUT_MODE: 'comment',
		INPUT_WINDOW_DAYS: '30',
		GITHUB_REPOSITORY: 'acme/widget',
	});
	for (const key of Object.keys(env)) {
		assert.ok(!/TOKEN/i.test(key), `credential env var leaked: ${key}`);
	}
	assert.deepEqual(env, {
		PATH: '/usr/bin',
		HOME: '/home/runner',
		NODE_ENV: 'production',
		INPUT_MODE: 'comment',
		INPUT_WINDOW_DAYS: '30',
		GITHUB_REPOSITORY: 'acme/widget',
	});
});

test('buildCliEnv does not mutate the input and handles an empty env', () => {
	const source = { GH_TOKEN: 'x', PATH: '/usr/bin' };
	const env = buildCliEnv(source);
	assert.equal(source.GH_TOKEN, 'x', 'input untouched');
	assert.deepEqual(buildCliEnv({}), {});
});
