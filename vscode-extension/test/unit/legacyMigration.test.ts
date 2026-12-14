import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { migrateSecretsIfNeeded, migrateSettingsIfNeeded } from '../../src/legacyMigration';

type Inspected = { globalValue?: unknown; workspaceValue?: unknown };
type Update = { section: string; key: string; value: unknown; target: unknown };

function fakeContext(initialSecrets: Record<string, string> = {}) {
	const state = new Map<string, unknown>();
	const secrets = new Map(Object.entries(initialSecrets));
	const context = {
		globalState: {
			get: <T>(key: string) => state.get(key) as T | undefined,
			update: async (key: string, value: unknown) => { state.set(key, value); },
		},
		secrets: {
			get: async (key: string) => secrets.get(key),
			store: async (key: string, value: string) => { secrets.set(key, value); },
			delete: async (key: string) => { secrets.delete(key); },
		},
	} as unknown as vscode.ExtensionContext;
	return { context, state, secrets };
}

/** Stubs both configuration namespaces for the duration of `fn`, recording every update. */
async function withConfig(
	oldValues: Record<string, Inspected>,
	newValues: Record<string, unknown>,
	fn: (updates: Update[]) => Promise<void>,
): Promise<void> {
	const original = vscode.workspace.getConfiguration;
	const updates: Update[] = [];
	(vscode.workspace as any).getConfiguration = (section: string) => ({
		inspect: (key: string) => (section === 'copilotTokenTracker'
			? oldValues[key]
			: { globalValue: key in newValues ? newValues[key] : undefined }),
		get: (key: string, fallback?: unknown) => (section === 'aiEngineeringFluency' && key in newValues ? newValues[key] : fallback),
		update: async (key: string, value: unknown, target: unknown) => { updates.push({ section, key, value, target }); },
	});
	try {
		await fn(updates);
	} finally {
		(vscode.workspace as any).getConfiguration = original;
	}
}

test('migrateSettingsIfNeeded copies global and workspace values to the new namespace once', async () => {
	const { context, state } = fakeContext();
	const logs: string[] = [];
	await withConfig({
		'display.compactNumbers': { globalValue: false },
		'suppressedUnknownTools': { workspaceValue: ['x'] },
		'backend.datasetId': { globalValue: 'mine', workspaceValue: 'team-a' },
		'sampleDataDirectory': { workspaceValue: '/repo/fixtures' },
		'notAMigratedKey': { globalValue: 'ignored' },
	}, {}, async (updates) => {
		await migrateSettingsIfNeeded(context, m => logs.push(m));
		// Backend and sample-data settings are user-level only: their workspace values are not
		// carried over (application-scoped settings cannot be written to the workspace).
		assert.deepEqual(updates, [
			{ section: 'aiEngineeringFluency', key: 'display.compactNumbers', value: false, target: vscode.ConfigurationTarget.Global },
			{ section: 'aiEngineeringFluency', key: 'backend.datasetId', value: 'mine', target: vscode.ConfigurationTarget.Global },
			{ section: 'aiEngineeringFluency', key: 'suppressedUnknownTools', value: ['x'], target: (vscode.ConfigurationTarget as any).Workspace },
		]);
		assert.equal(logs.length, 1);
		assert.match(logs[0], /Migrated 3 setting\(s\)/);
		assert.equal(state.get('settingsMigrationFromCopilotTokenTrackerDone'), true);

		// Second run is a no-op: the done flag is recorded.
		await migrateSettingsIfNeeded(context, m => logs.push(m));
		assert.equal(updates.length, 3);
	});
});

test('migrateSettingsIfNeeded with nothing to migrate logs nothing but still records completion', async () => {
	const { context, state } = fakeContext();
	const logs: string[] = [];
	await withConfig({}, {}, async (updates) => {
		await migrateSettingsIfNeeded(context, m => logs.push(m));
		assert.equal(updates.length, 0);
		assert.equal(logs.length, 0);
		assert.equal(state.get('settingsMigrationFromCopilotTokenTrackerDone'), true);
	});
});

test('migrateSecretsIfNeeded moves the shared key secret to the new key name once', async () => {
	const oldKey = 'copilotTokenTracker.backend.storageSharedKey:acct';
	const newKey = 'aiEngineeringFluency.backend.storageSharedKey:acct';
	const { context, state, secrets } = fakeContext({ [oldKey]: 's3cret' });
	await withConfig({}, { 'backend.storageAccount': 'acct' }, async () => {
		await migrateSecretsIfNeeded(context, () => undefined);
		assert.equal(secrets.get(newKey), 's3cret');
		assert.equal(secrets.has(oldKey), false);
		assert.equal(state.get('secretsMigrationFromCopilotTokenTrackerDone'), true);

		// A secret stored under the old name later is left alone: the migration already ran.
		secrets.set(oldKey, 'later');
		await migrateSecretsIfNeeded(context, () => undefined);
		assert.equal(secrets.get(oldKey), 'later');
	});
});

test('migrateSecretsIfNeeded records completion even when reading the secret fails', async () => {
	const { context, state } = fakeContext();
	(context.secrets as any).get = async () => { throw new Error('keychain locked'); };
	const logs: string[] = [];
	await withConfig({}, { 'backend.storageAccount': 'acct' }, async () => {
		await migrateSecretsIfNeeded(context, m => logs.push(m));
		assert.match(logs.join('\n'), /Error migrating secrets: Error: keychain locked/);
		assert.equal(state.get('secretsMigrationFromCopilotTokenTrackerDone'), true);
	});
});
