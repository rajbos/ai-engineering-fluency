/**
 * The team-server upload token in VS Code: kept in SecretStorage (never settings, never logs),
 * set and cleared with two commands, and preferred over the GitHub sign-in token when the
 * extension uploads to a team server. The token rules themselves are editor-neutral and live
 * in src/teamServer/uploadToken.ts.
 */
import * as vscode from 'vscode';
import { t } from './l10n';
import { chooseTeamServerBearerToken, isTeamServerUploadToken } from '../../src/teamServer/uploadToken';

/** SecretStorage key; the value is the raw `aef_…` token. */
export const TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY = 'aiEngineeringFluency.teamServer.uploadToken';

let cachedUploadToken: string | undefined;

/**
 * The bearer token for team-server requests: the stored upload token, else the GitHub sign-in
 * token (accepted only by servers that still allow it). Synchronous, for the backend's
 * `getGithubToken` dependency; the secret is loaded at activation and kept in step with
 * SecretStorage changes (including from another window).
 */
export function teamServerBearerToken(githubToken: string | undefined): string | undefined {
	return chooseTeamServerBearerToken(cachedUploadToken, githubToken);
}

async function reloadUploadToken(secrets: vscode.SecretStorage): Promise<void> {
	try {
		const stored = await secrets.get(TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY);
		cachedUploadToken = isTeamServerUploadToken(stored) ? stored : undefined;
	} catch {
		cachedUploadToken = undefined;
	}
}

/** Asks for the token (masked input), validates its shape and stores it. */
export async function promptForTeamServerUploadToken(secrets: vscode.SecretStorage): Promise<void> {
	const value = await vscode.window.showInputBox({
		title: t('teamServer.uploadToken.promptTitle'),
		prompt: t('teamServer.uploadToken.prompt'),
		password: true,
		ignoreFocusOut: true,
		validateInput: (input) => isTeamServerUploadToken(input.trim()) ? undefined : t('teamServer.uploadToken.invalid'),
	});
	const token = value?.trim();
	if (!isTeamServerUploadToken(token)) { return; }
	await secrets.store(TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY, token);
	cachedUploadToken = token;
	void vscode.window.showInformationMessage(t('teamServer.uploadToken.saved'));
}

/** Removes the stored token; uploads fall back to the GitHub sign-in token. */
export async function clearTeamServerUploadToken(secrets: vscode.SecretStorage): Promise<void> {
	await secrets.delete(TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY);
	cachedUploadToken = undefined;
	void vscode.window.showInformationMessage(t('teamServer.uploadToken.cleared'));
}

/** Loads the stored token and registers the set/clear commands. */
export function registerTeamServerUploadTokenCommands(context: vscode.ExtensionContext): void {
	void reloadUploadToken(context.secrets);
	context.subscriptions.push(
		context.secrets.onDidChange((e) => {
			if (e.key === TEAM_SERVER_UPLOAD_TOKEN_SECRET_KEY) { void reloadUploadToken(context.secrets); }
		}),
		vscode.commands.registerCommand('aiEngineeringFluency.setTeamServerUploadToken', () => promptForTeamServerUploadToken(context.secrets)),
		vscode.commands.registerCommand('aiEngineeringFluency.clearTeamServerUploadToken', () => clearTeamServerUploadToken(context.secrets)),
	);
}
