/**
 * Decisions around `git worktree remove`: which failures are recoverable, and the confirmation that
 * must precede a forced retry. The git calls themselves are injected.
 */
import { t as l10nT } from './l10n';

const l10n = { t: l10nT };

/** Whether Git refused to remove a worktree because it contains initialized submodules. */
export function isSubmoduleWorktreeRemovalFailure(stderr: string): boolean {
	return /working trees containing submodules cannot be moved or removed/i.test(stderr);
}

/** Whether Git reached directory deletion but the operating system rejected that step. */
export function isWorktreeDirectoryRemovalFailure(stderr: string): boolean {
	return /failed to (delete|remove) '.*'/i.test(stderr);
}

/** Forces Git's machine-parsed diagnostics to English regardless of the user's display locale. */
export function getLocaleStableGitEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return { ...environment, LC_ALL: 'C', LANG: 'C' };
}

type WorktreeRemovalResult = { ok: boolean; stderr: string };

type WorktreeForceConfirmation = (
	message: string,
	options: { modal: true; detail: string },
	action: string,
) => PromiseLike<string | undefined>;

/**
 * Requests explicit confirmation before retrying a submodule-blocked removal with --force.
 * Keeping the destructive retry behind this injectable boundary makes the decline/confirm
 * behavior executable in unit tests instead of relying on source-order assertions.
 */
export async function retrySubmoduleWorktreeRemovalWithConfirmation(
	worktreePath: string,
	result: WorktreeRemovalResult,
	confirm: WorktreeForceConfirmation,
	forceRemove: () => Promise<WorktreeRemovalResult>,
	removeDirectoryFallback: () => Promise<WorktreeRemovalResult>,
): Promise<WorktreeRemovalResult | undefined> {
	if (result.ok || !isSubmoduleWorktreeRemovalFailure(result.stderr)) { return result; }

	const forceDelete = l10n.t('worktree.forceDelete');
	const forceChoice = await confirm(
		l10n.t('worktree.submoduleForcePrompt', worktreePath),
		{ modal: true, detail: l10n.t('worktree.submoduleForceDetail') },
		forceDelete,
	);
	if (forceChoice !== forceDelete) { return undefined; }
	const forcedResult = await forceRemove();
	if (
		!forcedResult.ok
		&& (isWorktreeDirectoryRemovalFailure(forcedResult.stderr) || isSubmoduleWorktreeRemovalFailure(forcedResult.stderr))
	) {
		return removeDirectoryFallback();
	}
	return forcedResult;
}
