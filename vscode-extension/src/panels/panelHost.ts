/** The part of `CopilotTokenTracker` every panel controller relies on. */
import type * as vscode from 'vscode';
import type { FeatureViewId } from '../whatsNew/catalog';
import type { PanelSlots } from './panelSlots';

/** A message a webview posted to the extension. Its fields are untrusted until checked. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- handlers narrow each field they use
export type WebviewMessage = { command: string; [key: string]: any };

/**
 * Each controller extends this with the few extra members it needs, so its constructor argument
 * documents what it can reach and a test can pass a small fake.
 */
export interface PanelHost {
	readonly context: vscode.ExtensionContext;
	readonly extensionUri: vscode.Uri;
	readonly panels: PanelSlots;
	log(message: string): void;
	warn(message: string): void;
	error(message: string, error?: unknown): void;
	/** Runs a webview command unless the same one is still running, and logs its failure. */
	dispatch(commandKey: string, handler: () => unknown): Promise<void>;
	/** Handles the commands every view can post (navigation, extension buttons); false when it is not one. */
	dispatchSharedCommand(message: WebviewMessage): Promise<boolean>;
	/** The inline scripts every view's document starts with; `probeViewId` adds the view-regression probe. */
	getSharedPanelScripts(nonce: string, probeViewId?: string): string;
	getWebviewLocalization(): Record<string, string>;
	getWebviewLocaleFields(): { localization: Record<string, string>; language: string };
	/** Sends a tab or section the user asked for to a view that has just become ready. */
	flushPendingSurfaceReveal(view: FeatureViewId): void;
}
