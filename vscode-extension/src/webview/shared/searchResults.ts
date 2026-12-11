/**
 * Shared rendering for cross-session search results (issue #2808).
 *
 * Both the Usage Analysis sessions tab and the Session Log Viewer render the host's
 * `searchResults` response with these builders, so the two surfaces cannot drift.
 * All visible text goes through localize()/localizeFormat() and all session data
 * through escapeHtml — session text is untrusted.
 */
import { escapeHtml } from './formatUtils';
import { editorLogoHtml } from './editorLogos';
import { localize, localizeFormat } from './localization';
import type { SearchHit, SessionSearchResponse } from '../../../../src/sessionSearch';

/** The search input + button bar, shown only when the host supports search (searchSupported). */
export function renderSearchBarHtml(inputId: string, buttonId: string, currentValue = ''): string {
	const placeholder = escapeHtml(localize('search.placeholder'));
	const ariaLabel = escapeHtml(localize('search.ariaLabel'));
	const buttonLabel = escapeHtml(localize('search.button'));
	const value = currentValue ? ` value="${escapeHtml(currentValue)}"` : '';
	return `<div class="search-bar">
<input id="${escapeHtml(inputId)}" type="search" class="search-input" placeholder="${placeholder}" aria-label="${ariaLabel}" autocomplete="off" spellcheck="false"${value} />
<button type="button" id="${escapeHtml(buttonId)}" class="search-button">${buttonLabel}</button>
</div>`;
}

/** One result row: a button that deep-links into the session viewer at the matching turn. */
function searchHitRowHtml(hit: SearchHit): string {
	const file = escapeHtml(hit.sessionFile);
	const turn = hit.turnNumber;
	const title = escapeHtml(localizeFormat('search.openHit', turn));
	const editor = `${editorLogoHtml(hit.editor)} ${escapeHtml(hit.editor)}`;
	const where = escapeHtml(hit.repository ?? hit.workspacePath ?? hit.sessionFile);
	const sessionTitle = hit.title ? ` “${escapeHtml(hit.title)}”` : '';
	const meta = escapeHtml(localizeFormat('search.hitMeta', hit.turnNumber, hit.role, hit.timestamp ?? ''));
	const score = escapeHtml(localizeFormat('search.score', hit.score));
	const snippet = escapeHtml(hit.snippet);
	return `<button type="button" class="search-hit" data-file="${file}" data-turn="${turn}" title="${title}">
<span class="search-hit-head"><span class="search-hit-editor">${editor}</span><span class="search-hit-where">${where}${sessionTitle}</span><span class="search-hit-score">${score}</span></span>
<span class="search-hit-meta">${meta}</span>
<span class="search-hit-snippet">${snippet}</span>
</button>`;
}

function searchHitGroupHtml(label: string, hits: SearchHit[]): string {
	if (hits.length === 0) { return ''; }
	return `<div class="search-results-group">${escapeHtml(label)}</div>${hits.map(searchHitRowHtml).join('')}`;
}

/** The full results panel for a host response: header, in-this-session group, other sessions, or an empty state. */
export function renderSearchResultsHtml(response: SessionSearchResponse | undefined, currentFile?: string, error?: string): string {
	if (error || !response) {
		return `<div class="search-results"><div class="search-results-empty">${escapeHtml(localize('search.error'))}</div></div>`;
	}
	if (response.indexStats.sessions === 0) {
		return `<div class="search-results"><div class="search-results-empty">${escapeHtml(localize('search.emptyIndex'))}</div></div>`;
	}
	if (response.hits.length === 0) {
		return `<div class="search-results"><div class="search-results-empty">${escapeHtml(localize('search.noMatches'))}</div></div>`;
	}
	const header = escapeHtml(localizeFormat('search.resultsTitle', response.totalMatchingMessages, response.sessionsMatched));
	const inThis = currentFile ? response.hits.filter(h => h.sessionFile === currentFile) : [];
	const others = currentFile ? response.hits.filter(h => h.sessionFile !== currentFile) : response.hits;
	const groups = searchHitGroupHtml(localize('search.inThisSession'), inThis)
		+ searchHitGroupHtml(localize('search.otherSessions'), others);
	return `<div class="search-results"><div class="search-results-header">${header}</div>${groups}</div>`;
}

/** The "searching…" placeholder shown while the host builds/updates the index and answers. */
export function renderSearchPendingHtml(): string {
	return `<div class="search-results"><div class="search-results-empty">${escapeHtml(localize('search.indexing'))}</div></div>`;
}

/** The host→webview `searchResults` message shape. */
export interface SearchResultsMessage {
	command: string;
	requestId: number;
	response?: SessionSearchResponse;
	error?: string;
	[key: string]: unknown;
}

/** Extract a `searchResults` host message, or undefined for any other message. */
export function extractSearchResultsMessage(message: Record<string, unknown>): SearchResultsMessage | undefined {
	if (message.command !== 'searchResults') { return undefined; }
	return {
		command: 'searchResults',
		requestId: typeof message.requestId === 'number' ? message.requestId : 0,
		response: message.response as SessionSearchResponse | undefined,
		error: typeof message.error === 'string' ? message.error : undefined,
	};
}
