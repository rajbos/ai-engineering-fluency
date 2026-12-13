/**
 * Link and navigation policy for the desktop app's windows (security check DK-03 in
 * docs/SECURITY-TESTING.md).
 *
 * A panel shows attacker-influenced text (session logs, repository names, team-server
 * responses), so a link it renders, a `window.open` it calls or a navigation it starts
 * must never reach the OS shell with a scheme other than http/https: `file:`,
 * `javascript:`, `data:`, `smb:` or an OS protocol handler such as `ms-msdt:` would
 * otherwise run through `shell.openExternal`. The scheme allowlist is the shared,
 * editor-neutral `isAllowedExternalUrl` (WV-04), so every host enforces the same list.
 *
 * Electron-free: `main.ts` passes `shell.openExternal` in, so this is unit-tested
 * under plain Node.
 */
import { isAllowedExternalUrl } from '../../src/externalLinks';

/** Opens a URL with the OS (in `main.ts`, `shell.openExternal`). */
export type OpenExternal = (url: string) => unknown;

/**
 * Hands `url` to `open` only when its scheme is http/https. Returns whether it was
 * opened; a refused URL is dropped silently (it is never logged, as it may carry data).
 */
export function openExternalIfAllowed(url: unknown, open: OpenExternal): boolean {
    if (!isAllowedExternalUrl(url)) { return false; }
    void Promise.resolve()
        .then(() => open(url.trim()))
        .catch(() => { /* the OS had no handler; nothing to recover */ });
    return true;
}

/**
 * True when `url` is one of the app's own panel pages (`app://panel/...`), the only
 * place a panel window may navigate to inside itself. Other `app://` hosts (such as
 * `app://static`, the script and asset origin) are not pages and are refused.
 */
export function isInAppPanelUrl(url: unknown): boolean {
    if (typeof url !== 'string') { return false; }
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'app:' && parsed.host === 'panel';
    } catch {
        return false;
    }
}

/**
 * `setWindowOpenHandler` for a panel window: never opens an Electron window, and passes
 * an http/https URL to the OS browser.
 */
export function handlePanelWindowOpen(url: string, open: OpenExternal): { action: 'deny' } {
    openExternalIfAllowed(url, open);
    return { action: 'deny' };
}

/**
 * `will-navigate` decision for a panel window. Returns true when the navigation must be
 * cancelled (`event.preventDefault()`): anything that is not an in-app panel page. An
 * http/https target is opened in the OS browser instead; every other scheme is dropped.
 */
export function shouldBlockPanelNavigation(url: string, open: OpenExternal): boolean {
    if (isInAppPanelUrl(url)) { return false; }
    openExternalIfAllowed(url, open);
    return true;
}
