/**
 * The "still loading" banner shared by every view that can show numbers before the session
 * scan is done. See `src/statsLoadingState.ts` for the rule and the host side.
 *
 * The banner is always in the document, hidden unless loading, so the host can switch it
 * either way without a re-render. The payload's `statsLoading` decides the first paint; after
 * that the host's `statsLoading` message does, which a view asks for when its script starts
 * (a hidden panel misses messages and reloads its old HTML when shown again).
 */
import { localize } from './localization';
import { registerMessageHandler } from './messageHandler';

const BANNER_CLASS = 'stats-loading-banner';
let hostLoading: boolean | undefined;

function isLoading(payloadFlag: unknown): boolean {
	return hostLoading ?? payloadFlag === true;
}

export function buildStatsLoadingBanner(payloadFlag: unknown): HTMLElement {
	const banner = document.createElement('div');
	banner.className = BANNER_CLASS;
	banner.setAttribute('role', 'status');
	banner.hidden = !isLoading(payloadFlag);
	const spinner = document.createElement('span');
	spinner.className = 'stats-loading-spinner';
	spinner.setAttribute('aria-hidden', 'true');
	const text = document.createElement('span');
	text.textContent = localize('stats.stillLoading');
	banner.append(spinner, text);
	return banner;
}

/** For views that render from an HTML string. */
export function statsLoadingBannerHtml(payloadFlag: unknown): string {
	return buildStatsLoadingBanner(payloadFlag).outerHTML;
}

/**
 * Call once when the view's script starts. `askHost` posts `{ command: 'queryStatsLoading' }`;
 * the view posts it itself so the host contract checks see a literal command name.
 * Efficiency passes none: its figures come from a build of its own, not from the scan.
 */
export function watchStatsLoading(askHost?: () => void): void {
	registerMessageHandler<{ command?: string; loading?: unknown }>((message) => {
		if (message.command === 'statsLoading') {
			hostLoading = message.loading === true;
			for (const banner of Array.from(document.querySelectorAll<HTMLElement>(`.${BANNER_CLASS}`))) {
				banner.hidden = !hostLoading;
			}
		}
	});
	askHost?.();
}
