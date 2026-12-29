/**
 * Choosing the private repository for the Diagnostics "Environments" tab, after a click: sign in,
 * pick one of the user's private repositories or type a name, check that it is private, and save it
 * in the user settings. Nothing is saved when a step is cancelled or fails.
 */
import * as vscode from 'vscode';
import { assertPrivateRepository, listPrivateRepositories, parseSyncRepository, type UsageSyncGithubDeps } from '../../../src/usageSyncGithub';
import { t } from '../l10n';
import { plainNotificationText } from '../utils/notificationText';

/** The VS Code side of the setup, injectable so tests drive it without VS Code. */
export interface SyncedUsageSetupDeps {
	/** The chosen or typed name; undefined when the user cancelled. */
	pickRepository(repositories: Promise<string[]>): Promise<string | undefined>;
	/** Write the setting at user level. */
	saveRepository(repository: string): Promise<void>;
	warn(message: string): void;
}

export interface SyncedUsageSetupContext extends SyncedUsageSetupDeps {
	/** The user disconnected GitHub from this extension. */
	signedOut: boolean;
	/** A token with the `repo` scope; may bring up VS Code's prompt. */
	getToken(): Promise<string | undefined>;
	github?: Omit<UsageSyncGithubDeps, 'token'>;
	log(message: string): void;
}

/** Returns the repository that was saved, or undefined when nothing changed. */
export async function chooseSyncRepository(context: SyncedUsageSetupContext): Promise<string | undefined> {
	if (context.signedOut) { context.warn(t('diagnostics.environments.problem.signedOut')); return undefined; }
	try {
		const token = await context.getToken();
		if (!token) { context.warn(t('diagnostics.environments.problem.noAccess')); return undefined; }
		const github: UsageSyncGithubDeps = { ...context.github, token };
		// Without the list a name can still be typed.
		const repositories = listPrivateRepositories(github).catch(() => []);
		const repository = parseSyncRepository(await context.pickRepository(repositories));
		if (!repository) { return undefined; }
		await assertPrivateRepository(github, repository);
		await context.saveRepository(repository);
		return repository;
	} catch (error) {
		// Not the message: it can hold the repository's name, and this log ends up in issues.
		context.log(`Synced usage: the repository could not be set (${error instanceof Error ? error.name : 'unknown error'})`);
		context.warn(t('diagnostics.environments.setup.failed', error instanceof Error ? error.message : ''));
		return undefined;
	}
}

async function pickRepository(repositories: Promise<string[]>): Promise<string | undefined> {
	const typeName: vscode.QuickPickItem = { label: `$(edit) ${t('diagnostics.environments.setup.typeName')}`, alwaysShow: true };
	const items: Promise<vscode.QuickPickItem[]> = repositories.then(names => [...names.map(label => ({ label })), typeName]);
	const picked = await vscode.window.showQuickPick(items, { title: t('diagnostics.environments.setup.pickTitle'), placeHolder: t('diagnostics.environments.setup.pickPlaceholder'), ignoreFocusOut: true });
	if (picked !== typeName) { return picked?.label; }
	return vscode.window.showInputBox({
		title: t('diagnostics.environments.setup.pickTitle'),
		prompt: t('diagnostics.environments.setup.namePrompt'),
		ignoreFocusOut: true,
		validateInput: value => (parseSyncRepository(value) ? undefined : t('diagnostics.environments.setup.namePrompt')),
	});
}

export function createDefaultSyncedUsageSetupDeps(): SyncedUsageSetupDeps {
	return {
		pickRepository,
		saveRepository: async repository => { await vscode.workspace.getConfiguration('aiEngineeringFluency').update('usageSync.repository', repository, vscode.ConfigurationTarget.Global); },
		warn: message => { void vscode.window.showWarningMessage(plainNotificationText(message)); },
	};
}
