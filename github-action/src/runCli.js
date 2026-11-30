/**
 * Runs the published CLI on the runner and parses its `work-items --json` payload.
 *
 * All session parsing, work-item grouping and cost attribution happen inside the CLI (shared
 * src/ code) — this module only spawns the process and parses stdout. A failure (CLI missing,
 * non-zero exit, unparseable JSON) is not fatal: the action continues with an empty payload,
 * because on a fresh runner there are usually no local session files at all.
 */
import { spawnSync } from 'node:child_process';

const CLI_TIMEOUT_MS = 10 * 60_000;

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
	const args = ['-y', pkg, 'work-items', '--json', '--window', String(windowDays)];
	if (repository) { args.push('--repository', repository); }
	if (prNumber !== undefined) { args.push('--pr', String(prNumber)); }

	const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
	const result = spawnSync(bin, args, {
		cwd: workspace || process.cwd(),
		encoding: 'utf8',
		timeout: CLI_TIMEOUT_MS,
		maxBuffer: 64 * 1024 * 1024,
		env: { ...process.env },
	});
	if (result.error) {
		console.warn(`[pr-ai-cost] could not spawn npx (${result.error.message}); continuing without local data`);
		return empty;
	}
	if (result.status !== 0) {
		console.warn(`[pr-ai-cost] CLI exited with ${result.status}; stderr: ${String(result.stderr).slice(0, 500)}`);
		return empty;
	}
	try {
		const parsed = JSON.parse(result.stdout);
		if (!parsed || !Array.isArray(parsed.items)) { throw new Error('payload has no items array'); }
		return parsed;
	} catch (err) {
		console.warn(`[pr-ai-cost] could not parse CLI JSON output (${err.message}); continuing without local data`);
		return empty;
	}
}
