/**
 * The CLI's settings for `sync`, which come from the environment, and its credential lookup. The
 * upload itself is shared with the VS Code extension (src/usageSyncUpload.ts).
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';

import type { UsageSyncEnvironment } from '../../src/usageSync';
import { detectSyncEnvironment } from '../../src/usageSyncEnvironment';
import { parseSyncRepository } from '../../src/usageSyncGithub';
import { storedInstallationId } from '../../src/usageSyncUpload';
import { trustedExecutable } from '../../src/utils/trustedExecutable';
import { getCacheDir } from './dataDir';

export const SYNC_REPO_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_REPO';
export const SYNC_TOKEN_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_TOKEN';

const CREDENTIAL_TIMEOUT_MS = 5_000;

/** The repository to sync to; undefined when sync is not set up. Throws on an unusable value. */
export function syncRepositoryFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env[SYNC_REPO_ENV]?.trim();
	if (!raw) { return undefined; }
	const repository = parseSyncRepository(raw);
	if (!repository) { throw new Error(`${SYNC_REPO_ENV} must be <owner>/<repository>`); }
	return repository;
}

/** The repository to sync to. Throws when sync is not set up. */
export function requireSyncRepository(env: NodeJS.ProcessEnv = process.env): string {
	const repository = syncRepositoryFromEnv(env);
	if (!repository) { throw new Error(`Sync is off. Set ${SYNC_REPO_ENV}=<owner>/<repository> to a private GitHub repository you own.`); }
	return repository;
}

/** Where this is running, without creating an ID: only a sync that holds the lock may do that. */
export function currentSyncEnvironment(): Promise<UsageSyncEnvironment> {
	return detectSyncEnvironment({
		env: process.env, hostname: os.hostname(),
		exists: file => fs.promises.access(file).then(() => true, () => false),
		installationId: async () => await storedInstallationId(getCacheDir()) ?? '',
	});
}

function usableToken(value: string | undefined): string | undefined {
	const token = value?.trim();
	return token && /^[\x21-\x7e]+$/.test(token) ? token : undefined;
}

export type RunGitCredential = (input: string, env: NodeJS.ProcessEnv) => string;

const runGitCredential: RunGitCredential = (input, env) => execFileSync(trustedExecutable('git'), ['credential', 'fill'], {
	input,
	env,
	// Not the current folder: a repository's own config could name another credential helper.
	cwd: os.homedir(),
	encoding: 'utf8',
	stdio: ['pipe', 'pipe', 'ignore'],
	timeout: CREDENTIAL_TIMEOUT_MS,
	windowsHide: true,
});

/**
 * The credential for the upload, read on every run and never stored: the sync token, else what
 * git would use for this repository. `GH_TOKEN` and `GITHUB_TOKEN` are not read on purpose.
 */
export function resolveSyncToken(repository: string, env: NodeJS.ProcessEnv = process.env, run: RunGitCredential = runGitCredential): string | undefined {
	// A token that was set but is malformed must not fall back to git's, which can often do much more.
	if (env[SYNC_TOKEN_ENV]?.trim()) { return usableToken(env[SYNC_TOKEN_ENV]); }
	// Every way git and its helpers can ask a question is off: this runs from hooks.
	const gitEnv: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };
	delete gitEnv.GIT_DIR;
	delete gitEnv.GIT_WORK_TREE;
	try {
		const output = run(`protocol=https\nhost=github.com\npath=${repository}.git\n\n`, gitEnv);
		return usableToken(/^password=(.*)$/m.exec(output)?.[1]);
	} catch {
		return undefined;
	}
}
