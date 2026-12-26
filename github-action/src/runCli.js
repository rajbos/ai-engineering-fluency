/**
 * Runs the published CLI on the runner and parses its `work-items --json` payload.
 *
 * All session parsing, work-item grouping and cost attribution happen inside the CLI (shared
 * src/ code) — this module only spawns the process and parses stdout. A failure (CLI missing,
 * non-zero exit, unparseable JSON) is not fatal: the action continues with an empty payload,
 * because on a fresh runner there are usually no local session files at all.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toLogLine } from './sanitize.js';
import { createLookup } from './trustedExecutable.js';

const CLI_TIMEOUT_MS = 10 * 60_000;

/**
 * Any env var whose name contains TOKEN (GH_TOKEN, GITHUB_TOKEN,
 * INPUT_GITHUB_TOKEN, INPUT_SHARING_SERVER_TOKEN, ACTIONS_RUNTIME_TOKEN, ...) is a
 * credential, so none of them may reach the spawned CLI process: a compromised or
 * buggy package release would otherwise run with the runner's tokens.
 */
const CREDENTIAL_ENV = /TOKEN/i;

/**
 * The environment for the spawned CLI: the runner's env minus every credential.
 * Pure (and exported) so tests can assert no token leaks into the child process.
 */
export function buildCliEnv(env) {
	const clean = {};
	for (const [key, value] of Object.entries(env)) {
		if (!CREDENTIAL_ENV.test(key)) { clean[key] = value; }
	}
	return clean;
}

/**
 * A new, empty folder outside the checkout to run npx in. npm reads `.npmrc`, `package.json` and
 * `node_modules` from its working directory (or the nearest parent that has them), so in the
 * checkout a pull request would decide which registry or local package the CLI comes from. The
 * `package.json` written here stops that search in this folder. User and global npm config
 * still apply. `work-items` reads session logs from the home folder, not from its cwd.
 */
export function createNpxDir(lookup, bases = [process.env.RUNNER_TEMP, tmpdir()]) {
	const base = bases.find((dir) => dir && !lookup.inCheckout(dir));
	if (!base) { throw new Error('no temporary folder outside the checkout'); }
	const dir = mkdtempSync(join(base, 'pr-ai-cost-npx-'));
	writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
	return dir;
}

/** Run npx with `args`; never in, or with an executable from, the checkout. */
function spawnNpx(args) {
	let dir;
	try {
		const lookup = createLookup();
		const bin = lookup.find(process.platform === 'win32' ? 'npx.cmd' : 'npx');
		dir = createNpxDir(lookup);
		return spawnSync(bin, args, {
			cwd: dir,
			encoding: 'utf8',
			timeout: CLI_TIMEOUT_MS,
			maxBuffer: 64 * 1024 * 1024,
			env: lookup.childEnv(buildCliEnv(process.env)),
		});
	} catch (error) {
		return { error };
	} finally {
		if (dir) {
			// Best effort: a leftover empty folder must not fail the run.
			try { rmSync(dir, { recursive: true, force: true }); } catch { /* the runner cleans its temp folder */ }
		}
	}
}

/**
 * @returns {Promise<object>} the `work-items --json` payload, or an empty-shaped payload on failure.
 */
export async function runWorkItemsJson({ cliVersion, windowDays, repository, prNumber }) {
	const empty = {
		lastUpdated: new Date().toISOString(),
		windowDays,
		...(repository ? { repository } : {}),
		...(prNumber !== undefined ? { pr: prNumber } : {}),
		items: [],
		ungroupedCount: 0,
		totals: { sessions: 0, tokens: 0, interactions: 0 },
	};
	const pkg = `@rajbos/ai-engineering-fluency@${cliVersion || 'latest'}`;
	if (!cliVersion || cliVersion === 'latest') {
		console.warn('[pr-ai-cost] cli-version is "latest" — pin it (e.g. cli-version: 0.8.1) so a compromised package release cannot run on this runner');
	}
	const args = ['-y', pkg, 'work-items', '--json', '--window', String(windowDays)];
	if (repository) { args.push('--repository', repository); }
	if (prNumber !== undefined) { args.push('--pr', String(prNumber)); }

	const result = spawnNpx(args);
	if (result.error) {
		console.warn(`[pr-ai-cost] could not spawn npx (${result.error.message}); continuing without local data`);
		return empty;
	}
	if (result.status !== 0) {
		console.warn(`[pr-ai-cost] CLI exited with ${result.status}; stderr: ${toLogLine(result.stderr)}`);
		return empty;
	}
	try {
		const parsed = JSON.parse(result.stdout);
		if (!parsed || !Array.isArray(parsed.items)) { throw new Error('payload has no items array'); }
		return parsed;
	} catch (err) {
		console.warn(`[pr-ai-cost] could not parse CLI JSON output (${toLogLine(err.message)}); continuing without local data`);
		return empty;
	}
}
