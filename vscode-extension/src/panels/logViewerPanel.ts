/**
 * The Session Log Viewer: one session turn by turn, plus opening its raw or formatted file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import type { ChatTurn, SessionLogData } from '../../../src/types';
import type { WindsurfDataAccess } from '../../../src/windsurf';
import { type SessionSearchCommandDeps, tryHandleLogViewerSearchCommand } from '../backend/sessionSearchCommands';
import { buildCspMeta, getNonce } from '../utils/webviewUtils';
import { webviewDocumentLanguage } from '../webviewDocumentLanguage';
import type { PanelHost } from './panelHost';
import type { SessionLogReader } from '../services/sessionLogReader';
import { plainNotificationText } from '../utils/notificationText';

/** What {@link LogViewerPanel} needs from the extension; `CopilotTokenTracker` provides it. */
export interface LogViewerPanelHost extends PanelHost {
	/** Host deps for the search webview commands, kept out of this file by the max-lines pin. */
	readonly searchCommandDeps: SessionSearchCommandDeps;
	readonly windsurf: WindsurfDataAccess;
	/** Returns the first adapter that claims this session file, or null for Copilot Chat sessions. */
	findEcosystem(sessionFile: string): IEcosystemAdapter | null;
	getCompactNumbersSetting(): boolean;
	readonly sessionLog: Pick<SessionLogReader, 'getSessionLogData'>;
	isUuidPointerFile(content: string): boolean;
	/** The shared loading screen — the one document that deliberately still declares `lang="en"`. */
	getLoadingHtml(webview: vscode.Webview, startedAtMs?: number): string;
}

export class LogViewerPanel {
	private logViewerSessionFilePath: string = '';
	private logViewerStrict = false;
	private logViewerCurrentData?: SessionLogData;

	constructor(private readonly host: LogViewerPanelHost) {}

	public async showLogViewer(sessionFilePath: string, focusedTurnNumber?: number, strict = false): Promise<void> {
		if (this.host.windsurf.isWindsurfSessionFile(sessionFilePath)) {
			const trajectoryId = this.host.windsurf.extractTrajectoryId(sessionFilePath);
			const pbPath = path.join(os.homedir(), '.codeium', 'windsurf', 'cascade', `${trajectoryId}.pb`);
			const editorLabel = this.host.windsurf.getFamilyEditorName(sessionFilePath);
			vscode.window.showInformationMessage(
				plainNotificationText(`${editorLabel} sessions are stored as binary protobuf files and cannot be viewed as text. The session file is: ${pbPath}`),
				'Reveal in Explorer'
			).then(choice => {
				if (choice === 'Reveal in Explorer') {
					vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(pbPath));
				}
			});
			return;
		}
		if (this.host.panels.logViewer) { this.host.panels.logViewer.dispose(); this.host.panels.logViewer = undefined; }
		this.logViewerCurrentData = undefined;
		this.logViewerSessionFilePath = sessionFilePath;
		this.logViewerStrict = strict;
		this.host.panels.logViewer = vscode.window.createWebviewPanel(
			'copilotLogViewer', `Session: ${path.basename(sessionFilePath)}`,
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: false },
			{
				enableScripts: true,
				retainContextWhenHidden: false,
				localResourceRoots: [
					vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview'),
					vscode.Uri.joinPath(this.host.extensionUri, 'media'),
				],
			}
		);
		this.host.panels.logViewer.webview.onDidReceiveMessage(async (message) => { await this.handleLogViewerMessage(message); });
		this.host.panels.logViewer.onDidDispose(() => { this.host.panels.logViewer = undefined; });

		const panel = this.host.panels.logViewer;
		panel.webview.html = this.host.getLoadingHtml(panel.webview);
		const loading = (async () => {
			const logData = await this.host.sessionLog.getSessionLogData(sessionFilePath, strict);
			if (this.host.panels.logViewer !== panel) {
				if (strict) { throw new Error('Session viewer was closed or replaced before loading completed.'); }
				return;
			}
			this.logViewerCurrentData = logData;
			panel.title = `Session: ${logData.title || path.basename(sessionFilePath)}`;
			panel.webview.html = this.getLogViewerHtml(panel.webview, logData, focusedTurnNumber);
		})();
		if (strict) {
			try { await loading; }
			catch (error) { if (this.host.panels.logViewer === panel) { panel.dispose(); } throw error; }
		}
	}

	private async handleLogViewerMessage(message: any): Promise<void> {
		if (await this.host.dispatchSharedCommand(message)) { return; }
		if (await tryHandleLogViewerSearchCommand(this.host.searchCommandDeps, message)) { return; }
		const logData = this.logViewerCurrentData;
		const sessionFilePath = this.logViewerSessionFilePath;
		switch (message.command) {
			case 'openRawFile':
				await this.host.dispatch('openRawFile:logviewer', () => this.logViewerHandleOpenRawFile(sessionFilePath)); break;
			case 'showToolCallPretty': {
				if (!logData) { break; }
				const { turnNumber, toolCallIdx } = message as { turnNumber: number; toolCallIdx: number };
				try { await this.logViewerShowToolCallPretty(turnNumber, toolCallIdx, logData); }
				catch (err) { this.host.error('showToolCallPretty: error', err); vscode.window.showErrorMessage('Could not open formatted tool call.'); }
				break;
			}
			case 'revealToolCallSource': {
				if (!logData) { break; }
				const { turnNumber, toolCallIdx } = message as { turnNumber: number; toolCallIdx: number };
				try { await this.logViewerRevealToolCallSource(turnNumber, toolCallIdx, logData, sessionFilePath); }
				catch (err) { this.host.error('revealToolCallSource: error', err); vscode.window.showErrorMessage('Could not reveal tool call in file.'); }
				break;
			}
			case 'refreshSession': {
				try {
					const newData = await this.host.sessionLog.getSessionLogData(sessionFilePath, this.logViewerStrict);
					this.logViewerCurrentData = newData;
					if (this.host.panels.logViewer) {
						this.host.panels.logViewer.webview.html = this.getLogViewerHtml(this.host.panels.logViewer.webview, newData);
					}
				} catch (err) {
					this.host.error('refreshSession: error', err);
					vscode.window.showErrorMessage('Could not refresh session data.');
				}
				break;
			}
		}
	}

	private async logViewerHandleOpenRawFile(sessionFilePath: string): Promise<void> {
		try {
			const rawEco = this.host.findEcosystem(sessionFilePath);
			const rawContent = rawEco?.getRawFileContent?.(sessionFilePath);
			if (rawContent !== undefined) {
				const doc = await vscode.workspace.openTextDocument({ content: rawContent, language: 'json' });
				await vscode.window.showTextDocument(doc);
			} else {
				await vscode.window.showTextDocument(vscode.Uri.file(sessionFilePath));
			}
		} catch { vscode.window.showErrorMessage(plainNotificationText('Could not open raw file: ' + sessionFilePath)); }
	}

	private logViewerSafeParse(text?: string): any {
		if (!text) { return text; }
		try { return JSON.parse(text); } catch { return text; }
	}

	private logViewerMapTurnForContext(t?: ChatTurn): any {
		if (!t) { return undefined; }
		return { turnNumber: t.turnNumber, timestamp: t.timestamp, mode: t.mode, model: t.model, userMessage: t.userMessage, assistantResponse: t.assistantResponse, inputTokensEstimate: t.inputTokensEstimate, outputTokensEstimate: t.outputTokensEstimate, toolCalls: t.toolCalls?.map((tc, idx) => ({ index: idx, toolName: tc.toolName, arguments: tc.arguments, result: tc.result })) };
	}

	private logViewerMapToolCallForContext(tc: { toolName: string; arguments?: string; result?: string }, idx: number, parentTurn?: ChatTurn, fallbackTurnNumber?: number): any {
		return { turn: parentTurn?.turnNumber ?? fallbackTurnNumber, toolCallIdx: idx, toolName: tc.toolName, model: parentTurn?.model, mode: parentTurn?.mode, timestamp: parentTurn?.timestamp, userMessage: parentTurn?.userMessage, assistantResponse: parentTurn?.assistantResponse, inputTokensEstimate: parentTurn?.inputTokensEstimate, outputTokensEstimate: parentTurn?.outputTokensEstimate, argumentsRaw: tc.arguments ?? null, argumentsParsed: this.logViewerSafeParse(tc.arguments), resultRaw: tc.result ?? null, resultParsed: this.logViewerSafeParse(tc.result) };
	}

	private async logViewerShowToolCallPretty(turnNumber: number, toolCallIdx: number, logData: SessionLogData): Promise<void> {
		const turn = logData.turns.find(t => t.turnNumber === turnNumber);
		const turnIndex = logData.turns.findIndex(t => t.turnNumber === turnNumber);
		const toolCall = turn?.toolCalls?.[toolCallIdx];
		if (!toolCall) { this.host.log('showToolCallPretty: tool call not found in session data'); vscode.window.showInformationMessage('Tool call not found in session data.'); return; }
		const sanitize = (name: string) => name.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 60) || 'toolcall';
		const prettyName = sanitize(`${toolCall.toolName || 'tool'}-turn-${turnNumber}-call-${toolCallIdx}`);
		const prettyPayload = {
			turnBefore: turnIndex > 0 ? this.logViewerMapTurnForContext(logData.turns[turnIndex - 1]) : undefined,
			toolCall: this.logViewerMapToolCallForContext(toolCall, toolCallIdx, turn, turnNumber),
			turnAfter: turnIndex >= 0 && turnIndex < logData.turns.length - 1 ? this.logViewerMapTurnForContext(logData.turns[turnIndex + 1]) : undefined
		};
		const prettyUri = vscode.Uri.parse(`untitled:${prettyName}.json`);
		const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === prettyUri.toString());
		if (openDoc) { await vscode.window.showTextDocument(openDoc, { preview: true }); return; }
		const doc = await vscode.workspace.openTextDocument(prettyUri);
		const editor = await vscode.window.showTextDocument(doc, { preview: true });
		await editor.edit((eb) => { eb.insert(new vscode.Position(0, 0), JSON.stringify(prettyPayload, null, 2)); });
		await vscode.languages.setTextDocumentLanguage(doc, 'json');
	}

	private async logViewerRevealToolCallSource(turnNumber: number, toolCallIdx: number, logData: SessionLogData, sessionFilePath: string): Promise<void> {
		this.host.log(`revealToolCallSource: turn=${turnNumber}, toolCallIdx=${toolCallIdx}, file=${sessionFilePath}`);
		const turn = logData.turns.find(t => t.turnNumber === turnNumber);
		const toolCall = turn?.toolCalls?.[toolCallIdx];
		if (!toolCall) { this.host.log('revealToolCallSource: tool call not found in session data'); vscode.window.showInformationMessage('Tool call not found in session data.'); return; }
		const fileContent = await fs.promises.readFile(sessionFilePath, 'utf8');
		const searchTerm = toolCall.toolName || '';
		const matchIdx = searchTerm ? fileContent.indexOf(searchTerm) : -1;
		this.host.log(`revealToolCallSource: searchTerm='${searchTerm}', matchIdx=${matchIdx}`);
		const doc = await vscode.workspace.openTextDocument(sessionFilePath);
		const editor = await vscode.window.showTextDocument(doc);
		if (matchIdx >= 0) {
			const pos = doc.positionAt(matchIdx);
			editor.selection = new vscode.Selection(pos, pos);
			editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
		} else {
			vscode.window.showInformationMessage('Opened session file, but could not locate this tool call text.');
		}
	}

	/**
	 * Opens a JSONL file in a formatted view with array brackets and commas.
	 * Does not modify the original file.
	 */
	public async showFormattedJsonlFile(sessionFilePath: string): Promise<void> {
		// Windsurf/Devin sessions are binary protobuf files — open the real .pb file in the OS
		if (this.host.windsurf.isWindsurfSessionFile(sessionFilePath)) {
			const trajectoryId = this.host.windsurf.extractTrajectoryId(sessionFilePath);
			const pbPath = path.join(os.homedir(), '.codeium', 'windsurf', 'cascade', `${trajectoryId}.pb`);
			const editorLabel = this.host.windsurf.getFamilyEditorName(sessionFilePath);
			vscode.window.showInformationMessage(
				plainNotificationText(`${editorLabel} sessions are stored as binary protobuf files and cannot be viewed as text. The session file is: ${pbPath}`),
				'Reveal in Explorer'
			).then(choice => {
				if (choice === 'Reveal in Explorer') {
					vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(pbPath));
				}
			});
			return;
		}

		try {
			// Read the file content
			const fileContent = await fs.promises.readFile(sessionFilePath, 'utf-8');

			// Check if this is a UUID-only file (new Copilot CLI format)
			if (this.host.isUuidPointerFile(fileContent)) {
				vscode.window.showInformationMessage(
					plainNotificationText(`This file contains only a session ID (${fileContent.trim()}). The actual session data is stored elsewhere in the Copilot CLI format.`)
				);
				return;
			}

			// Parse JSONL into array of objects
			const lines = fileContent.trim().split('\n').filter(line => line.trim().length > 0);
			const jsonObjects: unknown[] = [];

			for (let i = 0; i < lines.length; i++) {
				try {
					const obj = JSON.parse(lines[i]);
					jsonObjects.push(obj);
				} catch (e) {
					// Skip malformed lines with detailed warning
					this.host.warn(`Skipping malformed line ${i + 1} in ${sessionFilePath}: ${e}`);
				}
			}

			// Format as JSON array
			const formattedJson = JSON.stringify(jsonObjects, null, 2);

			// Create an untitled document with the formatted content
			const fileName = path.basename(sessionFilePath, path.extname(sessionFilePath));
			const prettyUri = vscode.Uri.parse(`untitled:${fileName}-formatted.json`);

			// Check if this document is already open and close it to refresh
			const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === prettyUri.toString());
			if (openDoc) {
				// Close the existing document so we can create a fresh one with updated content
				const editor = vscode.window.visibleTextEditors.find(e => e.document === openDoc);
				if (editor) {
					await vscode.window.showTextDocument(openDoc, editor.viewColumn);
					await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
				}
			}

			// Create and open the document
			const doc = await vscode.workspace.openTextDocument(prettyUri);
			const editor = await vscode.window.showTextDocument(doc, { preview: true });

			// Insert the formatted JSON
			await editor.edit((editBuilder) => {
				editBuilder.insert(new vscode.Position(0, 0), formattedJson);
			});

			// Set language mode to JSON for syntax highlighting
			await vscode.languages.setTextDocumentLanguage(doc, 'json');

		} catch (error) {
			this.host.error(`Error formatting JSONL file ${sessionFilePath}:`, error);
			throw error;
		}
	}

	private getLogViewerHtml(webview: vscode.Webview, logData: SessionLogData, focusedTurnNumber?: number): string {
		const nonce = getNonce();
		const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.host.extensionUri, 'dist', 'webview', 'logviewer.js'));

		const initialData = JSON.stringify({ ...logData, focusedTurnNumber, compactNumbers: this.host.getCompactNumbersSetting(), searchSupported: true, ...this.host.getWebviewLocaleFields() }).replace(/</g, '\\u003c');

		return `<!DOCTYPE html>
		<html lang="${webviewDocumentLanguage(vscode.env.language)}">
		<head>
			<meta charset="UTF-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1.0" />
			${buildCspMeta(webview, nonce)}
			<title>Session Log Viewer</title>
		</head>
		<body>
			<div id="root"></div>
			<script nonce="${nonce}">window.__INITIAL_LOGDATA__ = ${initialData};</script>
			${this.host.getSharedPanelScripts(nonce)}
			<script nonce="${nonce}" src="${scriptUri}"></script>
		</body>
		</html>`;
	}
}
