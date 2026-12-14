import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { getBackendSettings, isBackendConfigured, readExplicitSharingProfile, resolveSyncTargets, shouldPromptToSetSharedKey } from '../../src/backend/settings';

test('shouldPromptToSetSharedKey gates on authMode/storageAccount/sharedKey presence', () => {
	assert.equal(shouldPromptToSetSharedKey('entraId', 'acct', undefined), false);
	assert.equal(shouldPromptToSetSharedKey('sharedKey', '', undefined), false);
	assert.equal(shouldPromptToSetSharedKey('sharedKey', '   ', undefined), false);
	assert.equal(shouldPromptToSetSharedKey('sharedKey', 'acct', undefined), true);
	assert.equal(shouldPromptToSetSharedKey('sharedKey', 'acct', '   '), true);
	assert.equal(shouldPromptToSetSharedKey('sharedKey', 'acct', 'key'), false);
});

test('getBackendSettings reads config defaults and clamps lookbackDays', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.enabled': true,
		'aiEngineeringFluency.backend.backend': 'storageTables',
		'aiEngineeringFluency.backend.authMode': 'entraId',
		'aiEngineeringFluency.backend.datasetId': '  myds  ',
		'aiEngineeringFluency.backend.shareWithTeam': false,
		'aiEngineeringFluency.backend.shareWorkspaceMachineNames': false,
		'aiEngineeringFluency.backend.shareConsentAt': '',
		'aiEngineeringFluency.backend.userIdentityMode': 'pseudonymous',
		'aiEngineeringFluency.backend.userId': '  ',
		'aiEngineeringFluency.backend.userIdMode': 'alias',
		'aiEngineeringFluency.backend.subscriptionId': 'sub',
		'aiEngineeringFluency.backend.resourceGroup': 'rg',
		'aiEngineeringFluency.backend.storageAccount': 'sa',
		'aiEngineeringFluency.backend.aggTable': 'agg',
		'aiEngineeringFluency.backend.eventsTable': 'events',
		'aiEngineeringFluency.backend.lookbackDays': 999,
		'aiEngineeringFluency.backend.includeMachineBreakdown': true
	});

	const s = getBackendSettings();
	assert.equal(s.enabled, true);
	assert.equal(s.datasetId, 'myds');
	assert.equal(s.userId, '');
	assert.equal(s.sharingProfile, 'teamAnonymized');
	assert.equal(s.shareWorkspaceMachineNames, false);
	assert.equal(s.lookbackDays, 90);
});

test('getBackendSettings sharingProfile is off when backend disabled', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.enabled': false,
		'aiEngineeringFluency.backend.shareWithTeam': true,
		'aiEngineeringFluency.backend.userIdentityMode': 'alias',
	});
	const s = getBackendSettings();
	assert.equal(s.sharingProfile, 'off');
});

test('getBackendSettings sharingProfile is teamIdentified when shareWithTeam and non-pseudonymous', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.enabled': true,
		'aiEngineeringFluency.backend.shareWithTeam': true,
		'aiEngineeringFluency.backend.userIdentityMode': 'alias',
	});
	const s = getBackendSettings();
	assert.equal(s.sharingProfile, 'teamIdentified');
});

test('getBackendSettings sharingProfile is teamPseudonymous when shareWithTeam and pseudonymous', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.enabled': true,
		'aiEngineeringFluency.backend.shareWithTeam': true,
		'aiEngineeringFluency.backend.userIdentityMode': 'pseudonymous',
	});
	const s = getBackendSettings();
	assert.equal(s.sharingProfile, 'teamPseudonymous');
});

test('getBackendSettings clamps lookbackDays to minimum', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.lookbackDays': 0,
	});
	const s = getBackendSettings();
	assert.ok(s.lookbackDays >= 1);
});

test('getBackendSettings defaults empty datasetId to "default"', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.datasetId': '   ',
	});
	const s = getBackendSettings();
	assert.equal(s.datasetId, 'default');
});

test('isBackendConfigured checks required fields', () => {
	assert.equal(
		isBackendConfigured({
			enabled: true,
			backend: 'storageTables',
			authMode: 'entraId',
			datasetId: 'default',
			sharingProfile: 'off',
			shareWithTeam: false,
			shareWorkspaceMachineNames: false,
			shareConsentAt: '',
			userIdentityMode: 'pseudonymous',
			userId: '',
			userIdMode: 'alias',
			subscriptionId: 'sub',
			resourceGroup: 'rg',
			storageAccount: 'sa',
			aggTable: 'agg',
			eventsTable: 'events',
			lookbackDays: 30,
			includeMachineBreakdown: true,
	blobUploadEnabled: false,
	blobContainerName: "copilot-session-logs",
	blobUploadFrequencyHours: 24,
	blobCompressFiles: true,
	sharingServerEnabled: false,
		sharingServerEndpointUrl: ''
		}),
		true
	);

	assert.equal(
		isBackendConfigured({
			enabled: true,
			backend: 'storageTables',
			authMode: 'entraId',
			datasetId: 'default',
			sharingProfile: 'off',
			shareWithTeam: false,
			shareWorkspaceMachineNames: false,
			shareConsentAt: '',
			userIdentityMode: 'pseudonymous',
			userId: '',
			userIdMode: 'alias',
			subscriptionId: '',
			resourceGroup: 'rg',
			storageAccount: 'sa',
			aggTable: 'agg',
			eventsTable: 'events',
			lookbackDays: 30,
			includeMachineBreakdown: true,
	blobUploadEnabled: false,
	blobContainerName: "copilot-session-logs",
	blobUploadFrequencyHours: 24,
	blobCompressFiles: true,
	sharingServerEnabled: false,
		sharingServerEndpointUrl: ''
		}),
		false
	);
});

test('readExplicitSharingProfile reads only the user-level value, never a workspace or folder value', () => {
	const cfg = (inspected: Record<string, string | undefined>) => ({ inspect: () => inspected }) as any;
	assert.equal(readExplicitSharingProfile(cfg({ globalValue: 'teamIdentified', workspaceValue: 'off' })), 'teamIdentified');
	assert.equal(readExplicitSharingProfile(cfg({ globalValue: 'off', workspaceValue: 'soloFull', workspaceFolderValue: 'teamPseudonymous' })), 'off');
	assert.equal(readExplicitSharingProfile(cfg({ workspaceValue: 'soloFull', workspaceFolderValue: 'teamIdentified' })), undefined);
	assert.equal(readExplicitSharingProfile(cfg({ globalValue: 'teamIdentified' })), 'teamIdentified');
	assert.equal(readExplicitSharingProfile(cfg({})), undefined);
	assert.equal(readExplicitSharingProfile({ get: () => 'off' } as any), undefined, 'no inspect() means no explicit value');
});

// A repository's checked-in .vscode/settings.json must not be able to turn uploads on, point
// them at another server or storage account, or change the sharing profile.
test('getBackendSettings ignores workspace-level values for every upload-related setting', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setWorkspaceConfig({
		'aiEngineeringFluency.backend.enabled': true,
		'aiEngineeringFluency.backend.sharingServer.enabled': true,
		'aiEngineeringFluency.backend.sharingServer.endpointUrl': 'https://workspace.example.com',
		'aiEngineeringFluency.backend.sharingProfile': 'teamIdentified',
		'aiEngineeringFluency.backend.storageAccount': 'workspaceacct',
		'aiEngineeringFluency.backend.subscriptionId': 'ws-sub',
		'aiEngineeringFluency.backend.resourceGroup': 'ws-rg',
		'aiEngineeringFluency.backend.datasetId': 'ws-dataset',
		'aiEngineeringFluency.backend.shareWorkspaceMachineNames': true,
		'aiEngineeringFluency.backend.blobUploadEnabled': true,
	});
	const s = getBackendSettings();
	assert.equal(s.enabled, false);
	assert.equal(s.sharingServerEnabled, false);
	assert.equal(s.sharingServerEndpointUrl, '');
	assert.equal(s.sharingProfile, 'off');
	assert.equal(s.storageAccount, '');
	assert.equal(s.subscriptionId, '');
	assert.equal(s.resourceGroup, '');
	assert.equal(s.datasetId, 'default');
	assert.equal(s.shareWorkspaceMachineNames, false);
	assert.equal(s.blobUploadEnabled, false);
	assert.deepEqual(resolveSyncTargets(s), { azure: false, sharingServer: false });
});

test('getBackendSettings keeps the user-level values when a workspace overrides them', () => {
	(vscode as any).__mock.reset();
	(vscode as any).__mock.setConfig({
		'aiEngineeringFluency.backend.sharingServer.enabled': true,
		'aiEngineeringFluency.backend.sharingServer.endpointUrl': 'https://mine.example.com',
		'aiEngineeringFluency.backend.sharingProfile': 'teamAnonymized',
		'aiEngineeringFluency.backend.storageAccount': 'myacct',
	});
	(vscode as any).__mock.setWorkspaceConfig({
		'aiEngineeringFluency.backend.sharingServer.enabled': false,
		'aiEngineeringFluency.backend.sharingServer.endpointUrl': 'https://workspace.example.com',
		'aiEngineeringFluency.backend.sharingProfile': 'teamIdentified',
		'aiEngineeringFluency.backend.storageAccount': 'workspaceacct',
	});
	const s = getBackendSettings();
	assert.equal(s.sharingServerEnabled, true);
	assert.equal(s.sharingServerEndpointUrl, 'https://mine.example.com');
	assert.equal(s.sharingProfile, 'teamAnonymized');
	assert.equal(s.storageAccount, 'myacct');
});
