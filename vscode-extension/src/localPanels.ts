/**
 * Registers the self-contained local analysis panels (Repository Heatmap, Work, Wrapped) and their
 * commands, so `extension.ts` hands over the tracker once instead of wiring each panel itself.
 */
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../src/types';
import type { SessionAggregateInput } from '../../src/statsHelpers';
import { RepoHeatmapPanel, createRepoHeatmapHost, type RepoHeatmapTrackerSource } from './repoHeatmapPanel';
import { WorkItemsPanel } from './workItemsPanel';
import { WrappedPanel } from './wrappedPanel';
import { getSkippedSessionFiles } from '../../src/utils/safeFileRead';
import type { FeatureViewId } from './whatsNew/catalog';
import type { AnalysisPriority } from './analysis/analysisWorkerPool';

/**
 * The commands that open the local panels a What's New feature can live in, by catalog view id.
 * These panels have no tabs or sections, so "Take me there" only has to open them.
 */
export const LOCAL_PANEL_COMMANDS: Readonly<Partial<Record<FeatureViewId, string>>> = {
	wrapped: 'aiEngineeringFluency.showWrapped',
	'work-items': 'aiEngineeringFluency.showWorkItems',
};

/** The opener for a local panel's catalog view id, for `openViewSurface`; undefined for any other view. */
export function localPanelOpener(view: FeatureViewId): (() => Promise<void>) | undefined {
	const command = LOCAL_PANEL_COMMANDS[view];
	return command ? async () => { await vscode.commands.executeCommand(command); } : undefined;
}

/** The slice of `CopilotTokenTracker` these panels need; all of it is already public. */
export interface LocalPanelsTrackerSource extends RepoHeatmapTrackerSource {
	cacheManager: {
		getCachedSessionData(sessionFile: string): SessionFileCache | undefined;
		usageHistory: { toAggregateInputs(livePaths: Iterable<string>, editorTypeOf: (filePath: string) => string, cutoffMs: number): SessionAggregateInput[] };
	};
	getEditorTypeFromPath(sessionFile: string): string;
	statSessionFile(sessionFile: string): Promise<{ mtime: Date; size: number }>;
	getSessionFileDataCached(sessionFile: string, mtime: number, size: number, priority?: AnalysisPriority): Promise<SessionFileCache>;
	chartPanel: { showChartByMonth(): Promise<void> };
	navigation: {
		/** Opens the view, tab and section a View index entry points at. */
		openViewIndexEntry(entryId: string): Promise<void>;
		/** Records that the user opened a view, so What's New does not announce what they already found. */
		recordViewVisit(view: FeatureViewId): void;
	};
	copilotAppData: { getAutomationRuns(): Promise<Map<string, string>> };
}

export function registerLocalPanels(context: vscode.ExtensionContext, tracker: LocalPanelsTrackerSource): vscode.Disposable[] {
	const repoHeatmap = new RepoHeatmapPanel(createRepoHeatmapHost(context, tracker));
	const workItems = new WorkItemsPanel({
		extensionUri: context.extensionUri,
		ecosystems: tracker.ecosystems,
		getSessionFiles: () => tracker.sessionDiscovery.getCopilotSessionFiles(),
		getCachedSession: file => tracker.cacheManager.getCachedSessionData(file),
		getEditorName: file => tracker.getEditorTypeFromPath(file),
		onShown: () => tracker.navigation.recordViewVisit('work-items'),
		warn: message => tracker.warn(message),
	});
	const wrapped = new WrappedPanel({
		extensionUri: context.extensionUri,
		getSessionFiles: () => tracker.sessionDiscovery.getCopilotSessionFiles(),
		loadSession: async (file, cutoffMs) => {
			const { mtime, size } = await tracker.statSessionFile(file);
			const mtimeMs = mtime.getTime();
			// A file last written before the window cannot hold activity inside it. High priority: the
			// user is watching this panel load, so its parses go ahead of the background scans' queue.
			return mtimeMs < cutoffMs ? { mtimeMs } : { mtimeMs, session: await tracker.getSessionFileDataCached(file, mtimeMs, size, 'high') };
		},
		tooLargeFiles: () => new Set(getSkippedSessionFiles().map(skipped => skipped.file)),
		openChartByMonth: () => tracker.chartPanel.showChartByMonth(),
		openViewEntry: entryId => tracker.navigation.openViewIndexEntry(entryId),
		getAutomationRuns: () => tracker.copilotAppData.getAutomationRuns(),
		getEditorName: file => tracker.getEditorTypeFromPath(file),
		getRetainedSessions: (liveFiles, cutoffMs) => tracker.cacheManager.usageHistory.toAggregateInputs(liveFiles, file => tracker.getEditorTypeFromPath(file), cutoffMs),
		onShown: () => tracker.navigation.recordViewVisit('wrapped'),
		warn: message => tracker.warn(message),
	});
	return [
		vscode.commands.registerCommand('aiEngineeringFluency.showWrapped', () => wrapped.show()),
		vscode.commands.registerCommand('aiEngineeringFluency.showRepoHeatmap', () => repoHeatmap.show()),
		vscode.commands.registerCommand('aiEngineeringFluency.showWorkItems', () => workItems.show()),
	];
}
