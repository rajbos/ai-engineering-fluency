/** Read-only GitHub HTTP client with rate-limit retries and pagination. No dependencies. */

export const REST = 'https://api.github.com';
/** Serves agent sessions by pull request. Accepts OAuth user tokens only, no PATs or App installation tokens. */
export const COPILOT = 'https://api.githubcopilot.com';

const MAX_RETRIES = 4;
const MAX_WAIT_MS = 120_000;
/** The Copilot API answers bursts with 429 and `Retry-After: 1`, so its calls start this far apart. */
const COPILOT_SPACING_MS = 150;
const MAX_THROTTLES = 60;

export class HttpError extends Error {
	constructor(message, status) {
		super(message);
		this.name = 'HttpError';
		this.status = status;
	}
}

function retryable(res) {
	if (res.status === 403) {
		return res.headers.get('retry-after') !== null || res.headers.get('x-ratelimit-remaining') === '0';
	}
	return [429, 500, 502, 503, 504].includes(res.status);
}

function waitMs(res, attempt) {
	const after = Number(res.headers.get('retry-after'));
	if (after > 0) return Math.min(after * 1000, MAX_WAIT_MS);
	if (res.headers.get('x-ratelimit-remaining') === '0') {
		const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
		if (reset > 0) return Math.min(reset + 1000, 3_600_000);
	}
	return 2000 * 2 ** attempt;
}

/**
 * @param {() => Promise<string>} getToken resolves the token per request, so App tokens can refresh.
 * @param only the origin this client's token is for; calls to any other origin are refused before anything is sent.
 *   Downloads redirect to other hosts: `fetch` follows, and drops the Authorization header there.
 */
export function createClient(getToken, { only = REST, fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
	let nextStart = 0;
	/** Waits for this call's turn; a throttled call pushes everyone's turn back. */
	async function turn() {
		const start = Math.max(Date.now(), nextStart);
		nextStart = start + COPILOT_SPACING_MS;
		if (start > Date.now()) await sleep(start - Date.now());
	}

	async function request(url, headers = {}) {
		const target = new URL(url, REST);
		if (target.origin !== only) throw new Error(`This token is only for ${only}, not for ${url}`);
		const isRest = only === REST;
		const paced = only === COPILOT;
		let throttles = 0;
		for (let attempt = 0; ; attempt++) {
			if (paced) await turn();
			const token = await getToken();
			let res;
			try {
				res = await fetchFn(target.href, {
					headers: {
						Authorization: `Bearer ${token}`,
						'User-Agent': 'copilot-hidden-costs',
						Accept: isRest ? 'application/vnd.github+json' : 'application/json',
						...(isRest ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}),
						...headers,
					},
					signal: AbortSignal.timeout(60_000),
				});
			} catch (error) {
				if (attempt < MAX_RETRIES) { await sleep(2000 * 2 ** attempt); continue; }
				throw new HttpError(`GET ${url} failed: ${error.name}`);
			}
			if (res.ok) return res;
			if (paced && res.status === 429 && throttles++ < MAX_THROTTLES) {
				nextStart = Math.max(nextStart, Date.now() + waitMs(res, 0));
				attempt--;
				continue;
			}
			if (!retryable(res) || attempt >= MAX_RETRIES) {
				const detail = paced ? (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
				throw new HttpError(`GET ${url}: HTTP ${res.status}${detail && ` (${detail})`}`, res.status);
			}
			await sleep(waitMs(res, attempt));
		}
	}

	const json = async (url, headers) => (await request(url, headers)).json();
	const text = async (url, headers) => (await request(url, headers)).text();
	const buffer = async url => Buffer.from(await (await request(url)).arrayBuffer());

	/** Yields pages of a REST listing; `key` names the array inside the body, if any. */
	async function* pages(path, key, maxPages = 30) {
		const sep = path.includes('?') ? '&' : '?';
		for (let page = 1; page <= maxPages; page++) {
			const body = await json(`${path}${sep}per_page=100&page=${page}`);
			const items = key ? body[key] ?? [] : body;
			yield items;
			if (items.length < 100) return;
		}
	}

	async function all(path, key, maxPages) {
		const out = [];
		for await (const items of pages(path, key, maxPages)) out.push(...items);
		return out;
	}

	return { request, json, text, buffer, pages, all };
}

/** Runs `fn` over `items`, `limit` at a time. */
export async function mapLimited(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i], i);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}
