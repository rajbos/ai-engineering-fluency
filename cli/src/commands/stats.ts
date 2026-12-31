/**
 * `stats` command - Show overview of discovered session files, sessions, and token counts.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { discoverSessionFiles, getDiagnosticPaths, fmt, formatTokens, getCacheStats } from '../helpers';
import { ProgressTracker } from '../progress';
import { shouldOutputJson } from '../commandUtils';
import { collectStatsSummary, createStatsPayload } from './payloads';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';

export const statsCommand = new Command('stats')
	.description('Show overview of discovered session files, sessions, chat turns, and tokens')
	.option('-v, --verbose', 'Show detailed per-folder breakdown')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.action(async (options) => {
		const json = shouldOutputJson(options);
		if (!json) {
			console.log(chalk.bold.cyan('\n🔍 Copilot Token Tracker - Session Statistics\n'));
		}

		// Show search paths if verbose
		if (options.verbose && !json) {
			const paths = await getDiagnosticPaths();
			console.log(chalk.dim('Search paths:'));
			for (const p of paths) {
				const status = p.exists ? chalk.green('✅') : chalk.dim('❌');
				console.log(`  ${status} ${chalk.dim(sanitizeForDisplay(p.source))}: ${sanitizeForDisplay(p.path)}`);
			}
			console.log();
		}

		// Discover session files
		const progress = new ProgressTracker(json);
		progress.show('Scanning for session files...');
		const files = await discoverSessionFiles();
		progress.done();

		if (files.length === 0) {
			if (json) {
				process.stdout.write('{}');
			} else {
				console.log(chalk.yellow('⚠️  No session files found.'));
				console.log(chalk.dim('Have you used GitHub Copilot Chat in VS Code yet?'));
			}
			return;
		}

		if (!json) {
			console.log(chalk.green(`📂 Found ${chalk.bold(fmt(files.length))} session file(s)\n`));
		}

		// Process files and gather stats (shared with the `serve` API's GET /stats)
		const summary = await collectStatsSummary(files, {
			verbose: options.verbose === true && !json,
			onProgress: json ? undefined : (completed, total) => {
				// Progress indicator (human-readable only)
				if (completed % 50 === 0 || completed === total) {
					progress.update(`Processing: ${completed}/${total} files`);
				}
			},
		});
		progress.done();

		if (json) {
			// Machine-readable output: emit pure JSON to stdout and exit
			process.stdout.write(JSON.stringify(createStatsPayload(summary)));
			return;
		}

		// Summary table
		console.log(chalk.bold('📊 Summary'));
		console.log(chalk.dim('─'.repeat(50)));
		console.log(`  Session files (with data):  ${chalk.bold(fmt(summary.processedFiles))}`);
		if (summary.emptyFiles > 0) {
			console.log(`  Empty/skipped files:        ${chalk.dim(fmt(summary.emptyFiles))}`);
		}
		console.log(`  Total chat turns:           ${chalk.bold(fmt(summary.totalInteractions))}`);
		console.log(`  Total tokens:               ${chalk.bold.yellow(formatTokens(summary.totalTokens))}`);
		if (summary.totalThinkingTokens > 0) {
			console.log(`  Thinking tokens (included): ${chalk.dim(formatTokens(summary.totalThinkingTokens))}`);
		}
		const cacheInfo = getCacheStats();
		if (cacheInfo.enabled && cacheInfo.entries > 0) {
			console.log(chalk.dim(`  Cache: ${fmt(cacheInfo.entries)} entries loaded`));
		}
		console.log();

		// Editor breakdown
		const editors = Object.entries(summary.byEditor).sort((a, b) => b[1].tokens - a[1].tokens);
		if (editors.length > 0) {
			console.log(chalk.bold('🖥️  By Editor'));
			console.log(chalk.dim('─'.repeat(50)));
			for (const [editor, counts] of editors) {
				const editorName = sanitizeForDisplay(getEditorDisplayName(editor));
				console.log(`  ${editorName.padEnd(25)} ${fmt(counts.files).padStart(5)} files  ${formatTokens(counts.tokens).padStart(8)} tokens  ${fmt(counts.interactions).padStart(6)} turns`);
			}
			console.log();
		}

		// Verbose: per-folder breakdown
		const folderCounts = summary.folderCounts ?? {};
		if (options.verbose && Object.keys(folderCounts).length > 0) {
			const folders = Object.entries(folderCounts).sort((a, b) => b[1].tokens - a[1].tokens);
			console.log(chalk.bold('📁 By Folder'));
			console.log(chalk.dim('─'.repeat(70)));
			for (const [folder, counts] of folders.slice(0, 20)) {
				console.log(`  ${sanitizeForDisplay(folder).substring(0, 50).padEnd(50)} ${fmt(counts.files).padStart(5)} files  ${formatTokens(counts.tokens).padStart(8)} tokens`);
			}
			if (folders.length > 20) {
				console.log(chalk.dim(`  ... and ${folders.length - 20} more folders`));
			}
			console.log();
		}
	});

function getEditorDisplayName(source: string): string {
	if (!source) { return 'Unknown'; }
	const names: Record<string, string> = {
		'vscode': 'VS Code',
		'vscode-insiders': 'VS Code Insiders',
		'vscode-exploration': 'VS Code Exploration',
		'vscode-remote': 'VS Code Remote',
		'vscodium': 'VSCodium',
		'cursor': 'Grok Build',
		'grok-build': 'Grok Build',
		'copilot-cli': 'Copilot CLI',
		'opencode': 'OpenCode',
		'claude-code': 'Claude Code',
		'claude-desktop-cowork': 'Claude Desktop (Cowork)',
		'mistral-vibe': 'Mistral Vibe',
		'gemini-cli': 'Gemini CLI',
	};
	return names[source] || source;
}
