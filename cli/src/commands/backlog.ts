/**
 * `backlog` command — optimization backlog for the CLI.
 *
 * Turns insights (repeated tasks, unused MCP servers/skills, Copilot server
 * memories) into reviewable changes. The items and the change planning live in
 * the shared src/optimizationBacklog.ts; this command only gathers inputs and
 * prints/writes. `--apply <id>` is a dry run unless `--write` is also passed,
 * and writes only inside the current working directory.
 */
import { execFileSync } from 'child_process';
import { Command } from 'commander';
import { discoverSessionFiles, calculateUsageAnalysisStats } from '../helpers';
import { shouldOutputJson } from '../commandUtils';
import { createEmptyUsageAnalysisPeriod } from '../analysis';
import { buildServerMemoriesAnalysis } from './memoryFiles';
import { buildMcpEntriesFromJson, discoverSkillEntries, analyzeToolCuration, mergeAvailableToolEntries } from '../../../src/toolCuration';
import { sanitizeForDisplay } from '../../../src/copilotServerMemories';
import { openBacklogPr } from '../../../src/optimizationBacklogPr';
import { collectBacklog, describeChangeSet, writeChangeSet, type BacklogItem } from '../../../src/optimizationBacklog';

const DEFAULT_WINDOW_DAYS = 30;

/** JSON shape of one item. Skill names derive from prompt keywords, so they are withheld unless `includePrompts`. */
export function toBacklogJson(items: BacklogItem[], includePrompts: boolean) {
	return {
		promptsIncluded: includePrompts,
		items: items.map(i => ({
			id: i.id,
			kind: i.kind,
			title: i.kind === 'create-skill' && !includePrompts ? 'Create a skill for a repeated task' : i.title,
			evidence: i.evidence,
		})),
	};
}

interface ApplyOptions { apply: string; write?: boolean; pr?: boolean }

/** `--apply <id>`: dry-run preview, `--write`, or `--pr`. */
function runApply(items: BacklogItem[], options: ApplyOptions, cwd: string): void {
	const item = items.find(i => i.id === options.apply);
	if (!item) {
		process.stderr.write(`No backlog item with id "${sanitizeForDisplay(String(options.apply))}". Run \`backlog\` to list ids.\n`);
		process.exitCode = 1;
		return;
	}
	if (options.pr) {
		try {
			const run = (cmd: 'git' | 'gh', args: string[]) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
			const pr = openBacklogPr(item, cwd, run);
			process.stdout.write(`Opened ${pr.url ?? `a pull request from ${pr.branch}`}\n`);
		} catch (err) {
			process.stderr.write(`backlog --pr failed: ${sanitizeForDisplay(err instanceof Error ? err.message : String(err))}\n`);
			process.exitCode = 1;
		}
		return;
	}
	const changeSet = item.apply();
	const result = writeChangeSet(changeSet, cwd, { dryRun: !options.write });
	process.stdout.write(`${sanitizeForDisplay(item.title)}\n${describeChangeSet({ changes: result.applied, notes: changeSet.notes })}\n`);
	for (const s of result.skipped) { process.stdout.write(`skipped: ${s}\n`); }
	process.stdout.write(result.dryRun
		? '\nDry run: nothing was written. Re-run with --write to apply, then review with git diff.\n'
		: `\nWrote ${result.applied.length} change(s). Review with git diff before committing.\n`);
}

export const backlogCommand = new Command('backlog')
	.description('Optimization backlog: turn insights into reviewable changes (skill scaffolds, unused MCP/skill removal, memory promotion)')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--include-prompts', 'Include prompt-derived skill names in --json output')
	.option('--server', "Also read this repository's server-side Copilot memories (requires network and the GitHub CLI)")
	.option('--repo <owner/name>', "Repository to read server memories for (default: this checkout's origin remote)")
	.option('--window <days>', `Look-back window in days for unused tools (default: ${DEFAULT_WINDOW_DAYS})`, String(DEFAULT_WINDOW_DAYS))
	.option('--apply <id>', 'Plan the change for one backlog item and print it (dry run)')
	.option('--write', 'With --apply: actually write the planned files (inside the current directory only)')
	.option('--pr', 'With --apply: write the change on a new branch, commit, push and open a pull request with the GitHub CLI (never merges)')
	.action(async (options) => {
		const cwd = process.cwd();
		const windowDays = Math.max(1, parseInt(options.window ?? '', 10) || DEFAULT_WINDOW_DAYS);

		const files = await discoverSessionFiles();
		const stats = files.length > 0 ? await calculateUsageAnalysisStats(files, { includeRepeatedTasks: true }) : null;
		const tools = mergeAvailableToolEntries({
			mcpJson: buildMcpEntriesFromJson([cwd]),
			skills: discoverSkillEntries([cwd]),
		});
		const curation = tools.length > 0 || stats
			? analyzeToolCuration(tools, stats?.last30Days ?? createEmptyUsageAnalysisPeriod(), windowDays)
			: null;
		const serverMemories = options.server || options.repo
			? await buildServerMemoriesAnalysis(cwd, options.repo, 100)
			: undefined;

		const items = collectBacklog({ workspaceRoot: cwd, repeatedTasks: stats?.repeatedTasks, curation, serverMemories });

		if (options.apply) {
			runApply(items, options, cwd);
			return;
		}

		if (shouldOutputJson(options)) {
			process.stdout.write(JSON.stringify(toBacklogJson(items, Boolean(options.includePrompts))));
			return;
		}
		if (items.length === 0) {
			process.stdout.write('\nOptimization backlog is empty: no repeated tasks, unused tools or promotable memories found.\n');
			return;
		}
		process.stdout.write(`\nOptimization backlog (${items.length})\n${'='.repeat(50)}\n`);
		for (const i of items) {
			process.stdout.write(`\n[${i.id}] ${sanitizeForDisplay(i.title)}\n  ${sanitizeForDisplay(i.evidence)}\n`);
		}
		process.stdout.write('\nPreview one with: backlog --apply <id>   (add --write to apply)\n');
	});
