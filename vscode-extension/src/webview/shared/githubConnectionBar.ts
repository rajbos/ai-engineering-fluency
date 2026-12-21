/**
 * The warning bar shown above GitHub-backed data when the extension has no working GitHub
 * connection (see `githubConnectionState.ts`). The host decides the state and remembers a
 * dismissal; the bar only renders it and reports clicks:
 * - "Open GitHub Auth" posts the shared `openViewIndexEntry` command for Diagnostics › Settings ›
 *   GitHub Auth, the same navigation the View index uses.
 * - "Dismiss" posts `dismissGitHubConnectionWarning`; the host re-posts the state with `dismissed`.
 *
 * Every bar sits in a `github-connection-bar-slot` element, so a state update can refill them all
 * in place without re-rendering the tab around them.
 */
import type { GitHubConnectionState, GitHubLookupFailureKind } from '../../githubConnectionState';
import { escapeHtml } from './formatUtils';
import { localize } from './localization';

export const GITHUB_CONNECTION_BAR_CLASS = 'github-connection-bar';
export const GITHUB_CONNECTION_BAR_SLOT_CLASS = 'github-connection-bar-slot';
export const GITHUB_AUTH_VIEW_INDEX_ENTRY = 'diagnostics.github';

const FAILURE_REASON_KEYS: Record<GitHubLookupFailureKind, string> = {
	timeout: 'githubConnection.reason.timeout',
	network: 'githubConnection.reason.network',
	unauthorized: 'githubConnection.reason.unauthorized',
	forbidden: 'githubConnection.reason.forbidden',
};

/** The bar's inner message, or undefined when nothing should be shown. */
export function githubConnectionBarMessage(state: GitHubConnectionState | undefined): { title: string; detail: string } | undefined {
	if (!state || state.dismissed || state.status === 'ok') { return undefined; }
	if (state.status === 'signed-out') {
		return { title: localize('githubConnection.signedOut.title'), detail: localize('githubConnection.signedOut.detail') };
	}
	const reasonKey = state.failureKind ? FAILURE_REASON_KEYS[state.failureKind] : undefined;
	return {
		title: localize('githubConnection.failing.title'),
		detail: `${reasonKey ? `${localize(reasonKey)} ` : ''}${localize('githubConnection.failing.detail')}`,
	};
}

/** The bar itself, or an empty string when nothing should be shown. */
export function githubConnectionBarInnerHtml(state: GitHubConnectionState | undefined): string {
	const message = githubConnectionBarMessage(state);
	if (!message) { return ''; }
	return `<div class="${GITHUB_CONNECTION_BAR_CLASS}" role="alert" data-status="${escapeHtml(state!.status)}"
		style="display:flex; gap:10px; align-items:center; margin-bottom:12px; padding:10px 12px; background:rgba(217, 119, 6, 0.15); border:1px solid #d97706; border-radius:6px; font-size:12px;">
		<span aria-hidden="true" style="font-size:16px;">⚠️</span>
		<div style="flex:1; min-width:0;">
			<div style="font-weight:600; color:var(--text-primary);">${escapeHtml(message.title)}</div>
			<div style="color:var(--text-secondary);">${escapeHtml(message.detail)}</div>
		</div>
		<button type="button" data-github-bar-action="open-auth">${escapeHtml(localize('githubConnection.openAuth'))}</button>
		<button type="button" data-github-bar-action="dismiss" aria-label="${escapeHtml(localize('githubConnection.dismiss'))}" title="${escapeHtml(localize('githubConnection.dismiss'))}">✕</button>
	</div>`;
}

/** A mount point holding the bar; it stays in the page when hidden so later updates can fill it. */
export function githubConnectionBarHtml(state: GitHubConnectionState | undefined): string {
	return `<div class="${GITHUB_CONNECTION_BAR_SLOT_CLASS}">${githubConnectionBarInnerHtml(state)}</div>`;
}

/** Re-fills every bar slot on the page for `state`. */
export function updateGitHubConnectionBars(root: ParentNode, state: GitHubConnectionState | undefined, setInnerHtml: (el: Element, html: string) => void): void {
	const html = githubConnectionBarInnerHtml(state);
	root.querySelectorAll(`.${GITHUB_CONNECTION_BAR_SLOT_CLASS}`).forEach((el) => setInnerHtml(el, html));
}

/** Wires the bar's buttons once, by delegation, so re-rendered bars need no new listeners. */
export function installGitHubConnectionBarHandlers(root: Document, api: { postMessage(message: unknown): void }): void {
	root.addEventListener('click', (event) => {
		const target = (event.target as Element | null)?.closest?.('[data-github-bar-action]');
		if (!target || !target.closest(`.${GITHUB_CONNECTION_BAR_CLASS}`)) { return; }
		const action = target.getAttribute('data-github-bar-action');
		if (action === 'open-auth') {
			api.postMessage({ command: 'openViewIndexEntry', entryId: GITHUB_AUTH_VIEW_INDEX_ENTRY });
		} else if (action === 'dismiss') {
			// Every bar hides at once; the host's reply makes it stick until the state changes. The
			// bar's inline `display:flex` beats the `hidden` attribute's UA style, so set display too.
			root.querySelectorAll<HTMLElement>(`.${GITHUB_CONNECTION_BAR_CLASS}`).forEach((el) => {
				el.setAttribute('hidden', '');
				el.style.display = 'none';
			});
			api.postMessage({ command: 'dismissGitHubConnectionWarning' });
		}
	});
}
