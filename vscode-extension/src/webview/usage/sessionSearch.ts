/**
 * Cross-session search box for the Usage Analysis "Recent Sessions" tab (issue #2808).
 *
 * Posts `{ command: 'searchSessions', requestId, query }` to the extension host (which
 * runs the shared local index) and renders the `searchResults` response under the
 * sessions section. Clicking a result row posts the existing `openSessionFile` command
 * with the hit's file and turn, deep-linking into the Session Log Viewer at that turn.
 * The bar is only rendered when the host payload says `searchSupported`, so hosts
 * without an index (desktop/JetBrains/VS sidecars) show no dead search UI.
 */
import { setHtml } from '../shared/domUtils';
import {
	extractSearchResultsMessage,
	renderSearchBarHtml,
	renderSearchPendingHtml,
	renderSearchResultsHtml,
} from '../shared/searchResults';

const INPUT_ID = 'sessions-search-input';
const BUTTON_ID = 'sessions-search-btn';
const RESULTS_ID = 'sessions-search-results';
const SEARCH_LIMIT = 25;
const DEBOUNCE_MS = 250;

let supported = false;
let postToHost: (message: unknown) => void = () => undefined;
let latestRequestId = 0;
let currentQuery = '';
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let wired = false;

/** The search bar markup for the sessions tab, or '' when the host has no search index. */
export function sessionsSearchBarHtml(): string {
	return supported ? renderSearchBarHtml(INPUT_ID, BUTTON_ID, currentQuery) : '';
}

/** A host message (e.g. a late `updateStats` on a cold-opened panel) can still announce search support. */
export function noteHostSearchSupport(value: unknown): void {
	if (value === true) { supported = true; }
}

/** Enable the bar (the host payload carries searchSupported) and bind the document-level listeners once. */
export function wireSessionsSearch(searchSupported: boolean, postMessage: (message: unknown) => void): void {
	supported = searchSupported;
	postToHost = postMessage;
	if (wired) { return; }
	wired = true;
	document.addEventListener('input', (event) => {
		if ((event.target as HTMLElement)?.id !== INPUT_ID) { return; }
		currentQuery = (event.target as HTMLInputElement).value;
		if (debounceTimer) { clearTimeout(debounceTimer); }
		debounceTimer = setTimeout(postSearch, DEBOUNCE_MS);
	});
	document.addEventListener('keydown', (event) => {
		if ((event.target as HTMLElement)?.id !== INPUT_ID) { return; }
		if ((event as KeyboardEvent).key === 'Enter') {
			if (debounceTimer) { clearTimeout(debounceTimer); }
			postSearch();
		}
	});
	document.addEventListener('click', (event) => {
		const target = event.target as HTMLElement;
		if (target.closest(`#${BUTTON_ID}`)) { postSearch(); return; }
		const hit = target.closest<HTMLElement>('.search-hit');
		if (!hit) { return; }
		const file = hit.getAttribute('data-file') ?? '';
		const turn = Number(hit.getAttribute('data-turn'));
		if (file && Number.isSafeInteger(turn) && turn > 0) {
			// Existing deep-link: opens the Session Log Viewer at the matching turn.
			postToHost({ command: 'openSessionFile', file, turnNumber: turn });
		}
	});
}

function postSearch(): void {
	const input = document.getElementById(INPUT_ID) as HTMLInputElement | null;
	const text = input?.value ?? currentQuery;
	currentQuery = text;
	if (!text.trim()) { return; }
	latestRequestId++;
	postToHost({ command: 'searchSessions', requestId: latestRequestId, query: { text, limit: SEARCH_LIMIT } });
	const container = document.getElementById(RESULTS_ID);
	if (container) { setHtml(container, renderSearchPendingHtml()); }
}

/** Handle a host `searchResults` message; stale responses (older requestId) are ignored. */
export function handleSessionsSearchMessage(message: Record<string, unknown>): void {
	const parsed = extractSearchResultsMessage(message);
	if (!parsed || parsed.requestId < latestRequestId) { return; }
	const container = document.getElementById(RESULTS_ID);
	if (!container) { return; }
	if (parsed.error || !parsed.response) {
		setHtml(container, renderSearchResultsHtml(undefined, undefined, parsed.error ?? 'search failed'));
		return;
	}
	setHtml(container, renderSearchResultsHtml(parsed.response));
}
