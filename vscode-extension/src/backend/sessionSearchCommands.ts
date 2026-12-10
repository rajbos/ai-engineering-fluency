/**
 * Webview command handlers for cross-session search (issue #2808), kept out of
 * extension.ts (which is pinned by the max-lines ceiling). The host pieces they
 * need are injected through {@link SessionSearchCommandDeps}; all search logic
 * itself lives in the shared src/sessionSearch*.ts modules via SessionSearchService.
 */
import type * as vscode from 'vscode';
import type { SessionSearchQuery, SessionSearchResponse } from '../../../src/sessionSearch';
import { parseWebviewTurnNumber } from '../sessionFilePathGuard';

/** The host services the search commands need, injected by extension.ts. */
export interface SessionSearchCommandDeps {
	/** Run a query against the shared local index. */
	search: (query: SessionSearchQuery) => Promise<SessionSearchResponse>;
	/** Output-channel error sink. */
	error: (msg: string, err?: unknown) => void;
	/** User-facing error toast. */
	showError: (msg: string) => void;
	/** The extension's in-flight command deduper. */
	dispatch: (key: string, handler: () => unknown) => Promise<void>;
	/** Validate a webview-supplied session path before opening it. */
	checkSessionFile: (file: unknown, source: string) => Promise<string | undefined>;
	/** Open the Session Log Viewer, optionally at a turn. */
	openLogViewer: (file: string, turnNumber?: number) => Promise<void>;
	/** The current log-viewer panel, when open. */
	logViewerPanel: () => vscode.WebviewPanel | undefined;
}

/** Normalize a webview `searchSessions` query payload into the shared query type. */
export function normalizeSearchQuery(rawQuery: unknown): SessionSearchQuery {
	const q = (rawQuery ?? {}) as Record<string, unknown>;
	const text = typeof q.text === 'string' ? q.text : '';
	return {
		text,
		...(typeof q.editor === 'string' && q.editor ? { editor: q.editor } : {}),
		...(typeof q.repo === 'string' && q.repo ? { repo: q.repo } : {}),
		...(typeof q.since === 'string' && q.since ? { since: q.since } : {}),
		...(q.role === 'user' || q.role === 'assistant' ? { role: q.role } : {}),
		...(typeof q.limit === 'number' && Number.isFinite(q.limit) && q.limit > 0 ? { limit: Math.floor(q.limit) } : {}),
	};
}

/**
 * Handle `{ command: 'searchSessions', requestId, query }` from a webview (Usage
 * Analysis sessions tab or the log viewer): bring the local index up to date, run
 * the query, and post `{ command: 'searchResults', requestId, response | error }`
 * back to the requesting panel. 100% local.
 */
export async function handleWebviewSearchSessions(
	deps: SessionSearchCommandDeps,
	message: Record<string, unknown>,
	panel: vscode.WebviewPanel | undefined,
): Promise<void> {
	const requestId = typeof message.requestId === 'number' ? message.requestId : 0;
	try {
		const response = await deps.search(normalizeSearchQuery(message.query));
		panel?.webview.postMessage({ command: 'searchResults', requestId, response });
	} catch (err) {
		deps.error('searchSessions: error', err);
		panel?.webview.postMessage({ command: 'searchResults', requestId, error: 'search failed' });
	}
}

/**
 * The log viewer's two search commands: `searchSessions` (run a query) and
 * `openSearchResult` (a hit in another session — open the log viewer at that turn).
 * Returns true when the message was one of them.
 */
export async function tryHandleLogViewerSearchCommand(
	deps: SessionSearchCommandDeps,
	message: { command: string; [key: string]: unknown },
): Promise<boolean> {
	if (message.command === 'searchSessions') {
		await handleWebviewSearchSessions(deps, message, deps.logViewerPanel());
		return true;
	}
	if (message.command === 'openSearchResult') {
		const file = await deps.checkSessionFile(message.file, 'openSearchResult:logviewer');
		if (file) {
			const turnNumber = parseWebviewTurnNumber(message.turnNumber);
			await deps.dispatch('openSearchResult:logviewer', async () => {
				try { await deps.openLogViewer(file, turnNumber); }
				catch { deps.showError('Could not open log viewer: ' + file); }
			});
		}
		return true;
	}
	return false;
}
