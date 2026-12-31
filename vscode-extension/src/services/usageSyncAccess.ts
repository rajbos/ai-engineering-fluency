/** The settings and the GitHub sign-in of the private-repository usage sync, shared by the Environments tab and the upload. */
import * as path from 'path';
import * as vscode from 'vscode';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';
import { readUserLevelSetting } from '../userLevelSettings';

/** The same scopes as the Copilot Dreaming checks, so one approval covers both. */
export const SYNCED_USAGE_SCOPES = ['read:user', 'repo'];

/** A `usageSync` setting from the user settings; a value of another type counts as not set. */
export function usageSyncSetting<T extends string | boolean>(name: 'repository' | 'upload' | 'uploadTitles' | 'includeInTotals', fallback: T): T {
	const value = readUserLevelSetting<unknown>(vscode.workspace.getConfiguration('aiEngineeringFluency'), `usageSync.${name}`, fallback);
	return typeof value === typeof fallback ? value as T : fallback;
}

/** This machine's copy of what is in the private repository, for all windows. */
export function syncedUsageCopyPath(globalStorageUri: vscode.Uri): string {
	return path.join(globalStorageUri.fsPath, 'usage-sync-remote.json');
}

/** A GitHub token with the `repo` scope: silently, or with VS Code's prompt when `prompt`. */
export async function getSyncedUsageToken(prompt: boolean): Promise<string | undefined> {
	const silent = await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, SYNCED_USAGE_SCOPES, { silent: true });
	if (silent || !prompt) { return silent?.accessToken; }
	// createIfNone rejects when the user declines the consent dialog: treat that as no session.
	try { return (await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, SYNCED_USAGE_SCOPES, { createIfNone: true })).accessToken; } catch { return undefined; }
}
