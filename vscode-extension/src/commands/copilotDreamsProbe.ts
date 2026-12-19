/**
 * "Probe Copilot Dreaming API" command: an explicit, read-only discovery probe that checks
 * whether VS Code's GitHub session can read Copilot Dreaming runs and the account-level
 * Copilot Memory switch, and opens the result as a Markdown document. See
 * `src/copilotDreams.ts` for the routes and what each status means.
 *
 * Runs only when the user invokes it. Nothing is written anywhere and the token never
 * appears in the report or the log.
 */
import * as vscode from 'vscode';
import { formatDreamsProbeReport, probeCopilotDreams } from '../../../src/copilotDreams';
import { PUBLIC_GITHUB_AUTH_PROVIDER_ID } from '../serverMemoriesPolicy';

export interface CopilotDreamsProbeHost {
	log(message: string): void;
	readonly serverMemories: { resolveWorkspaceRepoSlug(): { repo: string } | undefined };
}

/**
 * The public `github` provider, as the server-memories feature uses, since every route here
 * is on public GitHub. Silent first; this is an explicit action, so when there is no session
 * the user is asked once with the same `read:user` scope the rest of the extension requests.
 */
async function getPublicGitHubSession(): Promise<vscode.AuthenticationSession | undefined> {
	const silent = await vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { silent: true });
	if (silent) { return silent; }
	return vscode.authentication.getSession(PUBLIC_GITHUB_AUTH_PROVIDER_ID, ['read:user'], { createIfNone: true });
}

/** Register `aiEngineeringFluency.probeCopilotDreams`. */
export function registerCopilotDreamsProbeCommand(context: vscode.ExtensionContext, host: CopilotDreamsProbeHost): void {
	context.subscriptions.push(vscode.commands.registerCommand('aiEngineeringFluency.probeCopilotDreams', () => runCopilotDreamsProbe(host)));
}

export async function runCopilotDreamsProbe(host: CopilotDreamsProbeHost): Promise<void> {
	host.log('Copilot Dreaming probe command called');
	try {
		const session = await getPublicGitHubSession();
		if (!session) {
			vscode.window.showWarningMessage('Copilot Dreaming probe: no GitHub session is available.');
			return;
		}
		// resolveWorkspaceRepoSlug() already returns nothing for an untrusted or virtual workspace.
		const repoSlug = host.serverMemories.resolveWorkspaceRepoSlug()?.repo;
		const result = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: 'Probing the Copilot Dreaming API…' },
			() => probeCopilotDreams({ token: session.accessToken, repoSlug }),
		);
		const statuses = [
			`memory=${result.memoryEnabled.status ?? 'none'}`,
			`userDreams=${result.userDreams.status ?? 'none'} (${result.userDreams.data?.summaries.length ?? 0} runs)`,
			result.repository ? `repo=${result.repository.slug} lookup=${result.repository.lookup.status ?? 'none'} repoDreams=${result.repositoryDreams?.status ?? 'skipped'}` : 'repo=none',
		].join(', ');
		host.log(`Copilot Dreaming probe: ${statuses}`);
		const content = formatDreamsProbeReport(result, {
			tokenSource: `VS Code's GitHub session (account: ${session.account.label})`,
			generatedAt: new Date(),
		});
		const doc = await vscode.workspace.openTextDocument({ content, language: 'markdown' });
		await vscode.window.showTextDocument(doc);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		host.log(`Copilot Dreaming probe failed: ${message}`);
		vscode.window.showErrorMessage(`Copilot Dreaming probe failed: ${message}`);
	}
}
