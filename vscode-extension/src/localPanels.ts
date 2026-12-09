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

/** The slice of `CopilotTokenTracker` these panels need; all of it is already public. */
export interface LocalPanelsTrackerSource extends RepoHeatmapTrackerSource {
	cacheManager: {
		getCachedSessionData(sessionFile: string): SessionFileCache | undefined;
		usageHistory: { toAggregateInputs(livePaths: Iterable<string>, editorTypeOf: (filePath: string) => string, cutoffMs: number): SessionAggregateInput[] };
	};
	getEditorTypeFromPath(sessionFile: string): string;
	statSessionFile(sessionFile: string): Promise<{ mtime: Date; size: number }>;
	getSessionFileDataCached(sessionFile: string, mtime: number, size: number): Promise<SessionFileCache>;
	showChartByMonth(): Promise<void>;
	backend?: { getSettings(): { sharingServerEnabled: boolean; sharingServerEndpointUrl: string } };
	githubSession?: { accessToken: string };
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
	const wrapped = new WrappedPanel({
		extensionUri: context.extensionUri,
		getSessionFiles: () => tracker.sessionDiscovery.getCopilotSessionFiles(),
		loadSession: async (file, cutoffMs) => {
			const { mtime, size } = await tracker.statSessionFile(file);
			const mtimeMs = mtime.getTime();
			// A file last written before the window cannot hold activity inside it.
			return mtimeMs < cutoffMs ? { mtimeMs } : { mtimeMs, session: await tracker.getSessionFileDataCached(file, mtimeMs, size) };
		},
		tooLargeFiles: () => new Set(getSkippedSessionFiles().map(skipped => skipped.file)),
		openChartByMonth: () => tracker.showChartByMonth(),
		getEditorName: file => tracker.getEditorTypeFromPath(file),
		getRetainedSessions: (liveFiles, cutoffMs) => tracker.cacheManager.usageHistory.toAggregateInputs(liveFiles, file => tracker.getEditorTypeFromPath(file), cutoffMs),
		warn: message => tracker.warn(message),
		getShareTarget: () => {
			const settings = tracker.backend?.getSettings();
			if (!settings?.sharingServerEnabled || !settings.sharingServerEndpointUrl) { return undefined; }
			return { endpointUrl: settings.sharingServerEndpointUrl, token: tracker.githubSession?.accessToken };
		},
		state: context.globalState,
	});
	return [
		vscode.commands.registerCommand('aiEngineeringFluency.showWrapped', () => wrapped.show()),
		vscode.commands.registerCommand('aiEngineeringFluency.showRepoHeatmap', () => repoHeatmap.show()),
		vscode.commands.registerCommand('aiEngineeringFluency.showWorkItems', () => workItems.show()),
	];
}
