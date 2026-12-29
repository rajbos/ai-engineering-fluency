import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { isUserLevelOnlySetting, readUserLevelSetting } from '../../src/userLevelSettings';
import { createSessionDiscoveryHost } from '../../src/srcHostAdapters';

// Tests run from out/vscode-extension/test/unit; walk up to the package root.
function readManifest(): any {
	let dir = __dirname;
	for (let i = 0; i < 8; i++) {
		if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src', 'extension.ts'))) {
			return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
		}
		dir = path.dirname(dir);
	}
	throw new Error('vscode-extension root not found');
}

test('every backend.* setting and sampleDataDirectory is application-scoped and restricted in untrusted workspaces', () => {
	const manifest = readManifest();
	const properties: Record<string, { scope?: string }> = manifest.contributes.configuration.properties;
	const userLevel = Object.keys(properties).filter(k => isUserLevelOnlySetting(k.replace(/^aiEngineeringFluency\./, '')));

	assert.ok(userLevel.includes('aiEngineeringFluency.backend.sharingServer.endpointUrl'));
	assert.ok(userLevel.includes('aiEngineeringFluency.backend.sharingServer.enabled'));
	assert.ok(userLevel.includes('aiEngineeringFluency.backend.storageAccount'));
	assert.ok(userLevel.includes('aiEngineeringFluency.sampleDataDirectory'));
	for (const name of ['repository', 'upload', 'uploadTitles']) { assert.ok(userLevel.includes(`aiEngineeringFluency.usageSync.${name}`)); }
	for (const key of userLevel) {
		// Not 'machine': remote and dev container settings can set machine-scoped values.
		assert.equal(properties[key].scope, 'application', `${key} must be application-scoped`);
	}

	const restricted: string[] = manifest.capabilities.untrustedWorkspaces.restrictedConfigurations ?? [];
	// Every user-level setting is restricted; the restricted list may also hold settings that are
	// restricted only in untrusted workspaces (pinned in manifestSecurity.test.ts).
	assert.deepEqual(userLevel.filter(k => !restricted.includes(k)), []);
});

test('readUserLevelSetting returns the user value and ignores workspace values', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({ 'aiEngineeringFluency.backend.datasetId': 'mine' });
	(vscode as any).__mock.setWorkspaceConfig({
		'aiEngineeringFluency.backend.datasetId': 'theirs',
		'aiEngineeringFluency.backend.enabled': true,
	});
	const config = vscode.workspace.getConfiguration('aiEngineeringFluency');
	assert.equal(config.get('backend.datasetId'), 'theirs', 'the shim merges like VS Code');
	assert.equal(readUserLevelSetting(config, 'backend.datasetId', 'default'), 'mine');
	assert.equal(readUserLevelSetting(config, 'backend.enabled', false), false);
});

test('a workspace-level sampleDataDirectory is ignored by session discovery', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setWorkspaceConfig({ 'aiEngineeringFluency.sampleDataDirectory': '/repo/planted-sessions' });
	assert.equal(createSessionDiscoveryHost().getConfiguredSampleDataDirectory?.(), undefined);

	(vscode as any).__mock.setConfig({ 'aiEngineeringFluency.sampleDataDirectory': '/home/me/samples' });
	assert.equal(createSessionDiscoveryHost().getConfiguredSampleDataDirectory?.(), '/home/me/samples');
});
