import './vscode-shim-register';
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import {
	DREAMS_PROBE_SCHEME,
	ProbeReportProvider,
	runCopilotDreamsProbe,
	type CopilotDreamsProbeDeps,
	type CopilotDreamsProbeHost,
} from '../../src/commands/copilotDreamsProbe';
import type { DreamsProbeOptions, DreamsProbeResult } from '../../../src/copilotDreams';

const TOKEN = 'gho_probe_command_test_token';

const RESULT: DreamsProbeResult = {
	memoryEnabled: { url: 'https://example.test/memory', status: 200, data: { enabled: true, user_enabled: true } },
	userDreams: {
		url: 'https://example.test/dreams',
		status: 200,
		data: {
			summaries: [{ run_id: 'run-1', dream_type: 'user_memory_curation', summary: 'No user memories changed.' }],
			nextPageToken: null,
			unavailableRepositoryIds: [],
			isUserUnavailable: false,
		},
	},
};

function createHarness(options: { signedOut?: boolean; disconnectDuring?: 'session' | 'probe' } = {}) {
	const logs: string[] = [];
	const host = {
		log: (message: string) => { logs.push(message); },
		serverMemories: { resolveWorkspaceRepoSlug: () => ({ repo: 'octo/repo' }) },
		github: { _githubSignedOutByUser: options.signedOut ?? false },
	} satisfies CopilotDreamsProbeHost;
	const calls = { session: 0, probe: 0, probeOptions: [] as DreamsProbeOptions[], shown: [] as vscode.Uri[] };
	const deps: CopilotDreamsProbeDeps = {
		getSession: async () => {
			calls.session++;
			if (options.disconnectDuring === 'session') { host.github._githubSignedOutByUser = true; }
			return { accessToken: TOKEN, account: { label: 'octocat' } };
		},
		probe: async probeOptions => {
			calls.probe++;
			calls.probeOptions.push(probeOptions);
			if (options.disconnectDuring === 'probe') { host.github._githubSignedOutByUser = true; }
			return RESULT;
		},
		showReport: async uri => { calls.shown.push(uri); },
	};
	return { host, deps, calls, logs, provider: new ProbeReportProvider() };
}

function warnings(): string[] {
	return (vscode as any).__mock.state.lastWarningMessages;
}

describe('copilotDreamsProbe command', { concurrency: false }, () => {
	test('an already-disconnected user gets a warning, no session lookup, no request and no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ signedOut: true });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.session, 0);
		assert.equal(h.calls.probe, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(warnings().some(m => m.includes('Authenticate with GitHub')));
	});

	test('a disconnect while the session lookup waits stops before any request', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ disconnectDuring: 'session' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.session, 1);
		assert.equal(h.calls.probe, 0);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(warnings().some(m => m.includes('disconnected GitHub')));
	});

	test('a disconnect during a pending probe discards the result and opens no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness({ disconnectDuring: 'probe' });
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.probe, 1);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('discarded the result')));
	});

	test('a successful probe publishes the report through the read-only virtual document provider', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness();
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);

		const [{ log, ...options }] = h.calls.probeOptions;
		assert.deepEqual(options, { token: TOKEN, repoSlug: 'octo/repo' });
		// Each request's progress goes to the output channel, under the probe's prefix.
		log?.('GET https://example.test → 200 in 5 ms');
		assert.ok(h.logs.includes('Copilot Dreaming probe: GET https://example.test → 200 in 5 ms'));
		assert.equal(h.calls.shown.length, 1);
		const uri = h.calls.shown[0];
		assert.ok(uri.toString().startsWith(`${DREAMS_PROBE_SCHEME}:/copilot-dreaming-probe-`), 'served from the in-memory scheme, not a file');
		assert.ok(uri.toString().endsWith('.md'));

		const content = h.provider.provideTextDocumentContent(uri);
		assert.match(content, /# Copilot Dreaming probe/);
		assert.match(content, /VS Code's GitHub session \(account: octocat\)/);
		assert.match(content, /user_memory_curation/);
		assert.ok(!content.includes(TOKEN), 'the report never contains the token');
		assert.ok(h.logs.some(l => l.includes('userDreams=200 (1 runs)')));
		assert.ok(!h.logs.some(l => l.includes(TOKEN)), 'the log never contains the token');
	});

	test('a failing probe reports an error and opens no report', async () => {
		(vscode as any).__mock.reset();
		const h = createHarness();
		h.deps.probe = async () => { throw new Error('boom'); };
		await runCopilotDreamsProbe(h.host, h.provider, h.deps);
		assert.equal(h.calls.shown.length, 0);
		assert.ok(h.logs.some(l => l.includes('Copilot Dreaming probe failed: boom')));
	});

	test('report URIs are unique and only the latest five stay available', () => {
		const provider = new ProbeReportProvider();
		const uris = Array.from({ length: 6 }, (_, i) => provider.add(`report ${i}`));
		assert.equal(new Set(uris.map(u => u.toString())).size, 6);
		assert.match(provider.provideTextDocumentContent(uris[0]), /no longer available/);
		assert.equal(provider.provideTextDocumentContent(uris[5]), 'report 5');
	});
});
