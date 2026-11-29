/**
 * Registers the self-contained local analysis panels (Repository Heatmap, Work) and their
 * commands, so `extension.ts` hands over the tracker once instead of wiring each panel itself.
 */
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../src/types';
import { RepoHeatmapPanel, createRepoHeatmapHost, type RepoHeatmapTrackerSource } from './repoHeatmapPanel';
import { WorkItemsPanel } from './workItemsPanel';

/** The slice of `CopilotTokenTracker` these panels need; all of it is already public. */
export interface LocalPanelsTrackerSource extends RepoHeatmapTrackerSource {
	cacheManager: { getCachedSessionData(sessionFile: string): SessionFileCache | undefined };
	getEditorTypeFromPath(sessionFile: string): string;
}

export function registerLocalPanels(context: vscode.ExtensionContext, tracker: LocalPanelsTrackerSource): vscode.Disposable[] {
	const repoHeatmap = new RepoHeatmapPanel(createRepoHeatmapHost(context, tracker));
	const workItems = new WorkItemsPanel({
		extensionUri: context.extensionUri,
		ecosystems: tracker.ecosystems,
		getSessionFiles: () => tracker.sessionDiscovery.getCopilotSessionFiles(),
		getCachedSession: file => tracker.cacheManager.getCachedSessionData(file),
		getEditorName: file => tracker.getEditorTypeFromPath(file),
		warn: message => tracker.warn(message),
	});
	return [
		vscode.commands.registerCommand('aiEngineeringFluency.showRepoHeatmap', () => repoHeatmap.show()),
		vscode.commands.registerCommand('aiEngineeringFluency.showWorkItems', () => workItems.show()),
	];
}
