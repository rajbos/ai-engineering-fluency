/**
 * One-time migrations from the extension's former `copilotTokenTracker` identity: user settings
 * and the stored backend shared key. Each runs once, recorded in globalState.
 */
import * as vscode from 'vscode';
import { isUserLevelOnlySetting, readUserLevelSetting } from './userLevelSettings';

const SETTINGS_MIGRATION_DONE_KEY = 'settingsMigrationFromCopilotTokenTrackerDone';

/**
 * One-time migration: copies any user-set values from the old `copilotTokenTracker.*` namespace
 * to the new `aiEngineeringFluency.*` namespace.  The old settings remain in package.json
 * with `deprecationMessage` so VS Code continues to show them as deprecated; this function
 * handles users who already had values configured before the rename.
 *
 * Uses globalState to record completion so the migration only runs once.
 */
export async function migrateSettingsIfNeeded(context: vscode.ExtensionContext, log: (m: string) => void): Promise<void> {
  if (context.globalState.get<boolean>(SETTINGS_MIGRATION_DONE_KEY)) {
    return;
  }
  const keys = [
    'display.compactNumbers',
    'backend.enabled',
    'backend.backend',
    'backend.authMode',
    'backend.datasetId',
    'backend.sharingProfile',
    'backend.userId',
    'backend.shareWithTeam',
    'backend.shareWorkspaceMachineNames',
    'backend.shareConsentAt',
    'backend.userIdentityMode',
    'backend.userIdMode',
    'backend.subscriptionId',
    'backend.resourceGroup',
    'backend.storageAccount',
    'backend.aggTable',
    'backend.eventsTable',
    'backend.lookbackDays',
    'backend.includeMachineBreakdown',
    'backend.blobUploadEnabled',
    'backend.blobContainerName',
    'backend.blobUploadFrequencyHours',
    'backend.blobCompressFiles',
    'sampleDataDirectory',
    'suppressedUnknownTools',
  ];

  const oldCfg = vscode.workspace.getConfiguration('copilotTokenTracker');
  const newCfg = vscode.workspace.getConfiguration('aiEngineeringFluency');

  let migrated = 0;
  for (const key of keys) {
    const insp = oldCfg.inspect(key);
    if (insp?.globalValue !== undefined) {
      await newCfg.update(key, insp.globalValue, vscode.ConfigurationTarget.Global);
      migrated++;
    }
    // Backend and sample-data settings are user-level only (userLevelSettings.ts); a
    // workspace value is never carried over, and VS Code would refuse to write it.
    if (insp?.workspaceValue !== undefined && !isUserLevelOnlySetting(key)) {
      await newCfg.update(key, insp.workspaceValue, vscode.ConfigurationTarget.Workspace);
      migrated++;
    }
  }

  if (migrated > 0) {
    log(`Migrated ${migrated} setting(s) from 'copilotTokenTracker' to 'aiEngineeringFluency' namespace.`);
  }

  await context.globalState.update(SETTINGS_MIGRATION_DONE_KEY, true);
}

const SECRETS_MIGRATION_DONE_KEY = 'secretsMigrationFromCopilotTokenTrackerDone';

/**
 * One-time migration: copies any stored shared key secret from the old
 * `copilotTokenTracker.backend.storageSharedKey:*` SecretStorage key to the new
 * `aiEngineeringFluency.backend.storageSharedKey:*` key.
 *
 * Uses globalState to record completion so the migration only runs once.
 */
export async function migrateSecretsIfNeeded(context: vscode.ExtensionContext, log: (m: string) => void): Promise<void> {
  if (context.globalState.get<boolean>(SECRETS_MIGRATION_DONE_KEY)) {
    return;
  }

  try {
    const storageAccount = readUserLevelSetting<string>(vscode.workspace.getConfiguration('aiEngineeringFluency'), 'backend.storageAccount', '');
    if (storageAccount) {
      const oldKey = `copilotTokenTracker.backend.storageSharedKey:${storageAccount}`;
      const newKey = `aiEngineeringFluency.backend.storageSharedKey:${storageAccount}`;
      const existingSecret = await context.secrets.get(oldKey);
      if (existingSecret) {
        await context.secrets.store(newKey, existingSecret);
        await context.secrets.delete(oldKey);
        log(`Migrated shared key secret for storage account '${storageAccount}' to new key name.`);
      }
    }
  } catch (error) {
    log(`Error migrating secrets: ${error}`);
  }

  await context.globalState.update(SECRETS_MIGRATION_DONE_KEY, true);
}
