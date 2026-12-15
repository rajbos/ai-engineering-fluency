/**
 * The webview panels the extension can have open at once, one slot per view.
 *
 * Panel controllers read and write their own slot; anything that concerns every open panel
 * (disposal, broadcasts) goes through the helpers here, so adding a view cannot miss one of them.
 */
import type * as vscode from 'vscode';
import { disposePanels } from '../panelDisposal';

/** Disposal follows this order. */
export const PANEL_IDS = [
	'details', 'chart', 'analysis', 'maturity', 'dashboard', 'fluencyLevelViewer',
	'environmental', 'efficiency', 'logViewer', 'diagnostics',
] as const;

export type PanelId = typeof PANEL_IDS[number];

/** The open panel of each view; a closed one is undefined. */
export type PanelSlots = { [id in PanelId]?: vscode.WebviewPanel };

/** Whether a panel is still open and shown in one of the editor columns. */
export function isPanelOpen(panel: vscode.WebviewPanel): boolean {
	return panel.viewColumn !== undefined;
}

/** Posts a message to every open panel, leaving out the views in `except`. */
export function postToOpenPanels(panels: PanelSlots, message: object, except: readonly PanelId[] = []): void {
	for (const id of PANEL_IDS) {
		const panel = panels[id];
		if (panel && !except.includes(id) && isPanelOpen(panel)) { void panel.webview.postMessage(message); }
	}
}

/**
 * Disposes every open panel. Disposing fires each panel's onDidDispose handler, which clears its
 * slot and its per-panel state, so the panels are collected before the first one is disposed.
 */
export function disposeOpenPanels(panels: PanelSlots): void {
	disposePanels(PANEL_IDS.map(id => panels[id]));
}
