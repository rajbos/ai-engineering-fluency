/**
 * `efficiency` command - Output the Efficiency webview payload.
 */
import { Command } from 'commander';
import { discoverSessionFiles, calculateUsageAnalysisStats, calculateViewStats, buildEfficiencyPayload, efficiencyEnrichCutoff } from '../helpers';
import { shouldOutputJson } from '../commandUtils';
import { createEmptyUsageAnalysisStats } from './payloads';
import type { EfficiencyViewData } from '../../../src/efficiencyAnalysis';

/**
 * The `efficiency --json` payload: the shared `buildEfficiencyViewData()` (through
 * `buildEfficiencyPayload`) over one walk of the session files plus the usage analysis,
 * the same inputs the desktop app gathers. No session files gives the same builder's
 * zero-state, so the shape cannot drift.
 *
 * Unless `fullHistory` is set, only sessions active in the last 90 days (the view's 12-week
 * behaviour window and its widest model/editor comparison window) get the (expensive) view
 * enrichment, as the VS Code extension and the desktop app give every session; see `efficiencyEnrichCutoff`. The IDE hosts wait on this
 * command with a timeout, and enriching a long history takes far longer than they allow.
 */
export async function buildEfficiencyCommandPayload(files: string[], options: { verbose?: boolean; fullHistory?: boolean; now?: Date } = {}): Promise<EfficiencyViewData> {
	const now = options.now ?? new Date();
	if (files.length === 0) {
		return buildEfficiencyPayload({ dailyStats: [], usage: createEmptyUsageAnalysisStats(now), sessionInputs: [], now });
	}
	const [viewStats, usage] = await Promise.all([
		calculateViewStats(files, options.verbose === true, undefined, options.fullHistory ? {} : { enrichSince: efficiencyEnrichCutoff(now) }),
		calculateUsageAnalysisStats(files),
	]);
	return buildEfficiencyPayload({ dailyStats: viewStats.dailyStats, usage, sessionInputs: viewStats.efficiencySessionInputs, now });
}

export const efficiencyCommand = new Command('efficiency')
	.description('Output efficiency data (cost and behavior per model, editor and task) for the efficiency webview')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--full-history', 'Analyze every session instead of only those active in the last 90 days, as the VS Code extension does (slow on a long history)')
	.option('-v, --verbose', 'Show debug log discovery details')
	.action(async (options) => {
		if (!shouldOutputJson(options)) {
			process.stderr.write('Use --json flag for efficiency data output\n');
			return;
		}
		const files = await discoverSessionFiles();
		const payload = await buildEfficiencyCommandPayload(files, { verbose: options.verbose === true, fullHistory: options.fullHistory === true });
		process.stdout.write(JSON.stringify(payload));
	});
