/**
 * The one rule for where a team server may live, shared by the VS Code extension, the CLI
 * and the desktop app. Requests to the team server carry the user's GitHub token, so it
 * must never travel in the clear to another host: https anywhere, http only for a server
 * on this machine.
 */

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validate a team server endpoint URL. Returns `undefined` when the URL is acceptable,
 * otherwise a message for the user.
 */
export function validateTeamServerEndpointUrl(raw: string): string | undefined {
	const value = raw.trim();
	if (!value) { return 'Enter the team server URL.'; }
	let url: URL;
	try { url = new URL(value); } catch { return 'That is not a valid URL.'; }
	if (url.protocol === 'https:') { return undefined; }
	if (url.protocol === 'http:' && LOCAL_HOSTNAMES.has(url.hostname)) { return undefined; }
	return 'Use an https:// URL (http:// is only allowed for localhost).';
}
