/**
 * `usage-analysis` command - Output full usage analysis stats for the usage webview.
 */
import { Command } from 'commander';
import { discoverSessionFiles, calculateUsageAnalysisStats } from '../helpers';
import { shouldOutputJson, collectWorkspaceOption, explicitWorkspaceFolders } from '../commandUtils';
import { buildUsageAnalysisPayload, createEmptyUsageAnalysisStats } from './payloads';

export const usageAnalysisCommand = new Command('usage-analysis')
	.description('Output usage analysis stats for the usage analysis webview')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--workspace <path>', 'Open project folder whose MCP servers, skills and instruction files count (repeatable); default: the current directory', collectWorkspaceOption)
	.option('--repeated-tasks', 'Include the repeated-task (Skill Suggestions) report, which carries prompt text')
	.action(async (options) => {
		if (!shouldOutputJson(options)) {
			process.stderr.write('Use --json flag for usage analysis data output\n');
			return;
		}

		const files = await discoverSessionFiles();
		const now = new Date();
		// No session files still runs the shared view enrichment: the workspace's configured MCP
		// servers and skills belong in the curation analysis without any session data.
		const sessionStats = files.length === 0
			? createEmptyUsageAnalysisStats(now)
			: await calculateUsageAnalysisStats(files, { includeRepeatedTasks: Boolean(options.repeatedTasks) });
		// Shared with the `serve` API's GET /usage-analysis (without repeated tasks there: they carry prompt text)
		const payload = await buildUsageAnalysisPayload(files, sessionStats, now, explicitWorkspaceFolders(options));
		process.stdout.write(JSON.stringify(payload));
	});
