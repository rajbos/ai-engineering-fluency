/**
 * Link-scheme allowlist for URLs that a webview asks a host to open, or that a webview
 * renders as a clickable anchor (security check WV-04 in docs/SECURITY-TESTING.md).
 *
 * Only `http:` and `https:` are allowed. Everything else — `file:`, `command:`,
 * `vscode:`, `javascript:`, `data:`, OS protocol handlers such as `ms-msdt:` — is
 * refused, because a webview's content can carry attacker-influenced text (session
 * logs, repository names, team-server responses) and the host would otherwise hand
 * that URL to the OS shell or the editor's command system.
 *
 * Editor-neutral: used by the VS Code extension host and its webview bundles. The
 * Visual Studio host mirrors this list in `ExternalLinkPolicy.cs`.
 */

/** URL schemes (with trailing colon, as `URL.protocol` reports them) a host may open. */
export const ALLOWED_EXTERNAL_LINK_SCHEMES: readonly string[] = Object.freeze(['http:', 'https:']);

/**
 * Returns true when `value` is an absolute URL whose scheme is on the allowlist.
 * Non-strings, relative URLs and unparsable input return false.
 */
export function isAllowedExternalUrl(value: unknown): value is string {
	if (typeof value !== 'string') { return false; }
	const trimmed = value.trim();
	if (!trimmed) { return false; }
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	return ALLOWED_EXTERNAL_LINK_SCHEMES.includes(parsed.protocol.toLowerCase());
}
