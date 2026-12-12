/**
 * The Work panel: agent sessions of the last weeks grouped into work items (pull request, issue
 * or branch) across editors, with an activity status per item.
 *
 * Self-contained so `extension.ts` only has to hand over a {@link WorkItemsHost}: the panel owns
 * its webview and builds its data from the session cache plus the adapters' branch and
 * pull-request metadata (`src/workItemCollector.ts`). Everything it shows is derived locally and
 * is never uploaded.
 */
import * as vscode from 'vscode';
import type { IEcosystemAdapter } from '../../src/ecosystemAdapter';
import type { SessionFileCache } from '../../src/types';
import { collectWorkItemReport, type WorkItemSessionInput } from '../../src/workItemCollector';
import { buildWorkItemsViewData, WORK_ITEMS_WINDOW_DAYS } from '../../src/workItemsViewBuilder';
import { t as l10nT, resolvedLocale } from './l10n';
import { buildWebviewLocalization } from './webviewLocalization';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from './utils/webviewUtils';

export const WORK_ITEMS_VIEW_TYPE = 'aiFluencyWorkItems';

/** What the panel needs from the extension. */
export interface WorkItemsHost {
	extensionUri: vscode.Uri;
	ecosystems: readonly IEcosystemAdapter[];
	getSessionFiles(): Promise<string[]>;
	getCachedSession(sessionFile: string): SessionFileCache | undefined;
	getEditorName(sessionFile: string): string;
	/** Called every time the panel is opened or revealed, so What's New knows the user found it. */
	onShown(): void;
	warn(message: string): void;
}

/**
 * The cached sessions active inside the window, as collector inputs. A session the cache has
 * not analysed yet, or one with no recorded activity time, is left out: it has nothing to show.
 */
export function workItemInputs(
	host: Pick<WorkItemsHost, 'getCachedSession' | 'getEditorName'>, sessionFiles: readonly string[], now: Date, windowDays: number = WORK_ITEMS_WINDOW_DAYS,
): WorkItemSessionInput[] {
	const since = now.getTime() - windowDays * 86_400_000;
	const inputs: WorkItemSessionInput[] = [];
	for (const sessionFile of sessionFiles) {
		const cached = host.getCachedSession(sessionFile);
		const last = cached?.lastInteraction ? Date.parse(cached.lastInteraction) : NaN;
		if (!cached || Number.isNaN(last) || last < since) { continue; }
		inputs.push({
			sessionFile,
			editor: host.getEditorName(sessionFile),
			title: cached.title,
			repository: cached.repository || undefined,
			firstInteraction: cached.firstInteraction,
			lastInteraction: cached.lastInteraction,
			tokens: cached.actualTokens || cached.tokens,
			interactions: cached.interactions,
		});
	}
	return inputs;
}

export class WorkItemsPanel {
	private panel: vscode.WebviewPanel | undefined;
	private building: Promise<void> | undefined;

	constructor(private readonly host: WorkItemsHost) {}

	/** Opens the panel, or reveals it when already open. */
	show(): void {
		this.host.onShown();
		if (this.panel) { this.panel.reveal(); return; }
		const panel = vscode.window.createWebviewPanel(
			WORK_ITEMS_VIEW_TYPE,
			l10nT('workItems.title'),
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				],
			},
		);
		this.panel = panel;
		panel.webview.html = this.getHtml(panel.webview);
		panel.webview.onDidReceiveMessage((message: { command?: string }) => {
			if (message?.command === 'ready' || message?.command === 'refresh') { void this.build(); }
		});
		panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; } });
	}

	/** Builds the report and posts it; concurrent requests share one build. */
	private build(): Promise<void> {
		this.building ??= this.runBuild().finally(() => { this.building = undefined; });
		return this.building;
	}

	private post(message: unknown): void {
		void this.panel?.webview.postMessage(message);
	}

	private async runBuild(): Promise<void> {
		try {
			const now = new Date();
			const inputs = workItemInputs(this.host, await this.host.getSessionFiles(), now);
			const report = await collectWorkItemReport(this.host.ecosystems, inputs, { now });
			this.post({ command: 'data', data: buildWorkItemsViewData(report, now) });
		} catch (error) {
			this.host.warn(`Work view: could not build work items: ${String(error)}`);
			this.post({ command: 'error' });
		}
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'work-items.js'));
		const initial = JSON.stringify({
			data: null,
			loading: true,
			localization: buildWebviewLocalization(l10nT),
			language: resolvedLocale(vscode.env.language),
		}).replace(/</g, '\\u003c');
		return `<!DOCTYPE html>
		<html lang="en">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			${getCodiconStylesheetTag(webview, this.host.extensionUri)}
			<title>${l10nT('workItems.title')}</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_WORK_ITEMS__ = ${initial};</script>
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
