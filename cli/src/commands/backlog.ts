/**
 * `backlog` command — the optimization backlog: insight-engine findings (repeated
 * tasks, tool curation, Copilot memory files) turned into reviewable, one-click
 * changes, built by the shared `buildOptimizationBacklog()` in
 * src/optimizationBacklog.ts (the same module the extension will use).
 *
 *   backlog                       list the backlog items for the current workspace
 *   backlog --json                machine-readable list (hosts render from this payload)
 *   backlog --apply <id> --dry-run   print the planned ChangeSet, write nothing
 *   backlog --apply <id>          write the ChangeSet — only inside the current workspace;
 *                                 removed entries are preserved (.bak / commented-out /
 *                                 SKILL.md.disabled), never silently deleted
 *   backlog --apply <id> --pr     apply, then commit on a new branch and open a PR via
 *                                 `gh` — never merges, never commits to main
 *
 * See docs/features/OPTIMIZATION-BACKLOG.md for the data flow and safety rules.
 */
import { execFileSync } from 'child_process';
import { Command } from 'commander';
import { discoverSessionFiles, calculateUsageAnalysisStats } from '../helpers';
import { shouldOutputJson } from '../commandUtils';
import { createEmptyUsageAnalysisPeriod } from '../analysis';
import {
	buildMcpEntriesFromJson,
	discoverSkillEntries,
	analyzeToolCuration,
	mergeAvailableToolEntries,
} from '../../../src/toolCuration';
import { discoverAllMemoryFiles, analyzeMemoryFiles, DEFAULT_STALE_DAYS, DEFAULT_LARGE_FILE_BYTES } from '../../../src/copilotMemoryFiles';
import {
	applyChangeSet,
	buildOptimizationBacklog,
	findBacklogItem,
	formatChangeSet,
	groupBacklogByKind,
	redactChangeSet,
	toBacklogItemView,
	type AppliedEdit,
	type BacklogItemView,
	type ChangeSet,
	type OptimizationBacklogItem,
} from '../../../src/optimizationBacklog';

const DEFAULT_WINDOW_DAYS = 30;

/**
 * Run an external command, returning its trimmed stdout — possibly empty — or null
 * when the binary is missing or the command failed. (Empty output is a success:
 * `git add` prints nothing.)
 */
export type RunCommand = (command: string, args: string[], cwd: string) => string | null;

export const defaultRunCommand: RunCommand = (command, args, cwd) => {
	try {
		return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return null;
	}
};

/**
 * The workspace the backlog applies to: the git toplevel when inside a repository,
 * otherwise the current working directory. All `--apply` writes are confined to it.
 */
export function resolveWorkspaceRoot(cwd: string, run: RunCommand = defaultRunCommand): string {
	return run('git', ['rev-parse', '--show-toplevel'], cwd) || cwd;
}

// ---------------------------------------------------------------------------
// Payloads and formatting (exported for tests)
// ---------------------------------------------------------------------------

export interface BacklogPayload {
	workspaceRoot: string;
	count: number;
	items: BacklogItemView[];
	groups: Record<string, BacklogItemView[]>;
}

/** The `--json` payload: the item list plus a per-kind grouping, straight from the shared module. */
export function createBacklogPayload(workspaceRoot: string, items: readonly OptimizationBacklogItem[]): BacklogPayload {
	const views = items.map(toBacklogItemView);
	const groups: Record<string, BacklogItemView[]> = {};
	for (const [kind, list] of Object.entries(groupBacklogByKind(items))) {
		groups[kind] = list.map(toBacklogItemView);
	}
	return { workspaceRoot, count: views.length, items: views, groups };
}

/** The human-readable listing; an empty backlog gets a friendly empty state. */
export function formatBacklogReport(workspaceRoot: string, items: readonly OptimizationBacklogItem[]): string {
	const lines: string[] = ['', `Optimization backlog — ${items.length} item(s) for ${workspaceRoot}`, '='.repeat(60), ''];
	if (items.length === 0) {
		lines.push('Nothing actionable right now: no repeated-task skill candidates, unused MCP servers,');
		lines.push('unused skills or promotable memory files were found. Run with --apply <id> to remediate an item.');
		return lines.join('\n');
	}
	for (const [kind, list] of Object.entries(groupBacklogByKind(items))) {
		if (list.length === 0) { continue; }
		lines.push(`${kind} (${list.length}):`);
		for (const item of list) {
			lines.push(`  ${item.id}`);
			lines.push(`    ${item.title}`);
			lines.push(`    ${item.evidence}`);
		}
		lines.push('');
	}
	lines.push('Review a change without writing:  --apply <id> --dry-run');
	lines.push('Apply inside this workspace:      --apply <id>');
	lines.push('Apply and open a PR (never merges): --apply <id> --pr');
	return lines.join('\n');
}

export interface ApplyPayload {
	item: BacklogItemView;
	dryRun: boolean;
	changeSet: ChangeSet;
	applied: AppliedEdit[];
}

/** The `--apply ... --json` payload; ChangeSet content is redacted unless prompts were opted in. */
export function createApplyPayload(item: OptimizationBacklogItem, result: ApplyResult, includePrompts: boolean): ApplyPayload {
	return {
		item: toBacklogItemView(item),
		dryRun: result.dryRun,
		changeSet: includePrompts ? result.changeSet : redactChangeSet(result.changeSet),
		applied: result.applied,
	};
}

/** Resolve the --apply id against the backlog; the error lists the available ids. */
export function resolveApplyTarget(items: readonly OptimizationBacklogItem[], id: string): { item: OptimizationBacklogItem } | { error: string } {
	const item = findBacklogItem(items, id);
	if (item) { return { item }; }
	const available = items.map(i => i.id).join('\n  ');
	return { error: `No backlog item with id '${id}'. Available ids:\n  ${available || '(none — the backlog is empty)'}` };
}

export interface ApplyResult {
	changeSet: ChangeSet;
	applied: AppliedEdit[];
	dryRun: boolean;
}

/**
 * Plan (dry run) and optionally write one backlog item. The shared applyChangeSet
 * re-validates every path against the workspace root, so nothing is written outside
 * the current workspace even if the ChangeSet were crafted.
 */
export function applyBacklogItem(workspaceRoot: string, item: OptimizationBacklogItem, options: { dryRun?: boolean }): ApplyResult {
	const changeSet = item.plan();
	const applied = applyChangeSet(workspaceRoot, changeSet, { dryRun: options.dryRun });
	return { changeSet, applied, dryRun: options.dryRun === true };
}

// ---------------------------------------------------------------------------
// --pr: commit on a new branch and open a PR via gh (never merges, never main)
// ---------------------------------------------------------------------------

export interface PrOutcome {
	ok: boolean;
	url?: string;
	error?: string;
	log: string[];
}

/** Turn a backlog id into a branch-safe slug. */
export function slugifyId(id: string): string {
	return id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
}

/**
 * Open a PR for an applied backlog item. Safety rules: refuses to commit on
 * main/master; commits only on a fresh `feat/optimization-backlog-*` branch; opens
 * the PR with `gh pr create` and never merges. Every command run is recorded in
 * `log` so the caller can print exactly what happened.
 */
export function openBacklogPr(workspaceRoot: string, item: OptimizationBacklogItem, changeSet: ChangeSet, applied: readonly AppliedEdit[], run: RunCommand = defaultRunCommand): PrOutcome {
	const log: string[] = [];
	// step() returns the command's (possibly empty) stdout, or null when it failed.
	const step = (command: string, args: string[]): string | null => {
		const out = run(command, args, workspaceRoot);
		log.push(`$ ${command} ${args.join(' ')}${out ? `\n${out}` : ''}`);
		return out;
	};
	const fail = (error: string): PrOutcome => ({ ok: false, error, log });

	const branch = step('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
	if (branch === null) { return fail('not inside a git repository — nothing to commit to'); }
	if (branch === 'main' || branch === 'master') {
		return fail(`refusing to commit directly to '${branch}': switch to a feature branch first (the PR flow never commits to main)`);
	}

	const newBranch = `feat/optimization-backlog-${slugifyId(item.id)}`;
	if (step('git', ['checkout', '-b', newBranch]) === null) {
		// The branch may already exist from an earlier --pr run; reuse it.
		if (step('git', ['checkout', newBranch]) === null) {
			return fail(`could not create or check out branch '${newBranch}'`);
		}
	}

	const files = [...new Set(applied.flatMap(a => [a.path, ...(a.toPath ? [a.toPath] : [])]))];
	if (files.length === 0) { return fail('the ChangeSet wrote no files — nothing to commit'); }
	if (step('git', ['add', '--', ...files]) === null) { return fail('git add failed'); }
	const dirty = step('git', ['status', '--porcelain', '--', ...files]);
	if (dirty === null) { return fail('git status failed'); }
	if (dirty === '') { return { ok: true, log, url: undefined }; } // already committed, nothing new

	const message = [
		`feat: apply optimization backlog item ${item.id}`,
		'',
		item.title,
		'',
		item.evidence,
		'',
		'Planned ChangeSet:',
		formatChangeSet(changeSet),
		'',
		'Generated by ai-engineering-fluency (backlog --apply --pr).',
	].join('\n');
	if (step('git', ['commit', '-m', message]) === null) { return fail('git commit failed'); }
	if (step('git', ['push', '-u', 'origin', newBranch]) === null) { return fail(`git push failed — is there an 'origin' remote and are you authenticated?`); }

	const body = [
		`Applies optimization backlog item \`${item.id}\` (\`${item.kind}\`).`,
		'',
		`**${item.title}**`,
		'',
		item.evidence,
		'',
		'Planned ChangeSet (dry-run output):',
		'',
		'```',
		formatChangeSet(changeSet),
		'```',
		'',
		'Part of #2806. Removed entries are preserved (.bak / commented-out / SKILL.md.disabled) — nothing is silently deleted.',
		'',
		'Generated by ai-engineering-fluency (backlog --apply --pr).',
	].join('\n');
	const created = step('gh', ['pr', 'create', '--title', `feat: ${item.title}`, '--body', body, '--json', 'url']);
	const url = parsePrUrl(created) ?? parsePrUrl(step('gh', ['pr', 'view', newBranch, '--json', 'url', '--jq', '.url']));
	if (!url) { return fail('gh pr create/view failed — is the GitHub CLI installed and authenticated?'); }
	return { ok: true, url, log };
}

/** Extract the PR url from `gh ... --json url` output, or from plain stdout containing a URL. */
export function parsePrUrl(output: string | null | undefined): string | undefined {
	if (!output) { return undefined; }
	try {
		const parsed = JSON.parse(output) as { url?: unknown };
		if (typeof parsed.url === 'string' && parsed.url) { return parsed.url; }
	} catch {
		// not JSON — fall through to the URL scan
	}
	const match = /https:\/\/\S+\/pull\/\d+/.exec(output);
	return match ? match[0] : undefined;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/** Validate the flag combinations that make no sense; returns an error message or null. */
function invalidFlagCombo(options: { apply?: string; dryRun?: boolean; pr?: boolean }): string | null {
	if (options.dryRun && !options.apply) { return '--dry-run only makes sense together with --apply <id>'; }
	if (options.pr && !options.apply) { return '--pr only makes sense together with --apply <id>'; }
	if (options.pr && options.dryRun) { return '--pr cannot be combined with --dry-run: a dry run writes nothing, so there is nothing to open a PR for'; }
	return null;
}

/**
 * Gather the same insight-engine outputs the other commands use, then let the
 * shared module build the backlog — no per-host logic here.
 */
async function gatherBacklogItems(workspaceRoot: string, windowDays: number): Promise<OptimizationBacklogItem[]> {
	const files = await discoverSessionFiles();
	const stats = files.length > 0 ? await calculateUsageAnalysisStats(files, { includeRepeatedTasks: true }) : null;
	const availableTools = mergeAvailableToolEntries({
		mcpJson: buildMcpEntriesFromJson([workspaceRoot]),
		skills: discoverSkillEntries([workspaceRoot]),
	});
	const curation = availableTools.length > 0
		? analyzeToolCuration(availableTools, stats?.last30Days ?? createEmptyUsageAnalysisPeriod(), windowDays)
		: null;
	const memoryFiles = analyzeMemoryFiles(discoverAllMemoryFiles(), { staleDays: DEFAULT_STALE_DAYS, largeFileBytes: DEFAULT_LARGE_FILE_BYTES });
	return buildOptimizationBacklog(
		{ repeatedTasks: stats?.repeatedTasks ?? null, curation, memoryFiles },
		{ workspaceRoot },
	);
}

/** Print one apply result, human-readable or as redacted JSON. */
function printApplyResult(item: OptimizationBacklogItem, result: ApplyResult, options: { json?: boolean; includePrompts?: boolean }): void {
	if (shouldOutputJson(options)) {
		process.stdout.write(JSON.stringify(createApplyPayload(item, result, Boolean(options.includePrompts))));
		return;
	}
	process.stdout.write(result.dryRun ? 'Dry run — no files written.\n' : 'Applied.\n');
	process.stdout.write(`${formatChangeSet(result.changeSet)}\n`);
	for (const a of result.applied) {
		process.stdout.write(`  ${result.dryRun ? 'would write' : 'wrote'} ${a.path}${a.toPath ? ` -> ${a.toPath}` : ''} (${a.bytes} bytes)\n`);
	}
}

/** Open the PR for an applied item when --pr was passed; reports failures on stderr. */
function maybeOpenPr(workspaceRoot: string, item: OptimizationBacklogItem, result: ApplyResult, enabled: boolean): void {
	if (!enabled) { return; }
	const pr = openBacklogPr(workspaceRoot, item, result.changeSet, result.applied);
	process.stdout.write(`${pr.log.join('\n')}\n`);
	if (!pr.ok) {
		process.stderr.write(`Could not open a PR: ${pr.error}\n`);
		process.exitCode = 1;
		return;
	}
	if (pr.url) { process.stdout.write(`Opened PR: ${pr.url}\n`); }
}

/** Print one apply result (human or JSON) and optionally open the PR. */
function runApply(workspaceRoot: string, items: readonly OptimizationBacklogItem[], options: { apply: string; dryRun?: boolean; pr?: boolean; json?: boolean; includePrompts?: boolean }): void {
	const target = resolveApplyTarget(items, options.apply);
	if ('error' in target) {
		process.stderr.write(`${target.error}\n`);
		process.exitCode = 1;
		return;
	}
	let result: ApplyResult;
	try {
		result = applyBacklogItem(workspaceRoot, target.item, { dryRun: options.dryRun === true });
	} catch (err) {
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
		return;
	}
	printApplyResult(target.item, result, options);
	maybeOpenPr(workspaceRoot, target.item, result, options.pr === true);
}

export const backlogCommand = new Command('backlog')
	.description('List optimization backlog items (skill candidates, unused MCP servers/skills, memory files) with one-click remediation plans')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--include-prompts', 'Include prompt/memory text in --json ChangeSet output (off by default: JSON tends to end up in files and logs)')
	.option('--apply <id>', 'Apply the backlog item with this id; writes files only inside the current workspace')
	.option('--dry-run', 'With --apply: print the planned ChangeSet without writing anything')
	.option('--pr', 'With --apply: commit the applied changes on a new branch and open a PR via gh (never merges, never commits to main)')
	.option('--window <days>', `Look-back window in days for tool curation (default: ${DEFAULT_WINDOW_DAYS})`, String(DEFAULT_WINDOW_DAYS))
	.action(async (options) => {
		const invalid = invalidFlagCombo(options);
		if (invalid) {
			process.stderr.write(`${invalid}\n`);
			process.exitCode = 1;
			return;
		}
		const workspaceRoot = resolveWorkspaceRoot(process.cwd());
		const windowDays = Math.max(1, parseInt(options.window ?? String(DEFAULT_WINDOW_DAYS), 10) || DEFAULT_WINDOW_DAYS);
		const items = await gatherBacklogItems(workspaceRoot, windowDays);

		if (options.apply) {
			runApply(workspaceRoot, items, { apply: String(options.apply), dryRun: options.dryRun === true, pr: options.pr === true, json: options.json === true, includePrompts: options.includePrompts === true });
			return;
		}
		if (shouldOutputJson(options)) {
			process.stdout.write(JSON.stringify(createBacklogPayload(workspaceRoot, items)));
		} else {
			process.stdout.write(formatBacklogReport(workspaceRoot, items));
		}
	});
