// Builds every panel's payload from the LOCAL session data (the real home directory)
// with the desktop app's own panel builder (desktop/src/panelPage.ts), which calls the
// same shared src/ and cli/src functions as the extension, and writes one JSON file per
// view for the visual-view-diff harness to render.
//
// Bundled and run by local-review.js; not meant to be run directly.
// Usage: node build-payloads.js <outDir> [workspaceFolder]
import * as fs from 'fs';
import * as path from 'path';
import {
	discoverSessionFiles,
	calculateDetailedStats,
	calculateUsageAnalysisStats,
	calculateViewStats,
	buildChartPayload,
	buildEfficiencyPayload,
	buildWorkspaceCustomizationForSessions,
} from '../../../cli/src/helpers';
import { withUsageAnalysisViewStats } from '../../../cli/src/usageAnalysisView';
import { buildPanelHtml, PANEL_IDS, type PanelDataSource } from '../../../desktop/src/panelPage';

/** The window global each panel's page assigns its payload to (see buildPanelHtml). */
const GLOBALS: Record<string, string> = {
	details: '__INITIAL_DETAILS__',
	environmental: '__INITIAL_ENVIRONMENTAL__',
	chart: '__INITIAL_CHART__',
	efficiency: '__INITIAL_EFFICIENCY__',
	usage: '__INITIAL_USAGE__',
	diagnostics: '__INITIAL_DIAGNOSTICS__',
	maturity: '__INITIAL_MATURITY__',
	'fluency-level-viewer': '__INITIAL_FLUENCY_LEVEL_DATA__',
};

/**
 * The JSON object the page assigns to `window.<key>=`. Reading it back out of the page
 * the panel builder produced, rather than rebuilding the payload here, is what keeps
 * this script from drifting from what the desktop host really ships.
 */
function extractPayload(html: string, key: string): unknown {
	const marker = `window.${key}=`;
	const start = html.indexOf(marker);
	if (start < 0) { throw new Error(`the page has no ${key} assignment`); }
	const begin = start + marker.length;
	let i = begin;
	let depth = 0;
	let inString = false;
	for (; i < html.length; i++) {
		const c = html[i];
		if (inString) {
			if (c === '\\') { i++; } else if (c === '"') { inString = false; }
		} else if (c === '"') {
			inString = true;
		} else if (c === '{' || c === '[') {
			depth++;
		} else if (c === '}' || c === ']') {
			depth--;
			if (depth === 0) { i++; break; }
		}
	}
	return JSON.parse(html.slice(begin, i));
}

function memo<T>(fn: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => (pending ??= fn());
}

async function main(): Promise<void> {
	const [outDir, workspaceFolder] = process.argv.slice(2);
	if (!outDir) { throw new Error('usage: build-payloads.js <outDir> [workspaceFolder]'); }
	fs.mkdirSync(outDir, { recursive: true });
	const startedAt = Date.now();
	const files = await discoverSessionFiles();
	console.error(`discovered ${files.length} session files`);

	const customization = memo(() => buildWorkspaceCustomizationForSessions(files));
	const viewStats = memo(() => calculateViewStats(files, false));
	const usage = memo(async () => withUsageAnalysisViewStats(files, await calculateUsageAnalysisStats(files), {
		workspaceFolderPaths: workspaceFolder ? [workspaceFolder] : [],
		customization: await customization(),
	}));
	const source: PanelDataSource = {
		getStats: memo(() => calculateDetailedStats(files)),
		getUsageStats: usage,
		getSessionFiles: async () => files,
		getChartPayload: async () => buildChartPayload((await viewStats()).dailyStats),
		getEfficiencyPayload: async () => {
			const [stats, usageStats] = await Promise.all([viewStats(), usage()]);
			return buildEfficiencyPayload({ dailyStats: stats.dailyStats, usage: usageStats, sessionInputs: stats.efficiencySessionInputs });
		},
		getCustomizationMatrix: async () => (await customization())?.customizationMatrix,
	};

	const summary: { sessionFiles: number; panels: Record<string, string>; seconds?: number } = { sessionFiles: files.length, panels: {} };
	for (const panel of PANEL_IDS) {
		const panelStartedAt = Date.now();
		try {
			const html = await buildPanelHtml(panel, { locale: 'en-US', isDark: true }, source, '0.0.0-local-review');
			fs.writeFileSync(path.join(outDir, `${panel}.json`), JSON.stringify(extractPayload(html, GLOBALS[panel])));
			summary.panels[panel] = 'ok';
			console.error(`${panel}: ok (${((Date.now() - panelStartedAt) / 1000).toFixed(1)}s)`);
		} catch (error) {
			summary.panels[panel] = `failed: ${(error as Error).message}`;
			console.error(`${panel}: FAILED ${(error as Error).stack}`);
		}
	}
	summary.seconds = Math.round((Date.now() - startedAt) / 1000);
	fs.writeFileSync(path.join(outDir, '_summary.json'), JSON.stringify(summary, null, 2));
	console.error(`done in ${summary.seconds}s`);
	if (Object.values(summary.panels).some((status) => status !== 'ok')) { process.exitCode = 1; }
}

main().catch((error) => { console.error(error); process.exit(1); });
