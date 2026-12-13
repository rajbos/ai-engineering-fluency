/**
 * CL-02 (docs/SECURITY-TESTING.md): the GitHub token used for server-side Copilot memories
 * must never come back in the `error` that the CLI prints and the extension shows.
 *
 * A synthetic sentinel token is built here and every failure path is stubbed, including a
 * server that reflects the request's Authorization header into its response. No network.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { fetchRepoMemories } from '../copilotServerMemories';

// Built at runtime so no token-shaped literal sits in the source.
const SENTINEL = ['ghp', 'SENTINEL', 'cl02', 'x'.repeat(24)].join('_');

function authHeader(init: RequestInit | undefined): string {
	const headers = (init?.headers ?? {}) as Record<string, string>;
	return headers.Authorization ?? '';
}

/** A fetch stub for the `recent` route; the `enabled` route answers 404 so the read goes ahead. */
function stubFetch(recent: (auth: string) => Response | Promise<Response>): typeof fetch {
	return (async (url: string | URL, init?: RequestInit) => {
		if (String(url).includes('/enabled')) { return new Response('', { status: 404 }); }
		return recent(authHeader(init));
	}) as typeof fetch;
}

const failurePaths: Array<[string, typeof fetch]> = [
	['an error body that reflects the Authorization header', stubFetch(auth => new Response(`denied for ${auth}`, { status: 401 }))],
	['a long error body with the token straddling the 500-character cut', stubFetch(auth => new Response(`${'.'.repeat(490)}${auth}`, { status: 500 }))],
	['a 200 body that is not JSON and starts with the token', stubFetch(auth => new Response(auth.replace('Bearer ', ''), { status: 200 }))],
	['a 200 body that is not JSON and reflects the header', stubFetch(auth => new Response(auth, { status: 200 }))],
	['a network error whose message carries the header', stubFetch(auth => { throw new TypeError(`fetch failed: ${auth}`); })],
];

for (const [name, fetchFn] of failurePaths) {
	test(`fetchRepoMemories keeps the token out of the error on ${name}`, async () => {
		let sent = '';
		const spy: typeof fetch = (async (url: string | URL, init?: RequestInit) => {
			sent = authHeader(init);
			return fetchFn(url, init);
		}) as typeof fetch;
		const result = await fetchRepoMemories('acme/widget', { getToken: async () => SENTINEL, fetchFn: spy });
		assert.equal(sent, `Bearer ${SENTINEL}`, 'the stub must have been called with the sentinel');
		assert.ok(result.error, 'the failure is reported');
		const serialized = JSON.stringify(result);
		assert.ok(!serialized.includes(SENTINEL), `token leaked: ${result.error}`);
		// No 8+ character fragment of the token's secret part either (a cut-off quote).
		const secretPart = SENTINEL.slice('ghp_'.length);
		for (let i = 0; i + 8 <= secretPart.length; i++) {
			assert.ok(!serialized.includes(secretPart.slice(i, i + 8)), `token fragment leaked: ${result.error}`);
		}
	});
}

test('fetchRepoMemories still reports useful detail once the token is redacted', async () => {
	const result = await fetchRepoMemories('acme/widget', {
		getToken: async () => SENTINEL,
		fetchFn: stubFetch(auth => new Response(`denied for ${auth}`, { status: 403 })),
	});
	assert.equal(result.error, 'HTTP 403: denied for Bearer [REDACTED]');
});
