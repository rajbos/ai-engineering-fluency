import test, { afterEach } from 'node:test';
import * as assert from 'node:assert/strict';

import { buildWrappedData } from '../wrappedBuilder';
import { buildWrappedSharePayload, weeklyTokens, wrappedSharePeriodKey } from '../wrappedShare';
import { publishWrappedShare, removeWrappedShare } from '../teamServer/wrappedShareClient';
import type { WrappedPeriodData } from '../wrappedData';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const ID = 'AbCdEfGhIjKlMnOpQrStUv';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function period(overrides: Partial<WrappedPeriodData> = {}): WrappedPeriodData {
	const base = buildWrappedData([], { now: NOW, modelPricing: {}, toolNameMap: {} }).periods.year;
	return {
		...base,
		totals: { ...base.totals, tokens: 1234.6, sessions: 40, interactions: 300, activeDays: 20, costUsd: 99.5 },
		dailyTokens: [1, 2, 3, 4, 5, 6, 7, 10, 20],
		streak: { days: 6, start: '2026-03-01', end: '2026-03-06' },
		models: [{ name: 'Model A', value: 900, share: 0.7 }, { name: 'Model B', value: 300, share: 0.2 }, { name: 'Model C', value: 20, share: 0.05 }, { name: 'Model D', value: 10, share: 0.05 }],
		editors: [{ name: 'SECRET-EDITOR', value: 1, share: 1 }],
		repositories: [{ name: 'SECRET-REPO', value: 1, share: 1 }],
		languages: [{ name: '.secretlang', value: 1, share: 1 }],
		habits: {
			...base.habits, analyzedSessions: 30,
			tools: [{ name: 'Read File', value: 50, share: 0.5 }, { name: '<img src=x onerror=1>', value: 30, share: 0.3 }, { name: 'Run In Terminal', value: 20, share: 0.2 }],
			mcpServers: [{ name: 'SECRET-MCP', value: 1, share: 1 }],
		},
		archetype: { id: 'toolsmith', agenticShare: 0.8, autonomousShare: 0.4, toolCallsPerSession: 12 },
		rhythm: { ...base.rhythm, chronotype: 'evening', peakHour: 19 },
		fluency: { quarters: [{ quarter: 1, endDay: '2026-03-31', sessions: 9, overall: 2, stages: [2, 2, 1, 2, 1, 2] }, { quarter: 4, endDay: '2026-12-09', sessions: 12, overall: 3, stages: [3, 2, 3, 3, 1, 3] }], growth: { category: 'agentic', from: 1, to: 3 } },
		...overrides,
	};
}

test('weeklyTokens: sums seven-day blocks from the first day, keeping a short last week', () => {
	assert.deepEqual(weeklyTokens([1, 2, 3, 4, 5, 6, 7, 10, 20]), [28, 30]);
	assert.deepEqual(weeklyTokens([]), []);
	assert.deepEqual(weeklyTokens([0.4, 0.4]), [1]);
});

test('wrappedSharePeriodKey: the year is keyed by its year, rolling periods by their id', () => {
	assert.equal(wrappedSharePeriodKey({ id: 'year', year: 2026 }), 'year-2026');
	assert.equal(wrappedSharePeriodKey({ id: 'last90' }), 'last90');
	assert.equal(wrappedSharePeriodKey({ id: 'last30' }), 'last30');
});

test('buildWrappedSharePayload: carries exactly the public fields', () => {
	const payload = buildWrappedSharePayload(period());
	assert.deepEqual(payload, {
		version: 1,
		period: { id: 'year', year: 2026, startDay: '2026-01-01', endDay: '2026-12-09' },
		totals: { tokens: 1235, sessions: 40, interactions: 300, activeDays: 20, streakDays: 6 },
		weeklyTokens: [28, 30],
		models: [{ name: 'Model A', share: 0.7 }, { name: 'Model B', share: 0.2 }, { name: 'Model C', share: 0.05 }],
		tools: [{ name: 'Read File', share: 0.5 }, { name: 'Run In Terminal', share: 0.2 }],
		archetype: 'toolsmith',
		chronotype: 'evening',
		peakHour: 19,
		fluency: { quarters: [{ quarter: 1, overall: 2, stages: [2, 2, 1, 2, 1, 2] }, { quarter: 4, overall: 3, stages: [3, 2, 3, 3, 1, 3] }], growth: { category: 'agentic', from: 1, to: 3 } },
	});
});

test('buildWrappedSharePayload: repositories, MCP servers, editors, file types and cost never appear', () => {
	const json = JSON.stringify(buildWrappedSharePayload(period()));
	for (const secret of ['SECRET-REPO', 'SECRET-MCP', 'SECRET-EDITOR', '.secretlang', '99.5', 'costUsd', 'onerror']) {
		assert.ok(!json.includes(secret), `payload must not contain ${secret}`);
	}
});

test('buildWrappedSharePayload: a rolling period has no year; no analysis means no archetype; no fluency stays null', () => {
	const payload = buildWrappedSharePayload(period({ id: 'last30', year: undefined, startDay: '2026-11-10', habits: { ...period().habits, analyzedSessions: 0 }, fluency: undefined, streak: null }));
	assert.deepEqual(payload.period, { id: 'last30', startDay: '2026-11-10', endDay: '2026-12-09' });
	assert.equal(payload.archetype, null);
	assert.equal(payload.fluency, null);
	assert.equal(payload.totals.streakDays, 0);
});

test('publishWrappedShare: posts payload and image with the bearer token and builds the link from the endpoint', async () => {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return Response.json({ ok: true, id: ID, path: '/somewhere/else' }); }) as typeof fetch;
	const payload = buildWrappedSharePayload(period());
	const result = await publishWrappedShare('https://team.example.test/', 'gho_token', payload, 'data:image/png;base64,AAAA');
	assert.deepEqual(result, { ok: true, id: ID, url: `https://team.example.test/w/${ID}` });
	assert.equal(calls[0].url, 'https://team.example.test/api/wrapped-shares');
	assert.equal(calls[0].init.method, 'POST');
	assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer gho_token');
	assert.deepEqual(JSON.parse(calls[0].init.body as string), { payload, image: 'data:image/png;base64,AAAA' });
});

test('publishWrappedShare: leaves the image out when there is none', async () => {
	let body = '';
	globalThis.fetch = (async (_url: string, init: RequestInit) => { body = init.body as string; return Response.json({ ok: true, id: ID }); }) as typeof fetch;
	await publishWrappedShare('https://team.example.test', 't', buildWrappedSharePayload(period()), undefined);
	assert.deepEqual(Object.keys(JSON.parse(body)), ['payload']);
});

test('publishWrappedShare: reports the server error, a bare status, an unconfirmed answer and a network failure', async () => {
	const payload = buildWrappedSharePayload(period());
	globalThis.fetch = (async () => Response.json({ error: 'Wrapped sharing is not enabled on this server.' }, { status: 403 })) as typeof fetch;
	assert.deepEqual(await publishWrappedShare('https://t.test', 't', payload, undefined), { ok: false, error: 'Wrapped sharing is not enabled on this server.' });
	globalThis.fetch = (async () => new Response('<html>gateway</html>', { status: 502 })) as typeof fetch;
	assert.deepEqual(await publishWrappedShare('https://t.test', 't', payload, undefined), { ok: false, error: 'HTTP 502' });
	for (const answer of [{ ok: true }, { ok: true, id: '../../admin' }, { ok: false, id: ID }, 'ok']) {
		globalThis.fetch = (async () => Response.json(answer)) as typeof fetch;
		assert.deepEqual(await publishWrappedShare('https://t.test', 't', payload, undefined), { ok: false, error: 'the server did not confirm the share' }, JSON.stringify(answer));
	}
	globalThis.fetch = (async () => { throw new Error('getaddrinfo ENOTFOUND t.test'); }) as typeof fetch;
	assert.deepEqual(await publishWrappedShare('https://t.test', 't', payload, undefined), { ok: false, error: 'getaddrinfo ENOTFOUND t.test' });
});

test('removeWrappedShare: deletes by id; an already-missing share counts as removed', async () => {
	const calls: Array<{ url: string; method?: string }> = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => { calls.push({ url, method: init.method }); return Response.json({ ok: true }); }) as typeof fetch;
	assert.deepEqual(await removeWrappedShare('https://team.example.test/', 'gho_token', ID), { ok: true });
	assert.deepEqual(calls, [{ url: `https://team.example.test/api/wrapped-shares/${ID}`, method: 'DELETE' }]);
	globalThis.fetch = (async () => Response.json({ error: 'Not found' }, { status: 404 })) as typeof fetch;
	assert.deepEqual(await removeWrappedShare('https://t.test', 't', ID), { ok: true });
});

test('removeWrappedShare: refuses a malformed id without a request, and reports failures', async () => {
	globalThis.fetch = (() => { throw new Error('must not be called'); }) as typeof fetch;
	assert.deepEqual(await removeWrappedShare('https://t.test', 't', '../users'), { ok: false, error: 'not a share id' });
	globalThis.fetch = (async () => Response.json({ error: 'Unauthorized' }, { status: 401 })) as typeof fetch;
	assert.deepEqual(await removeWrappedShare('https://t.test', 't', ID), { ok: false, error: 'Unauthorized' });
});
