/**
 * `work-items` command — agent sessions of the recent window grouped into work items (pull
 * request, issue or branch) across editors, via the shared `src/workItemCollector.ts`.
 *
 * With `--json` it emits the stable machine-readable payload the GitHub Action consumes
 * (`buildWorkItemsJsonPayload()` in `src/workItemsViewBuilder.ts`); see
 * docs/specs/pr-ai-cost-action.md. Unfiltered, that payload is a superset of the Work webview's
 * `WorkItemsViewData`, which is how the Visual Studio extension renders the view from this
 * command (`CliBridge.GetWorkItemsJsonAsync`); keep it that way. Per-session cost comes from the shared
 * `calculateEstimatedCost()`, exact Copilot billing from the session's nano-AIU, and the
 * correction count from the shared usage analysis — no host-side reimplementation.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import {
	discoverSessionFiles,
	processSessionFileForViews,
	mayHaveActivitySince,
	createSessionActivityLookup,
	sessionActivityTime,
	getSessionMeta,
	sessionVersion,
	effectiveTokens,
	fmt,
	formatTokens,
	modelPricing,
	analyzeSessionUsageShared,
} from '../helpers';
import { runWithConcurrency } from '../analysis';
import { getEcosystems, statSessionFile } from '../sessionProcessing';
import { shouldOutputJson } from '../commandUtils';
import { ProgressTracker } from '../progress';
import { collectWorkItemReport, type WorkItemSessionInput } from '../../../src/workItemCollector';
import {
	buildWorkItemsJsonPayload,
	workItemRepositoryLabel,
	WORK_ITEMS_WINDOW_DAYS,
	type WorkItemsJsonPayload,
} from '../../../src/workItemsViewBuilder';
import { resolveSessionAttributes, createSessionAttributesCache } from '../../../src/sessionRepository';
import { calculateEstimatedCost } from '../../../src/tokenEstimation';
import type { CorrectionCounts } from '../../../src/types';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

type WorkItemsOptions = {
	json?: boolean;
	window?: string;
	repository?: string;
	pr?: string;
};

export const workItemsCommand = new Command('work-items')
	.description('Group recent agent sessions into work items (PR / issue / branch); --json is the payload the GitHub Action consumes')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--window <days>', 'How many days back to include sessions', String(WORK_ITEMS_WINDOW_DAYS))
	.option('--repository <owner/name>', 'Only work items of this repository')
	.option('--pr <number>', 'Only work items linked to this pull request / issue number')
	.action(async (options: WorkItemsOptions) => {
		const json = shouldOutputJson(options);
		const now = new Date();
		const windowDays = parseWindowDays(options.window);
		const pr = options.pr !== undefined ? Number.parseInt(options.pr, 10) : undefined;

		const progress = new ProgressTracker(json);
		progress.show('Scanning for session files...');
		const files = await discoverSessionFiles();
		const cutoff = new Date(now.getTime() - windowDays * 86_400_000);
		const inWindow = await runWithConcurrency(files, async (file) => (await mayHaveActivitySince(file, cutoff)) ? file : null);
		progress.update(`Grouping ${inWindow.filter((f): f is string => !!f).length} session(s)...`);

		const report = await collectWorkItemsForFiles(inWindow.filter((f): f is string => !!f), now);
		const payload = buildWorkItemsJsonPayload(report, now, windowDays, { repository: options.repository, pr });

		if (json) {
			process.stdout.write(JSON.stringify(payload));
			return;
		}
		printTextReport(payload);
	});

function parseWindowDays(raw: string | undefined): number {
	const n = Number.parseInt(raw ?? '', 10);
	return Number.isFinite(n) && n > 0 ? Math.min(n, 365) : WORK_ITEMS_WINDOW_DAYS;
}

/** Parse and group the given sessions into a work-item report (shared src/ code only). Exported for tests. */
export async function collectWorkItemsForFiles(files: string[], now: Date) {
	const ecosystems = getEcosystems();
	const walkCache = createSessionAttributesCache();
	const inputs = await runWithConcurrency(files, async (file): Promise<WorkItemSessionInput | null> => {
		try {
			return await workItemInputForFile(ecosystems, walkCache, file);
		} catch {
			return null;
		}
	});
	return collectWorkItemReport(ecosystems, inputs.filter((i): i is WorkItemSessionInput => !!i), { now });
}

/** Title, repository and activity times of one session: the owning adapter's metadata, else a content scan. */
async function sessionIdentity(
	ecosystems: ReturnType<typeof getEcosystems>,
	walkCache: ReturnType<typeof createSessionAttributesCache>,
	file: string,
): Promise<{ title?: string; repository?: string; firstInteraction: string | null; lastInteraction: string | null }> {
	const meta = await getSessionMeta(file);
	if (meta) {
		return { title: meta.title, firstInteraction: meta.firstInteraction, lastInteraction: meta.lastInteraction };
	}
	// File-based sessions no adapter owns (Copilot Chat, Copilot CLI, JetBrains): title and
	// repository come from the content scan, and the file's own mtime is its last activity, by
	// the same rule the other views use (sessionActivityTime). Without it every such item would
	// have no activity time and be classed as stale.
	const attributes = await resolveSessionAttributes(ecosystems, file, undefined, walkCache);
	const lastActivity = await statSessionFile(file)
		.then(async stats => (await sessionActivityTime(createSessionActivityLookup(file), stats.mtime)).toISOString())
		.catch(() => null);
	return { title: attributes?.title, repository: attributes?.repository || undefined, firstInteraction: null, lastInteraction: lastActivity };
}

/** One session's collector input: parse, adapter metadata, repository/title and cost signals. */
async function workItemInputForFile(
	ecosystems: ReturnType<typeof getEcosystems>,
	walkCache: ReturnType<typeof createSessionAttributesCache>,
	file: string,
): Promise<WorkItemSessionInput | null> {
	const data = await processSessionFileForViews(file, false, walkCache);
	if (!data) { return null; }
	const identity = await sessionIdentity(ecosystems, walkCache, file);
	return {
		sessionFile: file,
		editor: data.editorSource,
		title: identity.title,
		repository: data.repository || identity.repository || undefined,
		firstInteraction: identity.firstInteraction,
		lastInteraction: identity.lastInteraction,
		tokens: effectiveTokens(data),
		interactions: data.interactions,
		costUsd: calculateEstimatedCost(data.modelUsage, modelPricing),
		...(data.copilotNanoAiu > 0 ? { copilotCredits: data.copilotNanoAiu / 1e9 } : {}),
		...await correctionCount(file),
	};
}

/** The session's detected correction moments, via the shared (memoised) usage analysis. */
async function correctionCount(file: string): Promise<{ corrections?: number }> {
	try {
		const version = await sessionVersion(file, await statSessionFile(file)).catch(() => undefined);
		const { analysis, failed } = await analyzeSessionUsageShared(file, version);
		if (failed) { return {}; }
		const counts = analysis.correctionCounts;
		return counts ? { corrections: totalCorrectionMoments(counts) } : {};
	} catch {
		return {};
	}
}

function totalCorrectionMoments(counts: CorrectionCounts): number {
	return counts.userCorrections + counts.editRetries + counts.editSelfCorrections
		+ counts.toolErrors + counts.toolErrorsRetried + counts.agentSelfCorrections
		+ counts.escalatedUserCorrections;
}

function printTextReport(payload: WorkItemsJsonPayload): void {
	console.log(chalk.bold.cyan(`\n🧩 Work Items (last ${payload.windowDays} days)\n`));
	if (payload.repository) { console.log(chalk.dim(`  Repository: ${sanitizeForDisplay(workItemRepositoryLabel(payload.repository))}`)); }
	if (payload.pr !== undefined) { console.log(chalk.dim(`  PR / issue: #${payload.pr}`)); }
	if (payload.items.length === 0) {
		console.log(chalk.yellow('  No work items found in this window.'));
		return;
	}
	for (const item of payload.items) {
		const cost = item.costUsd !== undefined ? chalk.green(`  ~$${item.costUsd.toFixed(4)}`) : '';
		console.log(`  ${chalk.bold(sanitizeForDisplay(item.title))}  ${chalk.dim(`[${item.status}${item.confidence === 'weak' ? ', weak' : ''}]`)}`);
		console.log(`    ${item.sessions.length} session(s) · ${fmt(item.interactions)} interactions · ${formatTokens(item.tokens)} tokens${cost}`);
		console.log(chalk.dim(`    ${item.editors.map(sanitizeForDisplay).join(', ')}${item.branches.length ? ` · ${item.branches.map(sanitizeForDisplay).join(', ')}` : ''}`));
	}
	const t = payload.totals;
	console.log(chalk.dim(`\n  Total: ${t.sessions} sessions · ${fmt(t.interactions)} interactions · ${formatTokens(t.tokens)} tokens` +
		(t.costUsd !== undefined ? ` · ~$${t.costUsd.toFixed(4)}` : '') +
		(t.copilotCredits !== undefined ? ` · ${t.copilotCredits.toFixed(2)} AI credits` : '') +
		(t.corrections !== undefined ? ` · ${t.corrections} corrections` : '') +
		` · ${payload.ungroupedCount} ungrouped session(s)`));
	console.log(chalk.dim(`\nLast updated: ${payload.lastUpdated}\n`));
}
