/**
 * `usage` command - Show token usage for today, current month, and last 30 days.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { discoverSessionFiles, calculateDetailedStats, fmt, formatTokens, modelPricing } from '../helpers';
import { ProgressTracker } from '../progress';
import type { PeriodStats, ModelUsage } from '../../../src/types';
import { getModelTier } from '../../../src/tokenEstimation';
import { shouldOutputJson } from '../commandUtils';
import { budgetFromDetailedStats, createDetailsPayload, createNoSessionsDetailsPayload } from './payloads';
import { formatBudgetProgress, type BudgetStatus } from '../../../src/budgets';
import { periodTotalCost } from '../../../src/statusBarText';
import { unpricedTokensToShow } from '../../../src/unpricedUsage';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

export const usageCommand = new Command('usage')
	.description('Show token usage for today, current month, last month, and last 30 days')
	.option('-m, --models', 'Show per-model token breakdown')
	.option('-c, --cost', 'Show estimated cost breakdown')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.action(async (options) => {
		const json = shouldOutputJson(options);
		const progress = new ProgressTracker(json);
		progress.show('Scanning for session files...');
		const files = await discoverSessionFiles();
		progress.done();

		if (files.length === 0) {
			await reportWithoutSessions(json);
			return;
		}

		const stats = await calculateStats(files, options);
		const budget = budgetFromDetailedStats(stats);

		if (json) {
			// Machine-readable output: emit pure JSON to stdout and exit
			process.stdout.write(JSON.stringify(createDetailsPayload(stats, budget)));
			return;
		}

		// Human-readable output
		console.log(chalk.bold.cyan('\n📊 Copilot Token Tracker - Usage Report\n'));

		const periods: { label: string; emoji: string; stats: PeriodStats }[] = [
			{ label: 'Today', emoji: '📅', stats: stats.today },
			{ label: 'This Month', emoji: '📆', stats: stats.month },
			{ label: 'Last Month', emoji: '🗓️', stats: stats.lastMonth },
			{ label: 'Last 30 Days', emoji: '📈', stats: stats.last30Days },
		];

		for (const period of periods) {
			printPeriodStats(period.label, period.emoji, period.stats, options);
		}

		printBudget(budget);

		console.log(chalk.dim(`Last updated: ${stats.lastUpdated.toLocaleString()}\n`));
	});

/** No session files: the budget is still reported so scripts see a stable shape, and so is Copilot usage from elsewhere. */
async function reportWithoutSessions(json: boolean): Promise<void> {
	const stats = await calculateDetailedStats([]);
	if (json) {
		process.stdout.write(JSON.stringify(createNoSessionsDetailsPayload(stats)));
		return;
	}
	console.log(chalk.yellow('⚠️  No session files found.'));
	if (!stats.month.untrackedCopilotCostUsd) { return; }
	console.log(chalk.bold('\n📆 This Month'));
	printCopilotCost(stats.month);
	console.log();
	printBudget(budgetFromDetailedStats(stats));
}

/** Prints the monthly budget state, when a budget is configured. */
function printBudget(budget: BudgetStatus | null): void {
	if (!budget) { return; }
	const stateText = budget.state === 'exceeded' ? chalk.red('exceeded')
		: budget.state === 'warning' ? chalk.yellow('warning')
		: chalk.green('ok');
	console.log(chalk.bold('💰 Budget (this month)'));
	console.log(chalk.dim('─'.repeat(55)));
	console.log(`  ${budget.kind === 'cost' ? 'Cost' : 'Tokens'}:  ${chalk.bold(formatBudgetProgress(budget))}  ${chalk.dim(`(${budget.pct.toFixed(1)}%)`)}  ${stateText}`);
	console.log(chalk.dim(`  warn ≥ ${budget.warningThresholdPct}% · exceeded ≥ ${budget.exceededThresholdPct}%`));
	console.log();
}

/** Calculate detailed stats (quiet when --json is set). */
async function calculateStats(files: string[], options: { json?: boolean }) {
	const json = shouldOutputJson(options);
	const progress = new ProgressTracker(json);
	progress.show('Calculating token usage...');
	const stats = await calculateDetailedStats(files, (completed, total) => {
		progress.update(`Processing: ${completed}/${total} files`);
	});
	progress.done();
	return stats;
}

function printCopilotCost(stats: PeriodStats): void {
	console.log(`  Estimated cost (UBB):  ${chalk.green('$' + (stats.estimatedCostCopilot ?? 0).toFixed(4))}  ${chalk.dim('(Copilot AI Credits)')}`);
	if (stats.untrackedCopilotCostUsd) {
		console.log(chalk.dim(`    incl. $${stats.untrackedCopilotCostUsd.toFixed(2)} GitHub counted that is not in this machine's sessions`));
	}
}

/** The total across providers when another one than Copilot was used, and the tokens no cost line covers. */
function printAllProvidersCost(stats: PeriodStats): void {
	if (Object.keys(stats.billingGroupCosts ?? {}).some(group => group !== 'GitHub Copilot')) {
		console.log(`  Estimated cost (all):  ${chalk.green('$' + periodTotalCost(stats).toFixed(4))}  ${chalk.dim('(all providers, at API prices outside Copilot)')}`);
	}
	const leftOut = unpricedTokensToShow(stats);
	if (leftOut > 0) {
		console.log(chalk.dim(`  Cost leaves out ${formatTokens(leftOut)} tokens without a known price`));
	}
}

/** A period without local sessions; Copilot usage GitHub counted elsewhere can still give it a cost. */
function printPeriodWithoutSessions(stats: PeriodStats | undefined, options: { cost?: boolean }): void {
	if (options.cost && stats?.estimatedCostCopilot) {
		console.log(chalk.dim('  No local sessions in this period'));
		printCopilotCost(stats);
	} else {
		console.log(chalk.dim('  No activity in this period'));
	}
	console.log();
}

function printPeriodStats(
	label: string,
	emoji: string,
	stats: PeriodStats,
	options: { models?: boolean; cost?: boolean }
): void {
	console.log(chalk.bold(`${emoji} ${label}`));
	console.log(chalk.dim('─'.repeat(55)));

	if (!stats || stats.sessions === 0) {
		printPeriodWithoutSessions(stats, options);
		return;
	}

	console.log(`  Sessions:              ${chalk.bold(fmt(stats.sessions))}`);
	console.log(`  Avg interactions/sess: ${chalk.bold(stats.avgInteractionsPerSession.toFixed(1))}`);
	console.log(`  Total tokens:          ${chalk.bold.yellow(formatTokens(stats.tokens))}`);
	if (stats.thinkingTokens > 0) {
		console.log(`  Thinking tokens:       ${chalk.dim(formatTokens(stats.thinkingTokens))} (included in total)`);
	}
	console.log(`  Avg tokens/session:    ${chalk.bold(formatTokens(stats.avgTokensPerSession))}`);

	if (options.cost) {
		if ((stats.estimatedCostCopilot ?? 0) > 0) { printCopilotCost(stats); }
		printAllProvidersCost(stats);
	}

	// Model breakdown
	if (options.models && Object.keys(stats.modelUsage).length > 0) {
		console.log();
		console.log(chalk.dim('  Model Breakdown:'));
		const models = Object.entries(stats.modelUsage)
			.sort((a, b) => (b[1].inputTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].outputTokens));

		for (const [model, usage] of models) {
			const total = usage.inputTokens + usage.outputTokens;
			const tier = getModelTier(model, modelPricing);
			const tierBadge = tier === 'premium'
				? chalk.yellow(' ⭐')
				: tier === 'standard'
					? chalk.dim(' ○')
					: '';
			console.log(`    ${(sanitizeForDisplay(model) + tierBadge).padEnd(35)} ${formatTokens(usage.inputTokens).padStart(8)} in  ${formatTokens(usage.outputTokens).padStart(8)} out  ${formatTokens(total).padStart(8)} total`);
		}
	}

	// Editor breakdown
	if (Object.keys(stats.editorUsage).length > 1) {
		console.log();
		console.log(chalk.dim('  Editor Breakdown:'));
		const editors = Object.entries(stats.editorUsage)
			.sort((a, b) => b[1].tokens - a[1].tokens);
		for (const [editor, usage] of editors) {
			console.log(`    ${sanitizeForDisplay(editor).padEnd(25)} ${fmt(usage.sessions).padStart(5)} sessions  ${formatTokens(usage.tokens).padStart(8)} tokens`);
		}
	}

	console.log();
}
