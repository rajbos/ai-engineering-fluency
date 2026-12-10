/**
 * Client for a team server's Wrapped share endpoints (`/api/wrapped-shares`), shared by every
 * host. Authenticated with the same GitHub token as the usage upload; the anonymous page the
 * server then serves is at `<endpoint>/w/<id>`.
 *
 * Failures come back as a value with a message fit to show the user, never as a throw.
 */
import type { WrappedSharePayload } from '../wrappedShare';

export const WRAPPED_SHARE_TIMEOUT_MS = 30_000;
const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;

export type WrappedShareResult = { ok: true; id: string; url: string } | { ok: false; error: string };
export type WrappedUnshareResult = { ok: true } | { ok: false; error: string };

function baseUrl(endpointUrl: string): string {
	return endpointUrl.replace(/\/+$/, '');
}

/** The error text of a failed response: the server's `{ error }` when it sent one, else the status. */
async function errorOf(response: Response): Promise<string> {
	try {
		const body = await response.json() as { error?: unknown };
		if (typeof body?.error === 'string' && body.error.length > 0) { return body.error.slice(0, 300); }
	} catch { /* not JSON: fall through to the status */ }
	return `HTTP ${response.status}`;
}

function describeFailure(error: unknown): string {
	if (error instanceof Error && error.name === 'TimeoutError') { return 'the server did not answer in time'; }
	return error instanceof Error ? error.message : String(error);
}

/** Publishes (or replaces) the review for the payload's period. `image` is a PNG data URL. */
export async function publishWrappedShare(
	endpointUrl: string, githubToken: string, payload: WrappedSharePayload, image: string | undefined, timeoutMs: number = WRAPPED_SHARE_TIMEOUT_MS,
): Promise<WrappedShareResult> {
	const base = baseUrl(endpointUrl);
	try {
		const response = await fetch(`${base}/api/wrapped-shares`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${githubToken}` },
			body: JSON.stringify(image ? { payload, image } : { payload }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) { return { ok: false, error: await errorOf(response) }; }
		const body = await response.json().catch(() => undefined) as { ok?: unknown; id?: unknown } | undefined;
		// The id is checked rather than trusted: it becomes part of a URL the user will share.
		if (body?.ok !== true || typeof body.id !== 'string' || !SHARE_ID.test(body.id)) {
			return { ok: false, error: 'the server did not confirm the share' };
		}
		return { ok: true, id: body.id, url: `${base}/w/${body.id}` };
	} catch (error) {
		return { ok: false, error: describeFailure(error) };
	}
}

/** Removes a published review. A share that is already gone counts as removed. */
export async function removeWrappedShare(endpointUrl: string, githubToken: string, id: string, timeoutMs: number = WRAPPED_SHARE_TIMEOUT_MS): Promise<WrappedUnshareResult> {
	if (!SHARE_ID.test(id)) { return { ok: false, error: 'not a share id' }; }
	try {
		const response = await fetch(`${baseUrl(endpointUrl)}/api/wrapped-shares/${id}`, {
			method: 'DELETE',
			headers: { 'Authorization': `Bearer ${githubToken}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.ok || response.status === 404) { return { ok: true }; }
		return { ok: false, error: await errorOf(response) };
	} catch (error) {
		return { ok: false, error: describeFailure(error) };
	}
}
