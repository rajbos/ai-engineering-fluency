/**
 * DS-04 (docs/SECURITY-TESTING.md): pins the security-relevant fields of the extension
 * manifest so that a change to activation, workspace-trust support or which settings an
 * untrusted workspace may override is a deliberate, reviewed edit of this test.
 */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Tests run from out/vscode-extension/test/unit; walk up to the package root.
function findPackageRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 8; i++) {
		if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src', 'extension.ts'))) {
			return dir;
		}
		dir = path.dirname(dir);
	}
	throw new Error('vscode-extension root not found');
}

interface ConfigurationSection { properties?: Record<string, unknown> }

const pkg = JSON.parse(fs.readFileSync(path.join(findPackageRoot(), 'package.json'), 'utf8'));
const untrusted = pkg.capabilities?.untrustedWorkspaces ?? {};
const restricted: string[] = untrusted.restrictedConfigurations ?? [];
const sections: ConfigurationSection[] = Array.isArray(pkg.contributes.configuration)
	? pkg.contributes.configuration
	: [pkg.contributes.configuration];
const settingKeys = sections.flatMap((s) => Object.keys(s.properties ?? {}));

// Settings that decide where usage data (and the credential used to send it) goes, who it is
// attributed to, what the user consented to share, which files are read, or which processes
// are started. A cloned repository's .vscode/settings.json must not be able to set these
// while the workspace is untrusted. Adding a setting of that kind means adding it here AND
// to capabilities.untrustedWorkspaces.restrictedConfigurations in package.json. Settings that
// carry data off the machine are also application-scoped (see userLevelSettings.ts, #3095).
const EXPECTED_RESTRICTED = [
	'aiEngineeringFluency.backend.enabled',
	'aiEngineeringFluency.backend.backend',
	'aiEngineeringFluency.backend.authMode',
	'aiEngineeringFluency.backend.datasetId',
	'aiEngineeringFluency.backend.sharingProfile',
	'aiEngineeringFluency.backend.userId',
	'aiEngineeringFluency.backend.shareWithTeam',
	'aiEngineeringFluency.backend.shareWorkspaceMachineNames',
	'aiEngineeringFluency.backend.shareConsentAt',
	'aiEngineeringFluency.backend.userIdentityMode',
	'aiEngineeringFluency.backend.userIdMode',
	'aiEngineeringFluency.backend.subscriptionId',
	'aiEngineeringFluency.backend.resourceGroup',
	'aiEngineeringFluency.backend.storageAccount',
	'aiEngineeringFluency.backend.aggTable',
	'aiEngineeringFluency.backend.eventsTable',
	'aiEngineeringFluency.backend.lookbackDays',
	'aiEngineeringFluency.backend.includeMachineBreakdown',
	'aiEngineeringFluency.backend.blobUploadEnabled',
	'aiEngineeringFluency.backend.blobContainerName',
	'aiEngineeringFluency.backend.blobUploadFrequencyHours',
	'aiEngineeringFluency.backend.blobCompressFiles',
	'aiEngineeringFluency.backend.sharingServer.enabled',
	'aiEngineeringFluency.backend.sharingServer.endpointUrl',
	'aiEngineeringFluency.digest.webhookUrl',
	'aiEngineeringFluency.usageSync.includeInTotals',
	'aiEngineeringFluency.usageSync.repository',
	'aiEngineeringFluency.usageSync.upload',
	'aiEngineeringFluency.usageSync.uploadTitles',
	'aiEngineeringFluency.sampleDataDirectory',
	'aiEngineeringFluency.optimizationBacklog.includePromptContent',
	'aiEngineeringFluency.wsl.scanRunningDistros',
	'aiEngineeringFluency.windsurf.enabled',
];

describe('DS-04 manifest: activation', () => {
	test('activates only on startup-finished (status bar), never eagerly with "*"', () => {
		assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
	});

	test('pulls in no other extensions and uses no proposed APIs', () => {
		assert.equal(pkg.extensionDependencies, undefined);
		assert.equal(pkg.extensionPack, undefined);
		assert.equal(pkg.enabledApiProposals, undefined);
	});

	test('ships a single Node entry point and no web entry point', () => {
		assert.equal(pkg.main, './dist/extension.js');
		assert.equal(pkg.browser, undefined);
	});
});

describe('DS-04 manifest: workspace trust', () => {
	test('declares limited support for untrusted and virtual workspaces', () => {
		assert.equal(untrusted.supported, 'limited');
		assert.equal(pkg.capabilities?.virtualWorkspaces?.supported, 'limited');
		assert.ok(untrusted.description, 'untrustedWorkspaces needs a description of what is limited');
	});

	test('restricts exactly the pinned list of sensitive settings', () => {
		assert.deepEqual([...restricted].sort(), [...EXPECTED_RESTRICTED].sort());
	});

	test('every restricted setting is a contributed setting (no typos, no stale keys)', () => {
		const missing = restricted.filter((k) => !settingKeys.includes(k));
		assert.deepEqual(missing, []);
	});

	test('restricted list has no duplicates', () => {
		assert.equal(new Set(restricted).size, restricted.length);
	});

	test('every backend/sync setting is restricted', () => {
		const unrestricted = settingKeys.filter((k) => k.startsWith('aiEngineeringFluency.backend.') && !restricted.includes(k));
		assert.deepEqual(unrestricted, [], 'new backend.* settings must be added to restrictedConfigurations');
	});

	test('the digest webhook and prompt-content opt-in are user-level only (application scope)', () => {
		const properties: Record<string, { scope?: string }> = Object.assign({}, ...sections.map((s) => s.properties ?? {}));
		for (const key of ['aiEngineeringFluency.digest.webhookUrl', 'aiEngineeringFluency.optimizationBacklog.includePromptContent']) {
			assert.equal(properties[key]?.scope, 'application', `${key} must be application-scoped`);
		}
	});

	test('every setting naming a destination, path or credential is restricted', () => {
		const sensitive = /(url|endpoint|webhook|directory|path|credential|secret|password|token(?!s\b)|key\b)/i;
		const unrestricted = settingKeys.filter((k) => sensitive.test(k.split('.').pop() ?? '') && !restricted.includes(k));
		assert.deepEqual(unrestricted, []);
	});
});
