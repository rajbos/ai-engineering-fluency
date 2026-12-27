import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import type { IEcosystemAdapter } from '../ecosystemAdapter';
import { CopilotCliAdapter } from '../adapters/copilotCliAdapter';
import { collectSessionWorkSignals, collectWorkItemReport, repositoryOrRecorded } from '../workItemCollector';
import { workSignalsFromClaudeCodeEvents } from '../workItems';

const REPO_ID = 'github.com/acme/widget';

type Meta = Awaited<ReturnType<IEcosystemAdapter['getMeta']>>;

/** The parts of an adapter the collector touches. */
function adapter(parts: {
	handles?: (file: string) => boolean;
	meta?: (file: string) => Meta | Promise<Meta>;
	discovered?: (file: string) => Promise<{ branches?: string[]; repository?: string } | undefined>;
}): IEcosystemAdapter {
	return {
		handles: parts.handles ?? (() => false),
		getMeta: async (file: string) => (parts.meta ? parts.meta(file) : { title: undefined, firstInteraction: null, lastInteraction: null }),
		...(parts.discovered ? { getWorkSignalsForDiscoveredPath: parts.discovered } : {}),
	} as unknown as IEcosystemAdapter;
}

test('collectSessionWorkSignals: adapter branches and refs, host fields win, title refs are added', async () => {
	const eco = adapter({
		handles: f => f === 'a',
		meta: () => ({
			title: 'adapter title', firstInteraction: null, lastInteraction: null, repository: 'acme/other',
			branches: ['feat/x'], workRefs: [{ repositoryId: REPO_ID, number: 12, kind: 'pull-request' }],
		}),
	});
	const signals = await collectSessionWorkSignals([eco], {
		sessionFile: 'a', editor: 'Claude Code', title: 'Fix crash (#9)', repository: 'acme/widget', lastInteraction: '2026-11-29T11:00:00Z', tokens: 5,
	});
	assert.deepEqual(signals, {
		sessionFile: 'a', editor: 'Claude Code', title: 'Fix crash (#9)', repository: 'acme/widget', branches: ['feat/x'],
		refs: [{ repositoryId: REPO_ID, number: 12, kind: 'pull-request' }, { repositoryId: REPO_ID, number: 9, kind: 'unknown' }],
		firstInteraction: null, lastInteraction: '2026-11-29T11:00:00Z', tokens: 5, interactions: 0,
	});
});

test('collectSessionWorkSignals: adapter repository and title fill in when the host has none', async () => {
	const eco = adapter({ handles: () => true, meta: () => ({ title: 'see #4', firstInteraction: null, lastInteraction: null, repository: 'acme/widget' }) });
	const signals = await collectSessionWorkSignals([eco], { sessionFile: 'a', editor: 'Copilot CLI' });
	assert.equal(signals.repository, 'acme/widget');
	assert.equal(signals.title, 'see #4');
	assert.deepEqual(signals.refs, [{ repositoryId: REPO_ID, number: 4, kind: 'unknown' }]);
	assert.equal(signals.branches, undefined);
});

test('collectSessionWorkSignals: a discovered file asks the adapters that do not handle it; failures are skipped', async () => {
	const failing = adapter({ discovered: async () => { throw new Error('boom'); } });
	const silent = adapter({ discovered: async () => undefined });
	const cli = adapter({ discovered: async () => ({ branches: ['fix/1'], repository: 'acme/widget' }) });
	const signals = await collectSessionWorkSignals([failing, silent, cli], { sessionFile: 'events.jsonl', editor: 'Copilot CLI' });
	assert.deepEqual(signals.branches, ['fix/1']);
	assert.equal(signals.repository, 'acme/widget');
});

test('collectSessionWorkSignals: a throwing getMeta leaves the host fields intact', async () => {
	const eco = adapter({ handles: () => true, meta: () => { throw new Error('locked'); } });
	const signals = await collectSessionWorkSignals([eco], { sessionFile: 'a', editor: 'Hermes', title: 't' });
	assert.equal(signals.title, 't');
	assert.equal(signals.branches, undefined);
	assert.equal(signals.refs, undefined);
});

test('collectWorkItemReport: sessions from two adapters join on a pull request', async () => {
	const pr = { repositoryId: REPO_ID, number: 12, kind: 'pull-request' as const };
	const claude = adapter({ handles: f => f.startsWith('claude:'), meta: () => ({ title: undefined, firstInteraction: null, lastInteraction: null, branches: ['claude/a'], workRefs: [pr] }) });
	const cli = adapter({ handles: f => f.startsWith('cli:'), meta: () => ({ title: undefined, firstInteraction: null, lastInteraction: null, branches: ['copilot/b'] }) });
	const inputs = Array.from({ length: 12 }, (_, i) => ({ sessionFile: `none:${i}`, editor: 'VS Code' }));
	const report = await collectWorkItemReport([claude, cli], [
		{ sessionFile: 'claude:1', editor: 'Claude Code', repository: 'acme/widget', lastInteraction: '2026-11-29T11:00:00Z' },
		{ sessionFile: 'cli:1', editor: 'Copilot CLI', repository: 'acme/widget', title: 'review acme/widget#12', lastInteraction: '2026-11-29T10:00:00Z' },
		...inputs,
	], { now: new Date('2026-11-29T12:00:00Z') });
	assert.equal(report.items.length, 1);
	assert.deepEqual(report.items[0].editors, ['Claude Code', 'Copilot CLI']);
	assert.deepEqual(report.items[0].evidence, ['pull-request']);
	assert.equal(report.ungrouped.length, 12);
	assert.deepEqual(await collectWorkItemReport([claude], []), { items: [], ungrouped: [] });
});

test('CopilotCliAdapter.getWorkSignalsForDiscoveredPath: reads branch and repository from workspace.yaml', async () => {
	// Under the working directory: the adapter's safe reader refuses the OS temp directory.
	const dir = fs.mkdtempSync(path.join(process.cwd(), 'workitems-cli-'));
	try {
		const cli = new CopilotCliAdapter();
		const events = path.join(dir, 'events.jsonl');
		assert.equal(await cli.getWorkSignalsForDiscoveredPath(events), undefined);
		fs.writeFileSync(path.join(dir, 'workspace.yaml'), 'id: abc\ncwd: /work/widget\nrepository: acme/widget\nbranch: "fix/9-crash"\nsummary: x\n');
		assert.deepEqual(await cli.getWorkSignalsForDiscoveredPath(events), { branches: ['fix/9-crash'], repository: 'acme/widget' });
		fs.writeFileSync(path.join(dir, 'workspace.yaml'), 'id: abc\ncwd: /work/widget\n');
		assert.equal(await cli.getWorkSignalsForDiscoveredPath(events), undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('repositoryOrRecorded: a resolved remote wins; otherwise the repository the session recorded', async () => {
	const cli = adapter({ discovered: async () => ({ repository: 'acme/widget' }) });
	const remote = 'https://github.com/acme/fork.git';
	assert.equal(await repositoryOrRecorded(remote, [cli], 'events.jsonl'), remote);
	for (const unresolved of [undefined, '', 'widget']) {
		assert.equal(await repositoryOrRecorded(unresolved, [cli], 'events.jsonl'), 'acme/widget', `resolved: ${unresolved}`);
	}
	assert.equal(await repositoryOrRecorded('', [adapter({})], 'events.jsonl'), undefined);
});

test('workSignalsFromClaudeCodeEvents: parsed events, non-objects ignored', () => {
	const signals = workSignalsFromClaudeCodeEvents([
		null, 'text', [1],
		{ type: 'user', gitBranch: 'feat/x', cwd: '/w' },
		{ type: 'pr-link', prNumber: 3, prRepository: 'acme/widget' },
	]);
	assert.deepEqual(signals, { branches: ['feat/x'], refs: [{ repositoryId: REPO_ID, number: 3, kind: 'pull-request' }], cwd: '/w' });
});
