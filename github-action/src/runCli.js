/**
 * Runs the published CLI on the runner and parses its `work-items --json` payload.
 *
 * All session parsing, work-item grouping and cost attribution happen inside the CLI (shared
 * src/ code) — this module only spawns the process and parses stdout. A failure (CLI missing,
 * non-zero exit, unparseable JSON) is not fatal: the action continues with an empty payload,
 * because on a fresh runner there are usually no local session files at all.
 */
import { spawnSync } from 'node:child_process';

import { toLogLine } from './sanitize.js';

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
 * @returns {Promise<object>} the `work-items --json` payload, or an empty-shaped payload on failure.
 */
export async function runWorkItemsJson({ cliVersion, windowDays, repository, prNumber, workspace }) {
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

	const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
	const result = spawnSync(bin, args, {
		cwd: workspace || process.cwd(),
		encoding: 'utf8',
		timeout: CLI_TIMEOUT_MS,
		maxBuffer: 64 * 1024 * 1024,
		env: buildCliEnv(process.env),
	});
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
