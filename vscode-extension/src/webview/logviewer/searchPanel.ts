/**
 * Cross-session search box for the Session Log Viewer (issue #2808).
 *
 * The bar posts `{ command: 'searchSessions', requestId, query }` to the extension host
 * (which runs the shared local index) and renders the `searchResults` response below the
 * turns header. A hit in the open session scrolls to and highlights that turn; a hit in
 * another session posts `openSearchResult` so the host opens the log viewer at that turn.
 * The whole box is only rendered when the host payload says `searchSupported`, so hosts
 * without an index (desktop/JetBrains/VS sidecars) show no dead search UI.
 */
import { setHtml } from '../shared/domUtils';
import {
	extractSearchResultsMessage,
	renderSearchBarHtml,
	renderSearchPendingHtml,
	renderSearchResultsHtml,
} from '../shared/searchResults';
/** The slice of the log-viewer payload the search panel needs. */
interface SearchPanelData { file: string; searchSupported?: boolean }

const INPUT_ID = 'logviewer-search-input';
const BUTTON_ID = 'logviewer-search-btn';
const RESULTS_ID = 'logviewer-search-results';
const SEARCH_LIMIT = 25;
const DEBOUNCE_MS = 250;

let currentFile = '';
let postToHost: (message: unknown) => void = () => undefined;
let scrollToTurn: (turnNumber: number) => void = () => undefined;
let latestRequestId = 0;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let wired = false;

/** The search bar markup, or '' when the host does not support search. */
export function logviewerSearchBarHtml(data: SearchPanelData): string {
	return data.searchSupported === true ? renderSearchBarHtml(INPUT_ID, BUTTON_ID) : '';
}

function postSearch(): void {
	const input = document.getElementById(INPUT_ID) as HTMLInputElement | null;
	const text = input?.value ?? '';
	if (!text.trim()) { return; }
	latestRequestId++;
	postToHost({ command: 'searchSessions', requestId: latestRequestId, query: { text, limit: SEARCH_LIMIT } });
	setResultsHtml(renderSearchPendingHtml());
}

function setResultsHtml(html: string): void {
	const container = document.getElementById(RESULTS_ID);
	if (container) { setHtml(container, html); }
}

/** Handle a host `searchResults` message; stale responses (older requestId) are ignored. */
export function handleLogviewerSearchMessage(message: Record<string, unknown>): void {
	const parsed = extractSearchResultsMessage(message);
	if (!parsed || parsed.requestId < latestRequestId) { return; }
	if (parsed.error || !parsed.response) {
		setResultsHtml(renderSearchResultsHtml(undefined, undefined, parsed.error ?? 'search failed'));
		return;
	}
	setResultsHtml(renderSearchResultsHtml(parsed.response, currentFile));
}

function onSearchClick(event: Event): void {
	const target = event.target as HTMLElement;
	const hit = target.closest<HTMLElement>('.search-hit');
	if (hit) {
		const file = hit.getAttribute('data-file') ?? '';
		const turn = Number(hit.getAttribute('data-turn'));
		if (!file || !Number.isSafeInteger(turn) || turn < 1) { return; }
		if (file === currentFile) {
			scrollToTurn(turn);
		} else {
			postToHost({ command: 'openSearchResult', file, turnNumber: turn });
		}
		return;
	}
	if (target.closest(`#${BUTTON_ID}`)) { postSearch(); }
}

function onSearchInput(): void {
	if (debounceTimer) { clearTimeout(debounceTimer); }
	debounceTimer = setTimeout(postSearch, DEBOUNCE_MS);
}

/** Wire the search bar, results and clicks. Call once per page load with the log-viewer context. */
export function wireLogviewerSearch(
	data: SearchPanelData,
	postMessage: (message: unknown) => void,
	scrollToTurnFn: (turnNumber: number) => void,
): void {
	if (data.searchSupported !== true || wired) { return; }
	wired = true;
	currentFile = data.file;
	postToHost = postMessage;
	scrollToTurn = scrollToTurnFn;
	document.getElementById(INPUT_ID)?.addEventListener('input', onSearchInput);
	document.getElementById(INPUT_ID)?.addEventListener('keydown', (e) => {
		if ((e as KeyboardEvent).key === 'Enter') { if (debounceTimer) { clearTimeout(debounceTimer); } postSearch(); }
	});
	document.getElementById(BUTTON_ID)?.addEventListener('click', postSearch);
	document.addEventListener('click', onSearchClick);
}
