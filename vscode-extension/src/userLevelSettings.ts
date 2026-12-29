import type * as vscode from 'vscode';

/**
 * Settings that decide where usage data and credentials are sent (every `backend.*` key and
 * `digest.webhookUrl`), which private repository usage is read from and uploaded to (`usageSync.*`), whether prompt text leaves the machine
 * (`optimizationBacklog.includePromptContent`) or which files are read as session data
 * (`sampleDataDirectory`). package.json declares
 * them `"scope": "application"` and lists them under `restrictedConfigurations`, so a
 * repository's checked-in `.vscode/settings.json` cannot set them.
 *
 * The code also reads them through {@link readUserLevelSetting}, so a workspace or folder
 * value is ignored even on a VS Code build that does not enforce the declared scope.
 */
export function isUserLevelOnlySetting(key: string): boolean {
	return key.startsWith('backend.')
		|| key === 'sampleDataDirectory'
		|| key === 'digest.webhookUrl'
		|| key.startsWith('usageSync.')
		|| key === 'optimizationBacklog.includePromptContent';
}

/**
 * The user-level (global) value of a setting, or `fallback` when the user has not set one.
 * Workspace and workspace-folder values are deliberately ignored.
 *
 * Every real `WorkspaceConfiguration` has `inspect()`. Without one (a minimal test double)
 * there is no way to tell scopes apart, so the merged `get()` value is used.
 */
export function readUserLevelSetting<T>(config: vscode.WorkspaceConfiguration, key: string, fallback: T): T {
	if (typeof (config as Partial<vscode.WorkspaceConfiguration>).inspect !== 'function') {
		return config.get<T>(key, fallback);
	}
	const value = config.inspect<T>(key)?.globalValue;
	return value === undefined ? fallback : value;
}
