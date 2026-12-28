/**
 * Builds the CLI's root Commander program: global options, cache hooks and every
 * sub-command. Kept separate from cli.ts (which parses process.argv on load) so
 * tests can inspect the exact command/option registry the executable uses.
 */
import { Command } from 'commander';
import { statsCommand } from './commands/stats';
import { usageCommand } from './commands/usage';
import { environmentalCommand } from './commands/environmental';
import { fluencyCommand } from './commands/fluency';
import { diagnosticsCommand } from './commands/diagnostics';
import { chartCommand } from './commands/chart';
import { efficiencyCommand } from './commands/efficiency';
import { compareCommand } from './commands/compare';
import { usageAnalysisCommand } from './commands/usageAnalysis';
import { allCommand } from './commands/all';
import { segmentCommand } from './commands/segment';
import { curationCommand } from './commands/curation';
import { memoryFilesCommand } from './commands/memoryFiles';
import { skillSuggestionsCommand } from './commands/skillSuggestions';
import { costByRepoCommand } from './commands/costByRepo';
import { serveCommand } from './commands/serve';
import { workItemsCommand } from './commands/workItems';
import { queryCommand } from './commands/query';
import { budgetCommand } from './commands/budget';
import { backlogCommand } from './commands/backlog';
import { creditLedgerCommand } from './commands/creditLedger';
import { syncCommand } from './commands/sync';
import { syncReportCommand } from './commands/syncReport';
import { loadCache, saveCache, saveCacheOnSignals, disableCache } from './helpers';
import { setWslScanDisabled } from '../../src/wslDiscovery';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const packageJson = require('../package.json');

// Once per process, as createProgram() can run more often.
syncCommand.addCommand(syncReportCommand);

export function createProgram(): Command {
	const program = new Command();

	program
		.name('ai-engineering-fluency')
		.description('Analyze token usage, cost and fluency from local AI coding session files')
		.version(packageJson.version)
		.option('--no-cache', 'Bypass the session file cache and re-parse everything')
		.option('--no-wsl', 'Windows only: do not scan running WSL distros for session files');

	// Initialise / tear-down cache around every sub-command
	program.hook('preAction', (_program, actionCommand) => {
		if (program.opts().wsl === false) { setWslScanDisabled(true); }
		if (program.opts().cache === false) {
			disableCache();
		} else {
			// `sync` runs from hooks with a tight time limit, so it loads the cache only once it needs it.
			if (actionCommand !== syncCommand) { loadCache(); }
			saveCacheOnSignals();
		}
	});
	program.hook('postAction', () => {
		saveCache();
	});

	program.addCommand(statsCommand);
	program.addCommand(usageCommand);
	program.addCommand(environmentalCommand);
	program.addCommand(fluencyCommand);
	program.addCommand(diagnosticsCommand);
	program.addCommand(chartCommand);
	program.addCommand(efficiencyCommand);
	program.addCommand(compareCommand);
	program.addCommand(usageAnalysisCommand);
	program.addCommand(allCommand);
	program.addCommand(segmentCommand);
	program.addCommand(curationCommand);
	program.addCommand(memoryFilesCommand);
	program.addCommand(skillSuggestionsCommand);
	program.addCommand(costByRepoCommand);
	program.addCommand(serveCommand);
	program.addCommand(workItemsCommand);
	program.addCommand(queryCommand);
	program.addCommand(budgetCommand);
	program.addCommand(backlogCommand);
	program.addCommand(creditLedgerCommand);
	program.addCommand(syncCommand);

	return program;
}
