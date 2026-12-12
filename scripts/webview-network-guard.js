'use strict';

/**
 * WV-05 (docs/SECURITY-TESTING.md): a webview panel must not reach off the
 * machine while it renders or while a user clicks through it. The extension's
 * CSP still allows `img-src https:` and `font-src https:`, so a remote avatar,
 * logo or web font would load in the real editor and tell a third party that
 * this user just opened the panel.
 *
 * The headless harness already refuses every http(s) request and WebSocket
 * (`blockNetwork` in .github/skills/visual-view-diff/lib/browser.js), so nothing
 * leaves the runner. But a refused request only surfaces as a console error,
 * which the render reports as a warning and the smoke test ignores. This module
 * records every request a page *attempts* so the caller can fail on it.
 *
 * Expected traffic is exactly what the harness page is made of: the page file
 * and the webview bundle directory (bundle + codicons) on `file:`, plus inline
 * `data:` / `blob:` / `about:` URLs. Anything else is reported: any scheme that
 * goes over the network, and `file:` URLs outside those roots (a panel has no
 * business reading arbitrary local files either).
 */

const path = require('path');
const { fileURLToPath } = require('url');

/** Schemes that never leave the page. */
const INLINE_SCHEMES = new Set(['data:', 'blob:', 'about:']);

function normalizeDir(dir, platform) {
	const resolved = path.resolve(dir);
	const withSep = resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
	return platform === 'win32' ? withSep.toLowerCase() : withSep;
}

/**
 * True when `url` is traffic a harness page is expected to make. `allowedRoots`
 * are directories whose `file:` contents the page may load.
 */
function isExpectedRequest(url, allowedRoots, platform = process.platform) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (INLINE_SCHEMES.has(parsed.protocol)) {
		return true;
	}
	if (parsed.protocol !== 'file:' || (parsed.host && parsed.host !== 'localhost')) {
		return false;
	}
	let filePath;
	try {
		filePath = path.resolve(fileURLToPath(parsed));
	} catch {
		return false;
	}
	const candidate = platform === 'win32' ? filePath.toLowerCase() : filePath;
	return allowedRoots.some((root) => candidate.startsWith(normalizeDir(root, platform)));
}

/**
 * Starts recording every request, WebSocket and popup a page makes. Listeners
 * go on the page's browser context, so a popup the page opens is covered too.
 * Resolves to the live list of unexpected `{ kind, url }` entries.
 *
 * Call it after `blockNetwork(page)` and before `page.goto`. Playwright fires
 * no `websocket` event for a socket a `routeWebSocket` handler intercepts, so
 * sockets are recorded by a route of our own; routes registered later take
 * precedence, and this one closes the socket too, so it stays fail-closed.
 */
async function watchNetwork(page, allowedRoots) {
	const unexpected = [];
	const seen = new Set();
	const record = (kind, url) => {
		if (isExpectedRequest(url, allowedRoots)) {
			return;
		}
		const key = `${kind} ${url}`;
		if (!seen.has(key)) {
			seen.add(key);
			unexpected.push({ kind, url });
		}
	};
	const context = page.context();
	context.on('request', (request) => record(`request (${request.resourceType()})`, request.url()));
	context.on('page', (popup) => record('popup', popup.url()));
	await context.routeWebSocket(/.*/, (ws) => {
		record('websocket', ws.url());
		ws.close();
	});
	return unexpected;
}

module.exports = { isExpectedRequest, watchNetwork };
