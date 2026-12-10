/** Isolated SQLite, clock and network fixture shared by the Team Insights tests. */
import { after, afterEach, before, beforeEach, mock } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { closeDb, getDb, upsertUser } from '../db.js';

const NOW = Date.parse('2026-03-01T00:30:00Z');
export const TODAY = '2026-03-01';
export const SENTINEL = 'FORBIDDEN-PEER-IDENTITY';

/**
 * Registers the per-file hooks and returns `user()`, which creates a user whose identity fields
 * all carry {@link SENTINEL}. Call once at the top level of a test file.
 */
export function useTeamFixture({ dirPrefix, firstGithubId }: { dirPrefix: string; firstGithubId: number }) {
	const originalEnv = {
		LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR,
		ALLOWED_GITHUB_ORG: process.env.ALLOWED_GITHUB_ORG,
		ADMIN_GITHUB_LOGINS: process.env.ADMIN_GITHUB_LOGINS,
	};
	const realFetch = globalThis.fetch;
	let dataDir: string;
	let nextGithubId = firstGithubId;

	before(() => {
		// Keep the real SQLite fixture inside the workspace, never in a user/server database.
		dataDir = mkdtempSync(join(process.cwd(), dirPrefix));
		process.env.LOCAL_DATA_DIR = dataDir;
		delete process.env.ALLOWED_GITHUB_ORG;
		delete process.env.ADMIN_GITHUB_LOGINS;
	});

	beforeEach(() => {
		mock.timers.enable({ apis: ['Date'], now: NOW });
		globalThis.fetch = async () => { throw new Error('Unexpected network request'); };
		getDb().exec('DELETE FROM usage_uploads; DELETE FROM users;');
	});

	afterEach(() => mock.timers.reset());

	after(() => {
		globalThis.fetch = realFetch;
		closeDb();
		for (const [key, value] of Object.entries(originalEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(dataDir, { recursive: true, force: true });
	});

	return {
		user() {
			const id = ++nextGithubId;
			return upsertUser(id, `${SENTINEL}-login-${id}`, `${SENTINEL}-name`, `https://example.test/${SENTINEL}`);
		},
	};
}
