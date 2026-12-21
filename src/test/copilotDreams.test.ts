import test from 'node:test';
import * as assert from 'node:assert/strict';

import { buildDreamSummariesUrl, formatDreamsProbeReport, probeCopilotDreams, probeRepositoryDreams } from '../copilotDreams';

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
