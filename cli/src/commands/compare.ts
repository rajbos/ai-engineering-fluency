/**
 * `compare` command - Efficiency › Compare as a table: cost per turn and per 1K changed lines,
 * one-shot rate, cache use and skill/tool usage per editor or per kind of harness
 * (CLI / IDE / desktop app).
 *
 * The aggregation is the shared `compareHarnesses()` the VS Code and desktop Compare tab call,
 * so Visual Studio, JetBrains and the npm package read the same numbers.
 */
import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { calculateViewStats, discoverSessionFiles } from '../helpers';
import { shouldOutputJson } from '../commandUtils';
import { buildModelDailyPayload, EFFICIENCY_BEHAVIOR_WEEKS } from '../../../src/efficiencyViewBuilder';
import {
	compareHarnesses,
	type HarnessComparison,
	type HarnessCompareSelection,
	type HarnessRow,
	type HarnessScope,
	type ModelCompareWindowId,
} from '../../../src/efficiencyAnalysis';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

const SCOPES: readonly HarnessScope[] = ['editor', 'kind'];
const WINDOWS: readonly ModelCompareWindowId[] = ['last30', 'prev30', 'last90', 'thisMonth', 'lastMonth'];

function oneOf<T extends string>(allowed: readonly T[], name: string): (value: string) => T {
	return (value: string): T => {
		if (!(allowed as readonly string[]).includes(value)) { throw new InvalidArgumentError(`${name} must be one of: ${allowed.join(', ')}`); }
		return value as T;
	};
}

/** A null figure is a gap, never a zero; lines the harness does not record read "not measured", a measured 0 "no lines changed". */
function cell(value: number | null, format: (v: number) => string): string {
	return value === null ? '—' : format(value);
}

const usd = (v: number): string => `$${v.toFixed(v >= 1 ? 2 : 3)}`;
const pct = (v: number): string => `${(v * 100).toFixed(0)}%`;

function tableRow(row: HarnessRow): Record<string, string | number> {
	return {
		Harness: row.id,
		Kind: row.kind,
		Sessions: row.sessions,
		Turns: row.turns,
		Cost: usd(row.cost),
		'$/turn': cell(row.costPerTurn, usd),
		Lines: row.linesChanged === null ? 'Not measured' : row.linesChanged,
		'$/1K lines': row.costPer1kLinesGap === 'not-measured' ? 'Not measured'
			: row.costPer1kLinesGap === 'no-lines' ? 'No lines changed' : cell(row.costPer1kLines, usd),
		'$/one-shot edit': cell(row.costPerOneShotEdit, usd),
		'One-shot': cell(row.oneShotRate, pct),
		'Retries/edit turn': cell(row.retriesPerEditTurn, v => v.toFixed(2)),
		'Cache read': cell(row.cacheReadShare, pct),
		'Tools/turn': cell(row.toolCallsPerTurn, v => v.toFixed(1)),
		'Tool failures': row.toolVerdicts === 0 ? 'Not measured' : cell(row.toolFailureRate, pct),
		'Skill calls/100 turns': cell(row.skills?.skillCallsPer100Turns ?? null, v => v.toFixed(1)),
	};
}

function printComparison(cmp: HarnessComparison): void {
	console.log(chalk.bold.cyan(`\n⚖️  Harness comparison — ${cmp.window.label} (${cmp.window.rangeLabel}), by ${cmp.scope}\n`));
	if (cmp.rows.length === 0) {
		console.log(chalk.yellow('No harness has per-model data in this window.'));
		return;
	}
	console.table(cmp.rows.map(tableRow));
	const measuring = [...new Set(cmp.rows.flatMap(r => r.linesMeasuredBy))].sort();
	const notMeasuring = [...new Set(cmp.rows.flatMap(r => r.linesNotMeasuredBy))].sort();
	console.log(measuring.length > 0
		? chalk.dim(`$/1K lines covers only editors that record lines changed: ${measuring.map(sanitizeForDisplay).join(', ')}. Not measured: ${notMeasuring.map(sanitizeForDisplay).join(', ') || '—'}.`)
		: chalk.dim('No harness in this window records lines changed, so $/1K lines is not shown.'));
	if (cmp.taskMixDiverges) { console.log(chalk.yellow('These harnesses were used for different kinds of work; gaps may come from the task rather than the harness.')); }
	if (cmp.behaviorGap) { console.log(chalk.yellow(`Skill and tool columns only cover the last ${EFFICIENCY_BEHAVIOR_WEEKS * 7} days of sessions.`)); }
	console.log(chalk.dim('— means too few samples. Skill figures are detection counts: 0 can mean the adapter does not detect skills.\n'));
}

export const compareCommand = new Command('compare')
	.description('Compare editors, CLIs and desktop apps on cost per turn, cost per 1K lines, one-shot rate and skill/tool usage')
	.option('--scope <scope>', `Rows are single editors or kinds of harness (${SCOPES.join(' | ')})`, oneOf(SCOPES, '--scope'), 'editor')
	.option('--window <window>', `Date window (${WINDOWS.join(' | ')})`, oneOf(WINDOWS, '--window'), 'last30')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('-v, --verbose', 'Show debug log discovery details')
	.action(async (options) => {
		const selection: HarnessCompareSelection = { scope: options.scope, window: options.window };
		const now = new Date();
		const files = await discoverSessionFiles();
		const { dailyStats, efficiencySessionInputs } = files.length === 0
			? { dailyStats: [], efficiencySessionInputs: [] }
			: await calculateViewStats(files, options.verbose === true);
		const comparison = compareHarnesses(buildModelDailyPayload(dailyStats, now), efficiencySessionInputs, selection, now, EFFICIENCY_BEHAVIOR_WEEKS * 7);
		if (shouldOutputJson(options)) {
			process.stdout.write(JSON.stringify(comparison));
			return;
		}
		if (files.length === 0) {
			console.log(chalk.yellow('⚠️  No session files found.'));
			return;
		}
		printComparison(comparison);
	});
