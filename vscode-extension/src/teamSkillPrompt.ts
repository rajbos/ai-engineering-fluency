/**
 * The VS Code prompt for issue #3048: after a Team Server upload, a task the user repeats
 * that several teammates also repeat (see src/teamSkillCandidates.ts) is offered as a skill
 * to create. "Draft skill" puts the shared skill-creation prompt (with the user's own local
 * prompts as examples) into a new chat for review; nothing is sent anywhere.
 *
 * It does not nag: it uses the shared unsolicited-notification budget (at most one
 * notification a day across the extension, and this kind at most once a week), skips
 * candidates the user dismissed or already drafted, and has a "Don't show these" button that
 * turns the `teamSkillCandidates.notificationsEnabled` setting off.
 */
import * as vscode from 'vscode';
import { t } from './l10n';
import { NotificationBudget, showWithTurnOff } from './notificationBudget';
import { buildSkillCreationPrompt } from '../../src/repeatedTasks';
import { pickTeamSkillCandidateToPrompt, type TeamSkillCandidateMatch } from '../../src/teamSkillCandidates';

export const TEAM_SKILL_PROMPT_SETTING = 'teamSkillCandidates.notificationsEnabled';
/** globalState key: candidate ids the user dismissed or already drafted a skill for. */
export const TEAM_SKILL_DISMISSED_KEY = 'teamSkillCandidates.dismissedIds';
/** Minimum whole days between two of these prompts. */
export const TEAM_SKILL_PROMPT_MIN_DAYS = 7;
/** Longest stretch of the user's own prompt quoted in the notification. */
const MAX_QUOTED_PROMPT = 80;
/** Cap on remembered dismissals, so the list cannot grow without bound. */
const MAX_DISMISSED_IDS = 200;

/** The prompt excerpt shown in the notification: one line, at most {@link MAX_QUOTED_PROMPT} chars. */
export function quotePromptForNotification(prompt: string): string {
	const oneLine = prompt.replace(/\s+/g, ' ').trim();
	return oneLine.length > MAX_QUOTED_PROMPT ? `${oneLine.slice(0, MAX_QUOTED_PROMPT - 1).trimEnd()}…` : oneLine;
}

/** The notification text for a match. */
export function teamSkillPromptMessage(match: TeamSkillCandidateMatch): string {
	return t('teamSkillCandidate.prompt', quotePromptForNotification(match.cluster.representativePrompt), match.teammates);
}

/** The dismissal list with `id` added (most recent last, capped). Pure. */
export function withDismissedId(dismissed: readonly string[], id: string): string[] {
	return [...dismissed.filter(existing => existing !== id), id].slice(-MAX_DISMISSED_IDS);
}

/** Build the host callback the sync service calls with the matches after an upload. */
export function createTeamSkillCandidatePrompt(
	context: vscode.ExtensionContext,
	warn: (message: string) => void,
): (matches: TeamSkillCandidateMatch[]) => Promise<void> {
	let budget: NotificationBudget | undefined; // created on first use: only an upload ever needs it
	return async (matches) => {
		if (!vscode.workspace.getConfiguration('aiEngineeringFluency').get<boolean>(TEAM_SKILL_PROMPT_SETTING, true)) { return; }
		const dismissed = context.globalState.get<string[]>(TEAM_SKILL_DISMISSED_KEY, []);
		const match = pickTeamSkillCandidateToPrompt(matches, dismissed);
		if (!match) { return; }
		budget ??= new NotificationBudget(context.globalStorageUri.fsPath, warn);
		if (!(await budget.tryClaim('teamSkillCandidate', { minDaysBetween: TEAM_SKILL_PROMPT_MIN_DAYS }))) { return; }

		const draft = t('teamSkillCandidate.draftSkill');
		const notThisOne = t('teamSkillCandidate.notThisOne');
		const choice = await showWithTurnOff('info', teamSkillPromptMessage(match), TEAM_SKILL_PROMPT_SETTING, draft, notThisOne);
		if (choice !== draft && choice !== notThisOne) { return; } // closed: may come back next week
		await context.globalState.update(TEAM_SKILL_DISMISSED_KEY, withDismissedId(dismissed, match.id));
		if (choice === draft) {
			// A draft for review, never submitted: it quotes the user's own prompts.
			await vscode.commands.executeCommand('workbench.action.chat.open', {
				query: buildSkillCreationPrompt(match.cluster), isNewChat: true, isPartialQuery: true, mode: 'agent',
			});
		}
	};
}
