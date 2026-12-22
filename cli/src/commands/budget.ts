/**
 * `budget` command - show and set the per-user monthly budget and burn-rate alerts (issue #2804).
 *
 * Budget config lives in the CLI config file (~/.ai-engineering-fluency/cli-config.json, see
 * ../config.ts); all computation goes through the shared src/budgets.ts and
 * src/anomalyDetection.ts — nothing is reimplemented here.
 *
 *   budget                 show configured limits plus this month's spend and any anomalies
 *   budget --json          machine-readable version of the show output
 *   budget set ...         write limits/thresholds into the config file
 *   budget clear ...       remove limits from the config file
 */
import { Command } from 'commander';
import chalk from 'chalk';
import {
	discoverSessionFiles,
	calculateDetailedStats,
	calculateDailyStats,
	calculateUsageAnalysisStats,
	formatTokens,
} from '../helpers';
import { ProgressTracker } from '../progress';
import { shouldOutputJson } from '../commandUtils';
import { loadCliConfig, updateBudgetConfig } from '../config';
import {
	computeBudgetStatus,
	formatBudgetProgress,
	type BudgetConfig,
	type BudgetStatus,
} from '../../../src/budgets';
import { detectDayAnomaly, detectSessionAnomaly, type DayAnomaly, type SessionAnomaly } from '../../../src/anomalyDetection';
import { toUtcDayKey } from '../../../src/utils/dayKeys';
import type { DailyTokenStats, TodaySessionSummary } from '../../../src/types';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

interface SessionAnomalyEntry {
	file: string;
	title: string | null;
	editor: string;
	kind: SessionAnomaly['kind'];
	ratio: number;
	value: number;
	baseline: number;
}

interface BudgetReport {
	config: { budget?: BudgetConfig };
	tokensStatus: BudgetStatus | null;
	costStatus: BudgetStatus | null;
	/** The active budget (highest pct; cost wins ties), or null when nothing is configured. */
	budget: BudgetStatus | null;
	anomalies: { day: DayAnomaly | null; sessions: SessionAnomalyEntry[] };
	lastUpdated: string;
}

/** Today's day anomaly from the daily stats (UTC day keys, like the chart pipeline). */
function findDayAnomaly(daily: DailyTokenStats[], now: Date): DayAnomaly | null {
	const sorted = [...daily].sort((a, b) => a.date.localeCompare(b.date));
	const todayKey = toUtcDayKey(now);
	const idx = sorted.findIndex(d => d.date === todayKey);
	const todayTokens = idx >= 0 ? sorted[idx].tokens : 0;
	const previous = (idx >= 0 ? sorted.slice(0, idx) : sorted).map(d => d.tokens);
	return detectDayAnomaly(todayTokens, previous, { windowDays: 30 });
}

/** Per-session anomalies among the current month's sessions, strongest first (cap 5). */
function findSessionAnomalies(sessions: TodaySessionSummary[]): SessionAnomalyEntry[] {
	const usable = sessions
		.filter(s => s.totalTokens > 0)
		.sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
		.slice(0, 30);
	const anomalies: SessionAnomalyEntry[] = [];
	for (let i = 0; i < usable.length; i++) {
		const session = usable[i];
		const history = usable.filter((_, j) => j !== i).map(s => ({ tokens: s.totalTokens, durationMs: s.activeDurationMs }));
		const anomaly = detectSessionAnomaly(
			{ tokens: session.totalTokens, durationMs: session.activeDurationMs },
			history
		);
		if (anomaly) {
			anomalies.push({
				file: session.filePath,
				title: session.title,
				editor: session.editor,
				kind: anomaly.kind,
				ratio: anomaly.ratio,
				value: anomaly.value,
				baseline: anomaly.baseline,
			});
		}
	}
	anomalies.sort((a, b) => b.ratio - a.ratio);
	return anomalies.slice(0, 5);
}

/** Assembles the full budget report (budget status + anomalies) from session files. */
async function buildReport(json: boolean): Promise<BudgetReport> {
	const now = new Date();
	const progress = new ProgressTracker(json);
	progress.show('Scanning for session files...');
	const files = await discoverSessionFiles();
	progress.done();

	const config = loadCliConfig();
	const budgetConfig = config.budget ?? {};

	let tokensStatus: BudgetStatus | null = null;
	let costStatus: BudgetStatus | null = null;
	let budget: BudgetStatus | null = null;
	let day: DayAnomaly | null = null;
	let sessions: SessionAnomalyEntry[] = [];

	if (files.length > 0) {
		progress.show('Calculating token usage...');
		const stats = await calculateDetailedStats(files, (completed, total) => {
			progress.update(`Processing: ${completed}/${total} files`);
		});
		progress.done();
		const usage = {
			monthTokens: stats.month.tokens,
			monthCostUsd: stats.month.estimatedCostCopilot ?? 0,
			monthModelUsage: stats.month.modelUsage,
			now,
		};
		tokensStatus = computeBudgetStatus({ monthlyTokens: budgetConfig.monthlyTokens }, usage);
		costStatus = computeBudgetStatus({ monthlyCostUsd: budgetConfig.monthlyCostUsd }, usage);
		budget = computeBudgetStatus(budgetConfig, usage);

		const daily = await calculateDailyStats(files);
		day = findDayAnomaly(daily, now);

		const usageAnalysis = await calculateUsageAnalysisStats(files);
		sessions = findSessionAnomalies(usageAnalysis.recentSessions?.currentMonth ?? usageAnalysis.recentSessions?.last30 ?? []);
	} else {
		tokensStatus = computeBudgetStatus({ monthlyTokens: budgetConfig.monthlyTokens }, { monthTokens: 0, monthCostUsd: 0, now });
		costStatus = computeBudgetStatus({ monthlyCostUsd: budgetConfig.monthlyCostUsd }, { monthTokens: 0, monthCostUsd: 0, now });
		budget = computeBudgetStatus(budgetConfig, { monthTokens: 0, monthCostUsd: 0, now });
	}

	return {
		config: { ...(config.budget ? { budget: config.budget } : {}) },
		tokensStatus,
		costStatus,
		budget,
		anomalies: { day, sessions },
		lastUpdated: now.toISOString(),
	};
}

function stateLabel(state: BudgetStatus['state']): string {
	if (state === 'exceeded') { return chalk.red('exceeded'); }
	if (state === 'warning') { return chalk.yellow('warning'); }
	return chalk.green('ok');
}

function printStatusLine(label: string, status: BudgetStatus | null): void {
	if (!status) {
		console.log(`  ${label.padEnd(14)} ${chalk.dim('not set')}`);
		return;
	}
	const progressText = formatBudgetProgress(status);
	const pct = `${status.pct.toFixed(1)}%`;
	console.log(`  ${label.padEnd(14)} ${chalk.bold(progressText)} ${chalk.dim(`(${pct})`)} ${stateLabel(status.state)}`);
}

function printReport(report: BudgetReport): void {
	console.log(chalk.bold.cyan('\n💰 Budget & Alerts\n'));
	console.log(chalk.bold('Monthly budget (local calendar month)'));
	console.log(chalk.dim('─'.repeat(55)));
	printStatusLine('Tokens', report.tokensStatus);
	printStatusLine('Cost (USD)', report.costStatus);
	if (report.budget) {
		const thresholds = `warn ≥ ${report.budget.warningThresholdPct}%, exceeded ≥ ${report.budget.exceededThresholdPct}%`;
		console.log(`  ${chalk.dim(`Active budget: ${report.budget.kind} — ${thresholds}`)}`);
	} else {
		console.log(`  ${chalk.dim('No budget configured — set one with: ai-engineering-fluency budget set --tokens <n> | --cost <usd>')}`);
	}

	const { day, sessions } = report.anomalies;
	console.log();
	console.log(chalk.bold('Burn-rate anomalies (vs your own history)'));
	console.log(chalk.dim('─'.repeat(55)));
	if (day) {
		console.log(`  ${chalk.yellow('⚠')} Day: ${chalk.bold(formatTokens(day.value))} tokens today is ${chalk.bold(`${day.ratio}x`)} your ${day.windowDays}-day average (${formatTokens(Math.round(day.baseline))}/day)`);
	} else {
		console.log(`  ${chalk.dim('No day anomaly today (needs ≥7 baseline days)')}`);
	}
	if (sessions.length > 0) {
		for (const s of sessions) {
			const name = sanitizeForDisplay(s.title ?? s.file);
			const signal = s.kind === 'burn-rate' ? `${s.ratio}x your median burn rate` : `${s.ratio}x your median session total`;
			console.log(`  ${chalk.yellow('⚠')} Session: ${chalk.bold(name)} ${chalk.dim(`(${sanitizeForDisplay(s.editor)})`)} — ${signal}`);
		}
	} else {
		console.log(`  ${chalk.dim('No anomalous sessions in the current month')}`);
	}
	console.log();
	console.log(chalk.dim(`Last updated: ${new Date(report.lastUpdated).toLocaleString()}\n`));
}

interface SetOptions {
	tokens?: string;
	cost?: string;
	warningThreshold?: string;
	exceededThreshold?: string;
}

function parseNonNegativeInt(raw: string, flag: string): number | undefined {
	const n = Number(raw);
	if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
		process.stderr.write(`Invalid ${flag}: "${raw}" is not a non-negative integer\n`);
		process.exitCode = 1;
		return undefined;
	}
	return n;
}

function parseThreshold(raw: string, flag: string): number | undefined {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0 || n > 100) {
		process.stderr.write(`Invalid ${flag}: "${raw}" must be a percentage in (0, 100]\n`);
		process.exitCode = 1;
		return undefined;
	}
	return Math.round(n * 100) / 100;
}

/** Parses the `set` flags into a config patch. Returns null (after printing why) on invalid input. */
function parseSetOptions(options: SetOptions): Partial<BudgetConfig> | null {
	const patch: Partial<BudgetConfig> = {};
	if (options.tokens !== undefined) {
		const n = parseNonNegativeInt(options.tokens, '--tokens');
		if (n === undefined) { return null; }
		// 0 clears the limit
		patch.monthlyTokens = n > 0 ? n : undefined;
	}
	if (options.cost !== undefined) {
		const n = Number(options.cost);
		if (!Number.isFinite(n) || n < 0) {
			process.stderr.write(`Invalid --cost: "${options.cost}" is not a non-negative number\n`);
			process.exitCode = 1;
			return null;
		}
		patch.monthlyCostUsd = n > 0 ? Math.round(n * 100) / 100 : undefined;
	}
	if (options.warningThreshold !== undefined) {
		const n = parseThreshold(options.warningThreshold, '--warning-threshold');
		if (n === undefined) { return null; }
		patch.warningThresholdPct = n;
	}
	if (options.exceededThreshold !== undefined) {
		const n = parseThreshold(options.exceededThreshold, '--exceeded-threshold');
		if (n === undefined) { return null; }
		patch.exceededThresholdPct = n;
	}
	if (Object.keys(patch).length === 0) {
		process.stderr.write('Nothing to set — pass --tokens <n>, --cost <usd>, --warning-threshold <pct> or --exceeded-threshold <pct>\n');
		process.exitCode = 1;
		return null;
	}
	return patch;
}

/** Prints a saved budget section in human form. */
function printBudgetConfig(budget: BudgetConfig): void {
	if (Object.keys(budget).length === 0) {
		console.log('Budget cleared.');
		return;
	}
	console.log('Budget updated:');
	if (budget.monthlyTokens !== undefined) { console.log(`  Monthly token budget: ${formatTokens(budget.monthlyTokens)}`); }
	if (budget.monthlyCostUsd !== undefined) { console.log(`  Monthly cost budget:  $${budget.monthlyCostUsd.toFixed(2)}`); }
	if (budget.warningThresholdPct !== undefined) { console.log(`  Warning threshold:    ${budget.warningThresholdPct}%`); }
	if (budget.exceededThresholdPct !== undefined) { console.log(`  Exceeded threshold:   ${budget.exceededThresholdPct}%`); }
}

function setAction(options: SetOptions, command: Command): void {
	const json = shouldOutputJson(command.parent?.opts() ?? {});
	const patch = parseSetOptions(options);
	if (!patch) { return; }

	const existing = loadCliConfig().budget ?? {};
	const warning = patch.warningThresholdPct ?? existing.warningThresholdPct ?? 80;
	const exceeded = patch.exceededThresholdPct ?? existing.exceededThresholdPct ?? 100;
	if (warning > exceeded) {
		process.stderr.write(`Invalid thresholds: warning (${warning}%) must not exceed exceeded (${exceeded}%)\n`);
		process.exitCode = 1;
		return;
	}

	const budget = updateBudgetConfig(patch);
	if (json) {
		process.stdout.write(JSON.stringify({ budget }));
	} else {
		printBudgetConfig(budget);
	}
}

interface ClearOptions {
	tokens?: boolean;
	cost?: boolean;
	all?: boolean;
}

function clearAction(options: ClearOptions, command: Command): void {
	const json = shouldOutputJson(command.parent?.opts() ?? {});
	const patch: Partial<BudgetConfig> = {};
	if (options.tokens) { patch.monthlyTokens = undefined; }
	if (options.cost) { patch.monthlyCostUsd = undefined; }
	if (options.all || (!options.tokens && !options.cost)) {
		patch.monthlyTokens = undefined;
		patch.monthlyCostUsd = undefined;
		patch.warningThresholdPct = undefined;
		patch.exceededThresholdPct = undefined;
	}
	const budget = updateBudgetConfig(patch);
	if (json) {
		process.stdout.write(JSON.stringify({ budget }));
	} else {
		printBudgetConfig(budget);
	}
}

export const budgetCommand = new Command('budget')
	.description('Show the monthly budget and burn-rate alerts, or set them in the CLI config file')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.action(async (options: { json?: boolean }) => {
		const report = await buildReport(shouldOutputJson(options));
		if (shouldOutputJson(options)) {
			process.stdout.write(JSON.stringify(report));
			return;
		}
		printReport(report);
	});

budgetCommand
	.addCommand(new Command('set')
		.description('Set budget limits and alert thresholds in the CLI config file (0 clears a limit)')
		.option('--tokens <count>', 'Monthly token budget')
		.option('--cost <usd>', 'Monthly cost budget in USD (Copilot AI-Credit rates)')
		.option('--warning-threshold <pct>', 'Warn at this percentage of the budget (default 80)')
		.option('--exceeded-threshold <pct>', 'Flag exceeded at this percentage of the budget (default 100)')
		.action(setAction))
	.addCommand(new Command('clear')
		.description('Remove budget settings from the CLI config file')
		.option('--tokens', 'Clear only the monthly token budget')
		.option('--cost', 'Clear only the monthly cost budget')
		.option('--all', 'Clear the whole budget configuration (default when no flag is given)')
		.action(clearAction));
