/**
 * CL-02 (docs/SECURITY-TESTING.md): the GitHub token the extension sends to the Team Server
 * never reaches the output channel or an error message.
 *
 * Drives the real SyncService with the real SharingServerUploadService, a logger that records
 * what the output channel would show, and a stubbed fetch whose responses reflect the
 * request's Authorization header (the worst case for messages that quote a response body).
 * The token is a synthetic sentinel built here; no network, no real credential.
 */
import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';
import type * as vscode from 'vscode';

import { SyncService } from '../../src/backend/services/syncService';
import { SharingServerUploadService } from '../../src/backend/services/sharingServerUploadService';
import { BackendUtility } from '../../src/backend/services/utilityService';

// Built at runtime so no token-shaped literal sits in the source.
const SENTINEL = ['gho', 'SENTINEL', 'cl02', 'ext'.repeat(8)].join('_');
const ENDPOINT = 'https://team.example.test';

type Responder = (auth: string, url: string) => Response | Promise<Response>;

function authOf(init: RequestInit | undefined): string {
	return ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
}

/** Replace global fetch for one test; records the Authorization headers it saw. */
function stubFetch(t: { after: (fn: () => void) => void }, respond: Responder): string[] {
	const seen: string[] = [];
	const realFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = realFetch; });
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		const auth = authOf(init);
		seen.push(auth);
		return respond(auth, String(url));
	}) as typeof fetch;
	return seen;
}

function assertNoToken(texts: string[], label: string): void {
	const all = texts.join('\n');
	assert.ok(!all.includes(SENTINEL), `${label}: the token reached the output:\n${all}`);
	const secretPart = SENTINEL.slice('gho_'.length);
	for (let i = 0; i + 8 <= secretPart.length; i++) {
		assert.ok(!all.includes(secretPart.slice(i, i + 8)), `${label}: a token fragment reached the output:\n${all}`);
	}
}

/** A SyncService with one day of session data, the real uploader, and a recording logger. */
function makeSync(lines: string[]): SyncService {
	const dayKey = new Date().toISOString().slice(0, 10);
	const state = new Map<string, unknown>();
	const context = {
		globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => { state.set(k, v); } },
	} as unknown as vscode.ExtensionContext;
	return new SyncService(
		{
			context,
			logger: { log: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) },
			sessionHandlers: {
				getCopilotSessionFiles: async () => ['/home/user/.copilot/session-state/s1/events.jsonl'],
				estimateTokensFromText: () => 0,
				getModelFromRequest: () => 'gpt-4o',
				statSessionFile: async () => ({ mtimeMs: Date.now(), size: 100 } as any),
				getSessionFileDataCached: async () => ({
					tokens: 300, mtime: Date.now(), interactions: 1,
					modelUsage: { 'gpt-4o': { inputTokens: 100, outputTokens: 200 } },
					dailyRollups: { [dayKey]: { tokens: 300, actualTokens: 300, thinkingTokens: 0, interactions: 1, modelUsage: { 'gpt-4o': { inputTokens: 100, outputTokens: 200 } } } },
				}),
			},
			editorHandlers: {},
			getGithubToken: () => SENTINEL,
		} as any,
		{} as any,
		{} as any,
		undefined,
		BackendUtility,
		new SharingServerUploadService(),
	);
}

async function syncRollups(sync: SyncService): Promise<string | undefined> {
	try {
		await (sync as any).syncToSharingServer(
			{ lookbackDays: 7, datasetId: 'default', sharingServerEndpointUrl: ENDPOINT },
			{ allowCloudSync: true, includeUserDimension: false, includeNames: false },
		);
		return undefined;
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
}

const rollupFailures: Array<[string, Responder]> = [
	['an HTTP error body that reflects the header', auth => new Response(`rejected ${auth}`, { status: 403 })],
	['a 200 that rejects entries and quotes the header in its errors', auth => Response.json({ uploaded: 0, errors: [`bad auth ${auth}`, auth] })],
	['a 200 body that is not JSON and starts with the token', auth => new Response(auth.replace('Bearer ', ''), { status: 200 })],
	['a network error whose message carries the header', auth => { throw new TypeError(`fetch failed: ${auth}`); }],
];

for (const [name, respond] of rollupFailures) {
	test(`rollup upload keeps the token out of the output channel and the error on ${name}`, async (t) => {
		const seen = stubFetch(t, respond);
		const lines: string[] = [];
		const error = await syncRollups(makeSync(lines));
		assert.ok(seen.includes(`Bearer ${SENTINEL}`), 'the stub received the token');
		assert.ok(error, 'the failed upload is reported as an error');
		assertNoToken([...lines, error], name);
	});
}

test('a reflected header is redacted, not dropped, so the failure stays diagnosable', async (t) => {
	stubFetch(t, auth => new Response(`rejected ${auth}`, { status: 403 }));
	const lines: string[] = [];
	const error = await syncRollups(makeSync(lines));
	assert.equal(error, 'HTTP 403: rejected Bearer [REDACTED]');
	assert.ok(lines.some(l => l.includes('Bearer [REDACTED]')));
});

for (const [name, respond] of [
	['an HTTP error body that reflects the header', (auth: string) => new Response(`rejected ${auth}`, { status: 500 })],
	['a 200 body that is not JSON and reflects the header', (auth: string) => new Response(auth, { status: 200 })],
] as Array<[string, Responder]>) {
	test(`fluency-score upload keeps the token out of the output channel on ${name}`, async (t) => {
		const seen = stubFetch(t, respond);
		const lines: string[] = [];
		await makeSync(lines).uploadFluencyScoreToSharingServer(
			{ sharingServerEnabled: true, sharingServerEndpointUrl: ENDPOINT } as any,
			{ overallStage: 'exploring' },
		);
		assert.ok(seen.includes(`Bearer ${SENTINEL}`), 'the stub received the token');
		assert.ok(lines.length > 0, 'the failure is logged');
		assertNoToken(lines, name);
	});
}

for (const [name, respond] of [
	['a 200 body that is not JSON and starts with the token', (auth: string) => new Response(auth.replace('Bearer ', ''), { status: 200 })],
	['a network error whose message carries the header', (auth: string) => { throw new TypeError(`fetch failed: ${auth}`); }],
] as Array<[string, Responder]>) {
	test(`team skill candidates keep the token out of the log on ${name}`, async (t) => {
		const seen = stubFetch(t, respond);
		const lines: string[] = [];
		const candidates = await new SharingServerUploadService().fetchTeamSkillCandidates(ENDPOINT, SENTINEL, 30, m => lines.push(m));
		assert.deepEqual(candidates, []);
		assert.ok(seen.includes(`Bearer ${SENTINEL}`), 'the stub received the token');
		assert.ok(lines.length > 0, 'the failure is logged');
		assertNoToken(lines, name);
	});
}
