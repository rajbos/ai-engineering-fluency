/**
 * `all` command - Output all view data in a single JSON response.
 * Used by the Visual Studio extension to load every view in one CLI call
 * instead of spawning four separate processes.
 */
import { Command } from 'commander';
import {
	discoverSessionFiles,
	calculateDetailedStats,
	calculateDailyStats,
	recentAnalysisCutoff,
	buildChartPayload,
	calculateUsageAnalysisStats,
	buildWorkspaceCustomizationForSessions,
} from '../helpers';
import { withUsageAnalysisViewStats } from '../usageAnalysisView';
import { calculateMaturityScores } from '../../../src/maturityScoring';
import { shouldOutputJson, collectWorkspaceOption, explicitWorkspaceFolders } from '../commandUtils';
import {
	createEmptyDetailsPayload,
	createEmptyChartPayload,
	createEmptyUsageAnalysisStats,
	createEmptyFluencyPayload,
	createDetailsPayload,
	createUsageAnalysisPayload,
	createFluencyPayload,
} from './payloads';
import {
	createEmptyCurationPayload,
	createCurationPayload,
} from './curation';
import { computeBudgetStatus } from '../../../src/budgets';
import { getBudgetConfig } from '../config';

export const allCommand = new Command('all')
	.description('Output all view data in a single JSON response (for Visual Studio extension)')
	.option('--json', 'Output raw JSON (required)')
	.option('--workspace <path>', 'Open project folder whose MCP servers, skills and instruction files count (repeatable); default: the current directory', collectWorkspaceOption)
	.action(async (options) => {
		if (!shouldOutputJson(options)) {
			process.stderr.write('Use --json flag for all data output\n');
			return;
		}

		const now = new Date();
		const files = await discoverSessionFiles();
		// The host's open project(s), when it names them; else the current directory, as before.
		const explicitFolders = explicitWorkspaceFolders(options);
		const workspaceFolderPaths = explicitFolders.length > 0 ? explicitFolders : [process.cwd()];

		if (files.length === 0) {
			// Still enriched with the workspace's MCP servers and skills: they belong in the
			// usage-analysis and curation payloads without any session data, as in `curation`.
			const emptyViewStats = await withUsageAnalysisViewStats([], createEmptyUsageAnalysisStats(now), { workspaceFolderPaths, extraWorkspaceFolders: explicitFolders });
			const empty = {
				details: createEmptyDetailsPayload(now, computeBudgetStatus(getBudgetConfig(), { monthTokens: 0, monthCostUsd: 0 })),
				chart:   createEmptyChartPayload(now),
				usage:   createUsageAnalysisPayload(emptyViewStats, now),
				fluency: createEmptyFluencyPayload(),
				curation: emptyViewStats.curationAnalysis ? createCurationPayload(emptyViewStats.curationAnalysis) : createEmptyCurationPayload(),
			};
			process.stdout.write(JSON.stringify(empty));
			return;
		}

		// Run the three independent stat computations in parallel.
		// The in-memory CLI session cache means each file is only parsed once even
		// though all three functions iterate the same session file list.
		const [detailedStats, dailyStats, usageStats] = await Promise.all([
			calculateDetailedStats(files),
			// Enrichment only for the recent window Usage Analysis analyzes anyway: hosts such as
			// Visual Studio wait on this command with a timeout, and a full-history enrichment
			// walk would repeat on every run of a large history (the session cache is bounded).
			calculateDailyStats(files, false, { enrichSince: recentAnalysisCutoff() }),
			calculateUsageAnalysisStats(files),
		]);

		// Build chart payload from daily stats
		const chartPayload = buildChartPayload(dailyStats);

		// Build details payload (mirrors the `usage --json` output)
		const detailsPayload = createDetailsPayload(detailedStats);

		// Customization and curation (mcp.json + skills from cwd; no vscode.lm.tools in the CLI),
		// gathered once for the usage-analysis, fluency and curation payloads.
		const customization = await buildWorkspaceCustomizationForSessions(files, undefined, undefined, explicitFolders);
		const viewStats = await withUsageAnalysisViewStats(files, usageStats, { workspaceFolderPaths, customization });

		// Build usage-analysis payload (mirrors the `usage-analysis --json` output)
		const usagePayload = createUsageAnalysisPayload(viewStats, now);

		// Build fluency/maturity payload (mirrors the `fluency --json` output)
		const scores = await calculateMaturityScores(
			customization?.customizationMatrix,
			async () => usageStats,
			false
		);
		const fluencyPayload = createFluencyPayload(scores);

		const curationPayload = viewStats.curationAnalysis
			? createCurationPayload(viewStats.curationAnalysis)
			: createEmptyCurationPayload();

		const payload = {
			details: detailsPayload,
			chart:   chartPayload,
			usage:   usagePayload,
			fluency: fluencyPayload,
			curation: curationPayload,
		};

		process.stdout.write(JSON.stringify(payload));
	});
