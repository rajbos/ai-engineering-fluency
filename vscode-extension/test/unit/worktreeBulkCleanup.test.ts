/**
 * Bulk worktree cleanup deletes folders, so every refusal must happen before anything is removed.
 * Git and the filesystem are stubbed on the service instance: nothing is ever deleted.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { WorktreeService, type WorktreeServiceHost } from '../../src/services/worktreeService';

const MAIN = '/work/main';
const OTHER = '/work/other';
const WORKTREE = '/work/wt';

type RemoveResult = { ok: boolean; stderr: string };

interface Scenario {
	worktree?: string;
	gitRoot?: string | null;
	sessionRoot?: string;
	pushed?: 'yes' | 'no' | '?';
	removal?: RemoveResult;
	fallback?: RemoveResult;
}

/** Runs the cleanup of one worktree with stubbed collaborators and records every deletion step. */
async function cleanup(scenario: Scenario) {
	const steps: string[] = [];
	const service = Object.assign(new WorktreeService({} as WorktreeServiceHost), {
		findSessionRepoEvidenceForWorktree: async () =>
			scenario.sessionRoot ? { sessionWorkspacePath: '/work/session', repoRoot: scenario.sessionRoot } : undefined,
		resolveMainRepoRoot: async () => (scenario.gitRoot === undefined ? MAIN : scenario.gitRoot),
		getWorktreePushedStatus: async () => scenario.pushed ?? 'yes',
		removeGitWorktree: async (root: string, _worktree: string, force: boolean) => {
			steps.push(`remove ${root} force=${force}`);
			return scenario.removal ?? { ok: true, stderr: '' };
		},
		removeWorktreeDirectoryFallback: async (root: string) => {
			steps.push(`fallback ${root}`);
			return scenario.fallback ?? { ok: true, stderr: '' };
		},
	}) as unknown as { cleanupSinglePushedWorktree(path: string): Promise<{ status: string; reason?: string }> };
	return { outcome: await service.cleanupSinglePushedWorktree(scenario.worktree ?? WORKTREE), steps };
}

test('a pushed worktree is removed from the repository git resolved, without force', async () => {
	const { outcome, steps } = await cleanup({ sessionRoot: MAIN });
	assert.deepEqual(outcome, { status: 'deleted' });
	assert.deepEqual(steps, [`remove ${MAIN} force=false`]);
});

test('session evidence supplies the repository when git cannot resolve it', async () => {
	const { outcome, steps } = await cleanup({ gitRoot: null, sessionRoot: OTHER });
	assert.equal(outcome.status, 'deleted');
	assert.deepEqual(steps, [`remove ${OTHER} force=false`]);
});

test('nothing is removed when no safe main repository is found', async () => {
	for (const gitRoot of [null, WORKTREE]) {
		const { outcome, steps } = await cleanup({ gitRoot });
		assert.equal(outcome.status, 'error');
		assert.match(outcome.reason ?? '', /Could not safely locate the main repository/);
		assert.deepEqual(steps, []);
	}
});

test('a worktree inside its own repository is removed from that repository', async () => {
	const { outcome, steps } = await cleanup({ sessionRoot: MAIN, worktree: `${MAIN}/.claude/worktrees/agent-1` });
	assert.deepEqual(outcome, { status: 'deleted' });
	assert.deepEqual(steps, [`remove ${MAIN} force=false`]);
});

test('nothing is removed when git and the session disagree about the repository', async () => {
	const { outcome, steps } = await cleanup({ sessionRoot: OTHER });
	assert.equal(outcome.status, 'error');
	assert.match(outcome.reason ?? '', /Repo validation failed/);
	assert.ok(outcome.reason?.includes(MAIN) && outcome.reason.includes(OTHER));
	assert.deepEqual(steps, []);
});

test('unpushed or unconfirmed worktrees are skipped untouched', async () => {
	for (const [pushed, reason] of [['no', /on no branch or remote/], ['?', /Could not confirm push status/]] as const) {
		const { outcome, steps } = await cleanup({ pushed });
		assert.equal(outcome.status, 'skipped');
		assert.match(outcome.reason ?? '', reason);
		assert.deepEqual(steps, []);
	}
});

test('a dirty worktree is skipped and never force-removed', async () => {
	const { outcome, steps } = await cleanup({ removal: { ok: false, stderr: 'fatal: contains modified or untracked files' } });
	assert.equal(outcome.status, 'skipped');
	assert.deepEqual(steps, [`remove ${MAIN} force=false`]);
});

test('the directory fallback runs only for OS-level removal failures', async () => {
	const denied = await cleanup({ removal: { ok: false, stderr: "error: failed to delete '/work/wt': Access is denied" } });
	assert.equal(denied.outcome.status, 'deleted');
	assert.deepEqual(denied.steps, [`remove ${MAIN} force=false`, `fallback ${MAIN}`]);

	const locked = await cleanup({ removal: { ok: false, stderr: 'fatal: cannot remove a locked working tree' } });
	assert.equal(locked.outcome.status, 'error');
	assert.match(locked.outcome.reason ?? '', /locked working tree/);
	assert.deepEqual(locked.steps, [`remove ${MAIN} force=false`]);
});
