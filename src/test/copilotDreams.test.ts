import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	buildDreamSummariesUrl, fetchDreamRuns, fetchMemorySwitch, formatDreamsProbeReport, lookUpRepositories, parseDreamPullRequest,
	probeCopilotDreams, probeRepositoryDreams, summarizeDreaming, summarizeRuns, type DreamSummary,
} from '../copilotDreams';

const TOKEN = 'gho_testtoken_never_shown';

const USER_RUN = {
	run_id: '5098bfec-9ede-4ca3-ba3a-386be7de7de4',
	dream_type: 'user_memory_curation',
	scope: { type: 'user', user: { id: 1, login: 'octocat' } },
	created_at: '2026-12-17T03:13:26Z',
	execution_status: 'completed',
	result_status: 'no_change',
	summary: 'No user memories changed.',
	memory_counts: { added: 0, updated: 0, deleted: 0 },
	task_outcome: { status: 'succeeded', failure_reason: null },
};

function jsonResponse(status: number, body: unknown): Response {
	return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

/** A fetch stub that answers by URL prefix and records every request. */
function stubFetch(routes: Array<[RegExp, () => Response]>) {
	const calls: Array<{ url: string; headers: Record<string, string> }> = [];
	const fn = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, headers: init?.headers as Record<string, string> });
		const route = routes.find(([pattern]) => pattern.test(url));
		return route ? route[1]() : jsonResponse(404, { message: 'Not Found' });
	}) as typeof fetch;
	return { fn, calls };
}

test('buildDreamSummariesUrl: user, repositories and page token', () => {
	assert.equal(buildDreamSummariesUrl({ includeUser: true }), 'https://api.github.com/user/copilot/dreams/summaries?is_user_included=true');
	assert.equal(
		buildDreamSummariesUrl({ includeUser: false, repositoryIds: [1, 2], pageToken: 'abc' }),
		'https://api.github.com/user/copilot/dreams/summaries?repository_ids=1%2C2&page_token=abc',
	);
	assert.equal(buildDreamSummariesUrl({ includeUser: false }), 'https://api.github.com/user/copilot/dreams/summaries');
});

test('probeCopilotDreams: parses user runs, memory flags and repository runs', async () => {
	const { fn, calls } = stubFetch([
		[/memory\/v0\/enabled$/, () => jsonResponse(200, { enabled: true, user_enabled: false })],
		[/is_user_included=true/, () => jsonResponse(200, { summaries: [USER_RUN, { no_run_id: true }], next_page_token: null, unavailable_repository_ids: [], is_user_unavailable: false })],
		[/\/repos\/octo\/repo$/, () => jsonResponse(200, { id: 42, full_name: 'octo/repo', private: true })],
		[/repository_ids=42/, () => jsonResponse(422, { message: 'repository_ids includes repositories that do not exist or that you cannot access.' })],
	]);
	const result = await probeCopilotDreams({ token: TOKEN, repoSlug: 'octo/repo', fetchFn: fn });

	assert.deepEqual(result.memoryEnabled.data, { enabled: true, user_enabled: false });
	assert.equal(result.userDreams.status, 200);
	assert.equal(result.userDreams.data?.summaries.length, 1, 'records without a run_id are dropped');
	assert.deepEqual(result.repository?.lookup.data, { id: 42 }, 'only the numeric id is kept from the repository lookup');
	assert.equal(result.repositoryDreams?.status, 422);
	assert.match(result.repositoryDreams?.error ?? '', /cannot access/);

	// Every request is a GET with a bearer token; the memory route carries an integration id.
	for (const call of calls) { assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`); }
	assert.equal(calls.find(c => c.url.includes('memory/v0'))?.headers['Copilot-Integration-Id'], 'copilot-developer-cli');
});

test('probeCopilotDreams: a 404 route and a failed repository lookup skip the repository call', async () => {
	const { fn, calls } = stubFetch([[/\/repos\//, () => jsonResponse(404, { message: 'Not Found' })]]);
	const result = await probeCopilotDreams({ token: TOKEN, repoSlug: 'octo/repo', fetchFn: fn });
	assert.equal(result.userDreams.status, 404);
	assert.equal(result.userDreams.data, undefined);
	assert.equal(result.repositoryDreams, undefined);
	assert.ok(!calls.some(c => c.url.includes('repository_ids')));
});

test('probeCopilotDreams: an invalid slug is never requested', async () => {
	const { fn, calls } = stubFetch([]);
	const result = await probeCopilotDreams({ token: TOKEN, repoSlug: '../etc', fetchFn: fn });
	assert.equal(result.repository, undefined);
	assert.ok(!calls.some(c => c.url.includes('/repos/')));
});

test('probeCopilotDreams: network errors and echoed tokens are redacted, never thrown', async () => {
	const fn = (async (input: string | URL | Request) => {
		if (String(input).includes('memory')) { throw new Error(`socket hang up for ${TOKEN}`); }
		return jsonResponse(500, `upstream echoed Authorization: Bearer ${TOKEN}`);
	}) as typeof fetch;
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn });
	assert.equal(result.memoryEnabled.status, undefined);
	assert.match(result.memoryEnabled.error ?? '', /\[REDACTED\]/);
	assert.equal(result.userDreams.status, 500);
	const report = formatDreamsProbeReport(result, { tokenSource: 'test', generatedAt: new Date(0) });
	assert.ok(!report.includes(TOKEN), 'the report never contains the token');
});

test('probeCopilotDreams: a token hidden behind JSON escapes is redacted after parsing, in values and keys', async () => {
	const escaped = `\\u0067${TOKEN.slice(1)}`;
	const body = `{"summaries":[{"run_id":"r1","summary":"leak ${escaped}","${escaped}":"key"}],"next_page_token":null}`;
	const { fn } = stubFetch([[/is_user_included=true/, () => jsonResponse(200, body)]]);
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn });
	assert.equal(result.userDreams.status, 200);
	const run = result.userDreams.data?.summaries[0];
	assert.equal(run?.summary, 'leak [REDACTED]');
	assert.ok(!JSON.stringify(result).includes(TOKEN), 'no decoded token anywhere in the result');
	const report = formatDreamsProbeReport(result, { tokenSource: 'test', generatedAt: new Date(0) });
	assert.ok(!report.includes(TOKEN), 'the report never contains the decoded token');
});

test('probeCopilotDreams: an escaped token in a non-2xx JSON body is redacted in the error and report', async () => {
	const escaped = `\\u0067${TOKEN.slice(1)}`;
	const { fn } = stubFetch([[/is_user_included=true/, () => jsonResponse(500, `{"message":"bad token ${escaped}"}`)]]);
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn });
	assert.equal(result.userDreams.status, 500);
	assert.equal(result.userDreams.error, '{"message":"bad token [REDACTED]"}');
	const report = formatDreamsProbeReport(result, { tokenSource: 'test', generatedAt: new Date(0) });
	assert.ok(!report.includes(TOKEN.slice(1)), 'not even the escaped spelling of the token reaches the report');
});

test('probeCopilotDreams: a body that cannot be read keeps the status and reports the error', async () => {
	const failing = () => {
		const response = new Response('{}', { status: 200 });
		Object.defineProperty(response, 'text', { value: () => Promise.reject(new Error(`stream reset ${TOKEN}`)) });
		return response;
	};
	const { fn } = stubFetch([[/memory\/v0\/enabled$/, failing], [/is_user_included=true/, failing]]);
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn });
	for (const call of [result.memoryEnabled, result.userDreams]) {
		assert.equal(call.status, 200);
		assert.equal(call.data, undefined);
		assert.match(call.error ?? '', /^Response body could not be read: stream reset \[REDACTED\]$/);
	}
});

test('probeCopilotDreams: a fetch that ignores its abort signal still times out, and every request is logged', async () => {
	// VS Code's proxy-aware fetch can ignore the signal; the probe must not wait forever.
	const hangs = (() => new Promise<Response>(() => { /* never settles */ })) as typeof fetch;
	const lines: string[] = [];
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: hangs, timeoutMs: 20, log: line => lines.push(line) });
	for (const call of [result.memoryEnabled, result.userDreams]) {
		assert.equal(call.status, undefined);
		assert.match(call.error ?? '', /^No response within \d+ s\.$/);
	}
	assert.equal(lines.length, 4);
	assert.match(lines[1], /memory\/v0\/enabled → no response \(No response within \d+ s\.\) in \d+ ms$/);
	assert.ok(lines.every(line => !line.includes(TOKEN)));
});

test('probeCopilotDreams: a body that never arrives times out and keeps the status', async () => {
	const stalls = () => {
		const response = new Response('{}', { status: 200 });
		Object.defineProperty(response, 'text', { value: () => new Promise<string>(() => { /* never settles */ }) });
		return response;
	};
	const { fn } = stubFetch([[/memory\/v0\/enabled$/, stalls], [/is_user_included=true/, stalls]]);
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn, timeoutMs: 20 });
	assert.equal(result.userDreams.status, 200);
	assert.match(result.userDreams.error ?? '', /^Response body could not be read: No response within \d+ s\.$/);
});

test('probeCopilotDreams: once cancelled, no further request is sent', async () => {
	let cancelled = false;
	const urls: string[] = [];
	const fetchFn = (async (url: string) => {
		urls.push(url);
		cancelled = true; // e.g. the user disconnects GitHub during the first request
		return jsonResponse(200, { enabled: true, user_enabled: true });
	}) as typeof fetch;
	const result = await probeCopilotDreams({ token: TOKEN, repoSlug: 'octo/repo', fetchFn, isCancelled: () => cancelled });
	assert.equal(urls.length, 1, 'only the request already in flight was sent');
	assert.equal(result.memoryEnabled.status, 200);
	assert.equal(result.userDreams.status, undefined);
	assert.equal(result.userDreams.error, 'Not sent: the probe was cancelled.');
	assert.equal(result.repository?.lookup.error, 'Not sent: the probe was cancelled.');
	assert.equal(result.repositoryDreams, undefined);
});

test('probeCopilotDreams: a token inside the repository slug is redacted from logs and the result', async () => {
	const urls: string[] = [];
	const fetchFn = (async (url: string) => { urls.push(url); return jsonResponse(404, { message: 'Not Found' }); }) as typeof fetch;
	const lines: string[] = [];
	const result = await probeCopilotDreams({ token: TOKEN, repoSlug: `octo/${TOKEN}`, fetchFn, log: line => lines.push(line) });
	assert.ok(urls.some(url => url.endsWith(`/repos/octo/${TOKEN}`)), 'the request itself uses the real slug');
	assert.ok(lines.length > 0 && lines.every(line => !line.includes(TOKEN)));
	assert.ok(!JSON.stringify(result).includes(TOKEN));
	assert.equal(result.repository?.slug, 'octo/[REDACTED]');
	assert.ok(!formatDreamsProbeReport(result, { tokenSource: 'test', generatedAt: new Date(0) }).includes(TOKEN));
});

test('formatDreamsProbeReport: renders a run table and escapes table cells', async () => {
	const run = { ...USER_RUN, summary: 'line one\nwith | pipe and \\ slash', task_outcome: { status: 'failed', failure_reason: 'model unavailable' } };
	const { fn } = stubFetch([
		[/is_user_included=true/, () => jsonResponse(200, { summaries: [run], next_page_token: 'n1', unavailable_repository_ids: [7], is_user_unavailable: false })],
	]);
	const result = await probeCopilotDreams({ token: TOKEN, fetchFn: fn });
	const report = formatDreamsProbeReport(result, { tokenSource: 'VS Code', generatedAt: new Date(0) });
	assert.match(report, /\| 2026-12-17T03:13:26Z \| user_memory_curation \| octocat \| completed \| no_change \| line one with \\\| pipe and \\\\ slash \| 0\/0\/0 \| failed: model unavailable \|/);
	assert.match(report, /next_page_token: `n1`; unavailable_repository_ids: `\[7\]`/);
	assert.match(report, /No github\.com repository is open/);
});

test('probeRepositoryDreams: sends only the repository request, redacts the token, and honours cancellation', async () => {
	const { fn, calls } = stubFetch([[/repository_ids=42/, () => jsonResponse(200, { summaries: [{ ...USER_RUN, run_id: 'r', summary: `echo ${TOKEN}` }], next_page_token: null })]]);
	const call = await probeRepositoryDreams({ token: TOKEN, repositoryId: 42, fetchFn: fn });
	assert.deepEqual(calls.map(c => c.url), ['https://api.github.com/user/copilot/dreams/summaries?repository_ids=42']);
	assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
	assert.equal(call.lookup, undefined, 'with an id, no lookup is sent');
	assert.equal(call.call?.status, 200);
	assert.equal(call.call?.data?.summaries[0].summary, 'echo [REDACTED]');

	const cancelled = stubFetch([]);
	const skipped = await probeRepositoryDreams({ token: TOKEN, repositoryId: 42, fetchFn: cancelled.fn, isCancelled: () => true });
	assert.equal(cancelled.calls.length, 0);
	assert.equal(skipped.call?.error, 'Not sent: the probe was cancelled.');
});

test('probeRepositoryDreams: with a repository name, looks the id up first; a failed lookup sends no runs request', async () => {
	const found = stubFetch([
		[/\/repos\/octo\/private$/, () => jsonResponse(200, { id: 7 })],
		[/repository_ids=7/, () => jsonResponse(200, { summaries: [], next_page_token: null })],
	]);
	const retry = await probeRepositoryDreams({ token: TOKEN, repoSlug: 'octo/private', fetchFn: found.fn });
	assert.deepEqual(found.calls.map(c => c.url), ['https://api.github.com/repos/octo/private', 'https://api.github.com/user/copilot/dreams/summaries?repository_ids=7']);
	assert.deepEqual(retry.lookup?.data, { id: 7 });
	assert.equal(retry.call?.status, 200);

	const sso = stubFetch([[/\/repos\//, () => jsonResponse(403, { message: 'Resource protected by organization SAML enforcement.' })]]);
	const blocked = await probeRepositoryDreams({ token: TOKEN, repoSlug: 'org/private', fetchFn: sso.fn });
	assert.equal(sso.calls.length, 1);
	assert.equal(blocked.lookup?.status, 403);
	assert.match(blocked.lookup?.error ?? '', /SAML enforcement/);
	assert.equal(blocked.call, undefined);

	const invalid = stubFetch([]);
	assert.match((await probeRepositoryDreams({ token: TOKEN, repoSlug: '../x', fetchFn: invalid.fn })).note ?? '', /not valid/);
	assert.equal(invalid.calls.length, 0);
});

test('formatDreamsProbeReport: shows the repo-permission retry, or why it was not sent', () => {
	const base = {
		memoryEnabled: { url: 'm', status: 200 },
		userDreams: { url: 'u', status: 200, data: { summaries: [], nextPageToken: null, unavailableRepositoryIds: [], isUserUnavailable: false } },
		repository: { slug: 'octo/repo', lookup: { url: 'l', status: 200, data: { id: 42 } } },
		repositoryDreams: { url: 'r', status: 422, error: 'not accessible' },
	};
	const context = { tokenSource: 'test', generatedAt: new Date(0) };
	const retried = formatDreamsProbeReport({ ...base, repositoryDreamsRetry: { lookup: { url: 'l2', status: 200, data: { id: 42 } }, call: { url: 'r2', status: 200, data: { summaries: [{ run_id: 'x', summary: 'Repo run' }], nextPageToken: null, unavailableRepositoryIds: [], isUserUnavailable: false } } } }, context);
	assert.match(retried, /### Retried with the `repo` permission\n\nRepository id lookup: `GET l2` → \*\*HTTP 200\*\*\n\n`GET r2` → \*\*HTTP 200\*\*/);
	assert.match(retried, /Repo run/);
	const declined = formatDreamsProbeReport({ ...base, repositoryDreamsRetry: { note: 'Not retried: declined.' } }, context);
	assert.match(declined, /### Retried with the `repo` permission\n\nNot retried: declined\./);
	assert.doesNotMatch(formatDreamsProbeReport(base, context), /Retried with/);
});

// ---- Data layer for the Usage Analysis section -------------------------------------------------


const day = (n: number) => new Date(Date.UTC(2026, 10, 28 + n, 3)).toISOString();

function repoRun(id: number, fullName: string, n: number, overrides: Partial<DreamSummary> = {}): DreamSummary {
	return {
		run_id: `${fullName}-${n}`,
		dream_type: 'repository_customization',
		scope: { type: 'repository', repository: { id, full_name: fullName } },
		created_at: day(n),
		execution_status: 'completed',
		result_status: 'changes',
		summary: 'Updated guidance.',
		memory_counts: { added: 1, updated: 0, deleted: 0 },
		task_outcome: { status: 'succeeded', failure_reason: null },
		...overrides,
	};
}

const failed = (reason: string): Partial<DreamSummary> => ({ execution_status: 'failed', result_status: undefined, task_outcome: { status: 'failed', failure_reason: reason } });

test('lookUpRepositories: ids, renames, 404, SAML 403 and invalid slugs, in order', async () => {
	const { fn, calls } = stubFetch([
		[/\/repos\/octo\/one$/, () => jsonResponse(200, { id: 1, full_name: 'octo/one-renamed' })],
		[/\/repos\/octo\/private$/, () => jsonResponse(404, { message: 'Not Found' })],
		[/\/repos\/sso-org\/repo$/, () => jsonResponse(403, { message: 'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.' })],
	]);
	const result = await lookUpRepositories({ token: TOKEN, fetchFn: fn, slugs: ['octo/one', 'octo/private', 'sso-org/repo', '../etc', 'octo/one'] });
	assert.deepEqual(result.map(r => [r.slug, r.id, r.status]), [
		['octo/one', 1, 200], ['octo/private', undefined, 404], ['sso-org/repo', undefined, 403], ['../etc', undefined, undefined],
	]);
	assert.equal(result[0].fullName, 'octo/one-renamed');
	assert.equal(calls.length, 3, 'duplicates and invalid slugs are not requested');
});

test('lookUpRepositories: redacts the token and stops once cancelled', async () => {
	const { fn, calls } = stubFetch([[/\/repos\//, () => jsonResponse(500, { message: `bad ${TOKEN}` })]]);
	let cancelled = false;
	const result = await lookUpRepositories({ token: TOKEN, fetchFn: fn, concurrency: 1, slugs: ['a/one', 'a/two'], isCancelled: () => cancelled || (cancelled = true, false) });
	assert.equal(calls.length, 1);
	assert.ok(!JSON.stringify(result).includes(TOKEN));
	assert.match(result[1].error ?? '', /cancelled/);
});

test('fetchDreamRuns: batches repository ids and follows page tokens', async () => {
	const { fn, calls } = stubFetch([
		[/page_token=p2/, () => jsonResponse(200, { summaries: [repoRun(2, 'o/two', 1)], next_page_token: null, unavailable_repository_ids: [] })],
		[/repository_ids=1%2C2(&|$)/, () => jsonResponse(200, { summaries: [repoRun(1, 'o/one', 0)], next_page_token: 'p2', unavailable_repository_ids: [] })],
		[/repository_ids=3(&|$)/, () => jsonResponse(200, { summaries: [], next_page_token: null, unavailable_repository_ids: [3] })],
	]);
	const result = await fetchDreamRuns({ token: TOKEN, fetchFn: fn, includeUser: false, repositoryIds: [1, 2, 3, 2], batchSize: 2 });
	assert.deepEqual(calls.map(c => new URL(c.url).search), ['?repository_ids=1%2C2', '?repository_ids=1%2C2&page_token=p2', '?repository_ids=3']);
	assert.deepEqual(result.summaries.map(s => s.run_id), ['o/one-0', 'o/two-1']);
	assert.deepEqual(result.unavailableRepositoryIds, [3]);
	assert.deepEqual(result.failedRepositories, []);
	assert.equal(result.truncated, false);
});

test('fetchDreamRuns: a batch that fails with 422 is split until the inaccessible id stands alone', async () => {
	const { fn, calls } = stubFetch([[/summaries\?repository_ids=/, () => jsonResponse(500, {})]]);
	const answer = (ids: string) => (ids.split(',').includes('3')
		? jsonResponse(422, { message: 'repository_ids includes repositories you cannot access.' })
		: jsonResponse(200, { summaries: ids.split(',').map(id => repoRun(Number(id), `o/r${id}`, 0)), next_page_token: null }));
	const routed = (async (input: string | URL | Request, init?: RequestInit) => {
		const ids = new URL(String(input)).searchParams.get('repository_ids') ?? '';
		await fn(input, init);
		return answer(ids);
	}) as typeof fetch;
	const result = await fetchDreamRuns({ token: TOKEN, fetchFn: routed, includeUser: false, repositoryIds: [1, 2, 3, 4] });
	assert.deepEqual(result.summaries.map(s => s.run_id).sort(), ['o/r1-0', 'o/r2-0', 'o/r4-0']);
	assert.deepEqual(result.failedRepositories.map(f => [f.id, f.status]), [[3, 422]]);
	assert.ok(calls.length >= 4);
});

test('fetchDreamRuns: personal runs survive an inaccessible repository id (the live route fails the whole request)', async () => {
	// Live behaviour: any request whose repository_ids holds an inaccessible id is a 422,
	// is_user_included or not. Personal runs must therefore never share a request with repositories.
	const urls: URL[] = [];
	const userRun: DreamSummary = { ...repoRun(0, 'user', 0), run_id: 'user-0', dream_type: 'user_memory_curation', scope: { type: 'user' } as DreamSummary['scope'] };
	const live = (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		urls.push(url);
		const ids = (url.searchParams.get('repository_ids') ?? '').split(',').filter(Boolean);
		if (ids.includes('3')) { return jsonResponse(422, { message: 'repository_ids includes repositories that do not exist or that you cannot access.' }); }
		const summaries = [
			...(url.searchParams.get('is_user_included') === 'true' ? [userRun] : []),
			...ids.map(id => repoRun(Number(id), `o/r${id}`, 0)),
		];
		return jsonResponse(200, { summaries, next_page_token: null, unavailable_repository_ids: [], is_user_unavailable: false });
	}) as typeof fetch;
	const result = await fetchDreamRuns({ token: TOKEN, fetchFn: live, includeUser: true, repositoryIds: [1, 3] });
	assert.ok(urls.every(u => !(u.searchParams.has('is_user_included') && u.searchParams.has('repository_ids'))), 'personal runs get a request of their own');
	assert.deepEqual(result.summaries.map(s => s.run_id).sort(), ['o/r1-0', 'user-0']);
	assert.deepEqual(result.failedRepositories.map(f => [f.id, f.status]), [[3, 422]]);
});

test('fetchDreamRuns: personal runs, a 404 route, page limit and cancellation', async () => {
	const forever = stubFetch([[/is_user_included=true/, () => jsonResponse(200, { summaries: [USER_RUN], next_page_token: 'again' })]]);
	const capped = await fetchDreamRuns({ token: TOKEN, fetchFn: forever.fn, includeUser: true, maxPages: 3 });
	assert.equal(forever.calls.length, 3);
	assert.equal(capped.truncated, true);
	assert.equal(capped.user?.status, 200);

	const notEnabled = await fetchDreamRuns({ token: TOKEN, fetchFn: stubFetch([]).fn, includeUser: true });
	assert.equal(notEnabled.user?.status, 404);
	assert.match(notEnabled.user?.error ?? '', /Not Found/);

	const cancelledFetch = stubFetch([]);
	const cancelled = await fetchDreamRuns({ token: TOKEN, fetchFn: cancelledFetch.fn, includeUser: true, repositoryIds: [1, 2], isCancelled: () => true });
	assert.equal(cancelledFetch.calls.length, 0);
	assert.equal(cancelled.cancelled, true);
	assert.deepEqual(cancelled.failedRepositories.map(f => f.id), [1, 2], 'a cancelled batch is not split into more requests');
});

test('fetchDreamRuns and fetchMemorySwitch: the token never survives into the result', async () => {
	const { fn } = stubFetch([
		[/memory\/v0\/enabled$/, () => jsonResponse(500, { message: `echo ${TOKEN}` })],
		[/summaries/, () => jsonResponse(200, { summaries: [{ ...USER_RUN, summary: `x \\u0067ho_testtoken_never_shown ${TOKEN}` }], next_page_token: null })],
	]);
	const runs = await fetchDreamRuns({ token: TOKEN, fetchFn: fn, includeUser: true });
	const memory = await fetchMemorySwitch({ token: TOKEN, fetchFn: fn });
	assert.ok(!JSON.stringify(runs).includes(TOKEN));
	assert.ok(!JSON.stringify(memory).includes(TOKEN));
	assert.equal(memory.status, 500);
});

test('parseDreamPullRequest: only github.com pull request links', () => {
	assert.deepEqual(parseDreamPullRequest({ html_url: 'https://github.com/octo/repo/pull/7', title: '  Tidy   guidance ' }), { url: 'https://github.com/octo/repo/pull/7', number: 7, title: 'Tidy guidance' });
	assert.deepEqual(parseDreamPullRequest({ url: 'https://api.github.com/repos/octo/repo/pulls/8' }), { url: 'https://github.com/octo/repo/pull/8', number: 8 });
	assert.deepEqual(parseDreamPullRequest('https://github.com/octo/repo/pull/9'), { url: 'https://github.com/octo/repo/pull/9', number: 9 });
	assert.equal(parseDreamPullRequest({ html_url: 'https://evil.example/octo/repo/pull/1' }), undefined);
	assert.equal(parseDreamPullRequest({ html_url: 'javascript:alert(1)' }), undefined);
	assert.equal(parseDreamPullRequest(null), undefined);
});

test('summarizeRuns: all failed, weekly, with the latest failure reason', () => {
	const runs = Array.from({ length: 8 }, (_, i) => repoRun(1, 'o/r', i * 7, failed(i === 7 ? 'Model X is not available to this account.' : 'Older reason.')));
	const insight = summarizeRuns(runs);
	assert.equal(insight.status, 'all-failed');
	assert.equal(insight.runCount, 8);
	assert.equal(insight.failedStreak, 8);
	assert.equal(insight.firstRunAt, day(0));
	assert.equal(insight.failureReason, 'Model X is not available to this account.');
	assert.equal(insight.cadenceDays, 7);
	assert.equal(insight.lastRun?.executionStatus, 'failed');
});

test('summarizeRuns: latest failed, some failed, healthy and no runs', () => {
	const latest = summarizeRuns([repoRun(1, 'o/r', 0), repoRun(1, 'o/r', 7, failed('boom')), repoRun(1, 'o/r', 14, failed('boom'))]);
	assert.equal(latest.status, 'latest-failed');
	assert.equal(latest.failedStreak, 2);
	assert.equal(latest.failingSince, day(7));

	const some = summarizeRuns([repoRun(1, 'o/r', 0, failed('boom')), repoRun(1, 'o/r', 1, { dream_type: 'code_review', pull_request: { html_url: 'https://github.com/o/r/pull/3' }, memory_counts: { added: 2, updated: 3, deleted: 1 } })]);
	assert.equal(some.status, 'some-failed');
	assert.deepEqual(some.memoryCounts, { added: 3, updated: 3, deleted: 1 });
	assert.deepEqual(some.types, ['code_review', 'repository_customization']);
	assert.deepEqual(some.pullRequests.map(p => p.number), [3]);
	assert.equal(some.cadenceDays, 1);

	assert.equal(summarizeRuns([repoRun(1, 'o/r', 0)]).status, 'healthy');
	const none = summarizeRuns([]);
	assert.equal(none.status, 'no-runs');
	assert.equal(none.lastRun, undefined);
	assert.equal(none.cadenceDays, undefined);
});

test('summarizeDreaming: worst first, access problems as actions, failure reasons grouped once', () => {
	const reason = 'Model X is not available to this account.';
	const insights = summarizeDreaming({
		checkedAt: new Date('2026-12-21T10:00:00Z'),
		account: 'octocat',
		scope: 'all',
		memory: { url: 'm', status: 200, data: { enabled: true, user_enabled: false } },
		personal: { summaries: [USER_RUN], unavailableRepositoryIds: [], failedRepositories: [], isUserUnavailable: false, user: { status: 200 }, truncated: false, cancelled: false },
		repoPermission: 'granted',
		lookups: [
			{ slug: 'octo/healthy', owner: 'octo', id: 1, status: 200 },
			{ slug: 'octo/failing', owner: 'octo', id: 2, status: 200 },
			{ slug: 'beta/failing', owner: 'beta', id: 3, status: 200 },
			{ slug: 'sso-org/repo', owner: 'sso-org', status: 403, error: '{"message":"Resource protected by organization SAML enforcement. https://github.com/orgs/sso-org/sso?authorization_request=SECRET"}' },
			{ slug: 'octo/hidden', owner: 'octo', status: 404, error: '{"message":"Not Found"}' },
			{ slug: 'octo/idle', owner: 'octo', id: 4, status: 200 },
			{ slug: 'octo/refused', owner: 'octo', id: 5, status: 200 },
			{ slug: 'octo/off', owner: 'octo', id: 6, status: 200 },
			{ slug: 'octo/broken', owner: 'octo', status: 500, error: '{"message":"Server error, see https://github.com/x?authorization_request=SECRET"}' },
		],
		repoRuns: {
			summaries: [
				repoRun(1, 'octo/healthy', 0),
				...[0, 7, 14].map(n => repoRun(2, 'octo/failing', n, failed(reason))),
				...[0, 7].map(n => repoRun(3, 'beta/failing', n, failed(`  ${reason.toUpperCase()} `))),
			],
			unavailableRepositoryIds: [6],
			failedRepositories: [{ id: 5, status: 422, error: 'nope' }],
			isUserUnavailable: false,
			truncated: false,
			cancelled: false,
		},
	});
	assert.deepEqual(insights.repositories.map(r => [r.slug, r.status]), [
		['octo/failing', 'all-failed'], ['beta/failing', 'all-failed'], ['sso-org/repo', 'sso'], ['octo/refused', 'no-access'],
		['octo/hidden', 'not-found'], ['octo/off', 'unavailable'], ['octo/broken', 'error'], ['octo/idle', 'no-runs'], ['octo/healthy', 'healthy'],
	]);
	const sso = insights.repositories.find(r => r.status === 'sso');
	assert.equal(sso?.ssoOrg, 'sso-org');
	assert.ok(!JSON.stringify(insights).includes('authorization_request'), 'no SSO request URL reaches the stored insights');
	assert.equal(insights.repositories.find(r => r.status === 'error')?.message, 'Server error, see');
	assert.equal(insights.failureGroups.length, 1, 'one reason, however it is cased or spaced');
	assert.deepEqual(insights.failureGroups[0].scopes, ['octo/failing', 'beta/failing']);
	assert.equal(insights.failureGroups[0].runCount, 5);
	assert.deepEqual(insights.organizations, ['beta', 'octo', 'sso-org']);
	assert.deepEqual(insights.memory, { enabled: true, userEnabled: false, httpStatus: 200 });
	assert.equal(insights.personal.status, 'healthy');
	assert.equal(insights.checkedAt, '2026-12-21T10:00:00.000Z');
});

test('summarizeDreaming: personal 404, declined permission and an empty workspace', () => {
	const notEnabled = summarizeDreaming({
		checkedAt: new Date(0), account: 'octocat', scope: 'workspace', repoPermission: 'declined',
		personal: { summaries: [], unavailableRepositoryIds: [], failedRepositories: [], isUserUnavailable: false, user: { status: 404, error: 'Not Found' }, truncated: false, cancelled: false },
	});
	assert.equal(notEnabled.personal.status, 'not-found');
	assert.equal(notEnabled.repoPermission, 'declined');
	assert.deepEqual(notEnabled.repositories, []);
	assert.equal(notEnabled.noRepositories, undefined);

	const empty = summarizeDreaming({ checkedAt: new Date(0), account: 'octocat', scope: 'workspace', repoPermission: 'granted', lookups: [] });
	assert.equal(empty.noRepositories, true);
	assert.equal(empty.personal.status, 'error');
});
