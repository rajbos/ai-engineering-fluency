// Unit tests for the desktop Team Server upload payload (teamServerUpload.ts).
// Bundled with esbuild and run with `node --test` by `pnpm test` in desktop/; no Electron.
// The scan itself (DailyRollupBuilder collecting practiceSources) is covered by
// src/test/teamServer.test.ts; these tests lock the desktop's payload composition.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { hashMachineIdForTeam, hashWorkspaceIdForTeam } from '../../../src/teamServer/sharingProfile';
import type { DailyRollupMap } from '../../../src/teamServer/dailyRollupBuilder';
import type { PracticeInsightSessionSource } from '../../../src/teamInsights';
import { buildDesktopUploadEntries } from '../teamServerUpload';

const today = new Date().toISOString().slice(0, 10);
const PROMPT_A = 'run the full test suite and fix the failures now';
const PROMPT_B = 'please run the test suite and fix failures';

const SETTINGS = { datasetId: 'ds', sharingProfile: 'teamAnonymized', shareWorkspaceMachineNames: true } as const;

function scanWith(practiceSources: PracticeInsightSessionSource[]): {
	rollups: DailyRollupMap;
	workspaceNamesById: Record<string, string>;
	machineNamesById: Record<string, string>;
	practiceSources: PracticeInsightSessionSource[];
} {
	const rollups: DailyRollupMap = new Map([['k', {
		key: { day: today, model: 'gpt-4o', workspaceId: 'ws-raw', machineId: 'machine-1', editor: undefined },
		value: { inputTokens: 1000, outputTokens: 500, interactions: 3 },
	}]]);
	return {
		rollups,
		workspaceNamesById: { 'ws-raw': 'my-repo' },
		machineNamesById: { 'machine-1': 'my-laptop' },
		practiceSources,
	};
}

const CORRECTIONS = {
	userCorrections: 1, editRetries: 0, editSelfCorrections: 0,
	toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections: 0,
};

test('desktop upload entries carry the aggregate-only practice rollup of the scan (issue #2799)', () => {
	const scan = scanWith([
		{ file: '/s/one.jsonl', day: today, workspaceId: 'ws-raw', firstUserPrompt: PROMPT_A, correctionCounts: CORRECTIONS, skillCalls: { total: 2, byName: { pdf: 2 } } },
		{ file: '/s/two.jsonl', day: today, workspaceId: 'ws-raw', firstUserPrompt: PROMPT_B },
	]);
	const entries = buildDesktopUploadEntries(scan, SETTINGS, 'desktop-0.2.2', {});
	assert.equal(entries.length, 1);

	// Team profile: raw workspace/machine IDs are HMAC-hashed, names stay off.
	assert.equal(entries[0].workspaceId, hashWorkspaceIdForTeam({ datasetId: 'ds', workspaceId: 'ws-raw' }));
	assert.equal(entries[0].machineId, hashMachineIdForTeam({ datasetId: 'ds', machineId: 'machine-1' }));
	assert.equal(entries[0].workspaceName, undefined);
	assert.equal(entries[0].machineName, undefined);
	assert.equal(entries[0].clientVersion, 'desktop-0.2.2');

	const practice = entries[0].practice!;
	assert.ok(practice, 'desktop entries carry the practice payload for the rollup (day, workspace)');
	assert.deepEqual(Object.keys(practice).sort(), ['corrections', 'skillCandidates', 'skillsByName']);
	// Two similar prompts cluster into one day-level candidate: content-free hash + count.
	assert.equal(practice.skillCandidates!.length, 1);
	assert.match(practice.skillCandidates![0].id, /^[0-9a-f]{16}$/);
	assert.equal(practice.skillCandidates![0].sessions, 2);
	assert.deepEqual(practice.corrections, { moments: 1, userCorrections: 1, sessions: 2, sessionsWithCorrections: 1 });
	assert.deepEqual(practice.skillsByName, { pdf: 2 });
	assert.ok(!JSON.stringify(entries).includes('test suite'), 'prompt text must never reach the upload');
	assert.ok(!JSON.stringify(entries).includes('ws-raw') && !JSON.stringify(entries).includes('machine-1'));
});

test('desktop upload entries stay unchanged (no practice field) when the scan found no sources', () => {
	const scan = scanWith([]);
	const entries = buildDesktopUploadEntries(scan, SETTINGS, 'desktop-0.2.2', {});
	assert.equal(entries.length, 1);
	assert.equal(entries[0].practice, undefined);
	assert.equal(entries[0].inputTokens, 1000);
});

test('desktop upload entries omit practice rows for (day, workspace) groups the scan did not cover', () => {
	const scan = scanWith([
		{ file: '/s/one.jsonl', day: today, workspaceId: 'ws-other', firstUserPrompt: PROMPT_A },
	]);
	const entries = buildDesktopUploadEntries(scan, SETTINGS, 'desktop-0.2.2', {});
	assert.equal(entries.length, 1);
	assert.equal(entries[0].practice, undefined, 'the rollup key ws-raw has no practice source, so no payload is attached');
});
