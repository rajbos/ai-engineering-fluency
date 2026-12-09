/**
 * The Wrapped panel: a year-in-review story (totals, top models and tools, rhythm, archetype)
 * told as animated slides over a 3D scene.
 *
 * Self-contained so `extension.ts` only has to hand over a {@link WrappedHost}: the panel owns
 * its webview and builds its payload from the session cache plus the retained usage history
 * (`src/wrappedBuilder.ts`). Everything it shows is derived locally and is never uploaded; the
 * summary image leaves the machine only when the user saves and shares it themselves.
 */
import * as vscode from 'vscode';
import type { SessionFileCache } from '../../src/types';
import type { SessionAggregateInput } from '../../src/statsHelpers';
import { buildWrappedData, wrappedPeriodWindows, type WrappedSessionInput } from '../../src/wrappedBuilder';
import modelPricingData from '../../src/modelPricing.json';
import toolNamesData from '../../src/toolNames.json';
import type { ModelPricing } from '../../src/types';
import { t as l10nT, resolvedLocale } from './l10n';
import { buildWebviewLocalization } from './webviewLocalization';
import { buildCspMeta, getCodiconStylesheetTag, getNonce } from './utils/webviewUtils';

export const WRAPPED_VIEW_TYPE = 'aiFluencyWrapped';
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
/** Upper bound for a saved summary image; the card is about 1 MB, so anything near this is not ours. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Longest summary text the panel will put on the clipboard. */
const MAX_SUMMARY_LENGTH = 4000;

/** What the panel needs from the extension. */
export interface WrappedHost {
	extensionUri: vscode.Uri;
	getSessionFiles(): Promise<string[]>;
	getCachedSession(sessionFile: string): SessionFileCache | undefined;
	getEditorName(sessionFile: string): string;
	/** Sessions whose files are gone but whose usage was retained, active on or after `cutoffMs`. */
	getRetainedSessions(liveFiles: readonly string[], cutoffMs: number): SessionAggregateInput[];
	warn(message: string): void;
}

/** Start (ms) of the earliest day any Wrapped period reaches back to. */
export function wrappedCutoffMs(now: Date): number {
	const earliest = wrappedPeriodWindows(now).map(window => window.startDay).sort()[0];
	return new Date(`${earliest}T00:00:00`).getTime();
}

/**
 * Every session the builder should see: the fully analysed cache entries of the files that
 * exist, plus the retained usage of files that are gone. A details-only placeholder carries no
 * real totals and is left out.
 */
export function wrappedSessionInputs(
	host: Pick<WrappedHost, 'getCachedSession' | 'getEditorName' | 'getRetainedSessions'>, sessionFiles: readonly string[], now: Date,
): WrappedSessionInput[] {
	const inputs: WrappedSessionInput[] = [];
	for (const sessionFile of sessionFiles) {
		const cached = host.getCachedSession(sessionFile);
		if (!cached || cached.detailsOnly) { continue; }
		inputs.push({ editor: host.getEditorName(sessionFile), session: cached, sessionFile });
	}
	for (const retained of host.getRetainedSessions(sessionFiles, wrappedCutoffMs(now))) {
		inputs.push({ editor: retained.editorType, session: retained.sessionData, sessionFile: retained.sessionFile });
	}
	return inputs;
}

/** The bytes of a PNG data URL, or undefined when it is not one, is empty or is implausibly large. */
export function decodePngDataUrl(dataUrl: unknown): Buffer | undefined {
	if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) { return undefined; }
	const base64 = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) { return undefined; }
	const bytes = Buffer.from(base64, 'base64');
	const isPng = bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	return isPng && bytes.length <= MAX_IMAGE_BYTES ? bytes : undefined;
}

type WrappedMessage = { command?: string; dataUrl?: unknown; text?: unknown; fileName?: unknown };

export class WrappedPanel {
	private panel: vscode.WebviewPanel | undefined;
	private building: Promise<void> | undefined;

	constructor(private readonly host: WrappedHost) {}

	/** Opens the panel, or reveals it when already open. */
	show(): void {
		if (this.panel) { this.panel.reveal(); return; }
		const panel = vscode.window.createWebviewPanel(
			WRAPPED_VIEW_TYPE,
			l10nT('wrapped.title'),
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
		panel.webview.onDidReceiveMessage((message: WrappedMessage) => { void this.handleMessage(message); });
		panel.onDidDispose(() => { if (this.panel === panel) { this.panel = undefined; } });
	}

	private async handleMessage(message: WrappedMessage): Promise<void> {
		switch (message?.command) {
			case 'ready':
			case 'refresh':
				await this.build();
				break;
			case 'saveImage':
				await this.saveImage(message);
				break;
			case 'copySummary':
				await this.copySummary(message.text);
				break;
		}
	}

	/** Builds the payload and posts it; concurrent requests share one build. */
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
			const inputs = wrappedSessionInputs(this.host, await this.host.getSessionFiles(), now);
			const data = buildWrappedData(inputs, {
				now,
				modelPricing: modelPricingData.pricing as { [key: string]: ModelPricing },
				toolNameMap: toolNamesData as Record<string, string>,
			});
			this.post({ command: 'data', data });
		} catch (error) {
			this.host.warn(`Wrapped: could not build the review: ${String(error)}`);
			this.post({ command: 'error' });
		}
	}

	private async saveImage(message: WrappedMessage): Promise<void> {
		const bytes = decodePngDataUrl(message.dataUrl);
		if (!bytes) {
			this.host.warn('Wrapped: ignored a summary image that is not a PNG.');
			return;
		}
		const requested = typeof message.fileName === 'string' && /^[\w-]{1,60}\.png$/.test(message.fileName) ? message.fileName : 'ai-engineering-wrapped.png';
		const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(requested), filters: { PNG: ['png'] }, title: l10nT('wrapped.save.dialogTitle') });
		if (!uri) { return; }
		try {
			await vscode.workspace.fs.writeFile(uri, bytes);
			void vscode.window.showInformationMessage(l10nT('wrapped.save.done', uri.fsPath));
		} catch (error) {
			this.host.warn(`Wrapped: could not save the summary image: ${String(error)}`);
			void vscode.window.showErrorMessage(l10nT('wrapped.save.failed'));
		}
	}

	private async copySummary(text: unknown): Promise<void> {
		if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SUMMARY_LENGTH) { return; }
		await vscode.env.clipboard.writeText(text);
		void vscode.window.showInformationMessage(l10nT('wrapped.copy.done'));
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'wrapped.js'));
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
			<title>${l10nT('wrapped.title')}</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_WRAPPED__ = ${initial};</script>
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
