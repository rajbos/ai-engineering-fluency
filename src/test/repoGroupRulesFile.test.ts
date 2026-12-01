import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { defaultRepoGroupsPath, loadRepoGroupRules } from '../repoGroupRulesFile';
import { gatherVendorOverviewInputs } from '../vendorOverviewInputs';

function withTempHome<T>(run: (home: string) => Promise<T>): Promise<T> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-groups-'));
	return run(home).finally(() => fs.rmSync(home, { recursive: true, force: true }));
}

function writeRules(home: string, content: string): string {
	const file = defaultRepoGroupsPath(home);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

test('loadRepoGroupRules: a missing default file means no groups', () => withTempHome(async home => {
	assert.equal(defaultRepoGroupsPath(home), path.join(home, '.ai-fluency', 'repo-groups.json'));
	assert.deepEqual(await loadRepoGroupRules(undefined, home), []);
}));

test('loadRepoGroupRules: reads and normalizes the default file', () => withTempHome(async home => {
	writeRules(home, JSON.stringify({ groups: [{ name: 'work', remotePrefix: 'GitHub.com/Acme/' }] }));
	assert.deepEqual(await loadRepoGroupRules(undefined, home), [{ name: 'work', remotePrefix: 'github.com/acme/' }]);
}));

test('loadRepoGroupRules: a missing explicit file and an invalid file both throw, naming the file', () => withTempHome(async home => {
	const missing = path.join(home, 'nope.json');
	await assert.rejects(loadRepoGroupRules(missing), /Cannot read repo groups file: .*nope\.json/);
	const file = writeRules(home, '{ "groups": [ { "name": "" } ] }');
	await assert.rejects(loadRepoGroupRules(undefined, home), new RegExp(`Invalid repo groups file .*repo-groups\\.json: groups\\[0\\]\\.name`));
	await assert.rejects(loadRepoGroupRules(file), /Invalid repo groups file/);
}));

test('gatherVendorOverviewInputs: an invalid rules file is reported and ignored, not fatal', () => withTempHome(async home => {
	const file = writeRules(home, 'not json');
	const errors: string[] = [];
	const sessions = [{ dayKey: '2026-07-10', editor: 'Claude Code', modelUsage: {} }];
	const gathered = await gatherVendorOverviewInputs(sessions, message => errors.push(message), file);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /Invalid repo groups file/);
	assert.deepEqual(gathered.rules, []);
	assert.equal(gathered.sessions, sessions);
	assert.equal(typeof gathered.probes.pathExists, 'function');
}));
