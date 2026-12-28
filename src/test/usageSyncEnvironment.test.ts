import test from 'node:test';
import * as assert from 'node:assert/strict';

import type { UsageSyncEnvironment } from '../usageSync';
import { describeSyncEnvironment, lastSyncedEnvironmentId, matchThisMachine, parseInstallationId } from '../usageSyncEnvironment';
import type { SyncedUsageCopy } from '../usageSyncReport';

const LAPTOP: UsageSyncEnvironment = { id: 'laptop-1', name: 'Laptop', type: 'local' };
const BOX: UsageSyncEnvironment = { id: 'box-1', name: 'Box', type: 'container' };

function copyWith(...environments: UsageSyncEnvironment[]): SyncedUsageCopy {
	return { repository: 'o/r', files: Object.fromEntries(environments.map(environment => [`usage/v1/${environment.id}/2026-12.json`, { sha: 's', file: { version: 1 as const, environment, month: '2026-12', updatedAt: '', rows: [] } }])) };
}

test('an environment is told apart by its name, type and installation, unless the user named it', () => {
	const facts = { env: {}, hostname: 'host1', hasContainerMarker: () => false, installationId: () => 'a' };
	const host = describeSyncEnvironment(facts);
	assert.deepEqual([host.name, host.type], ['host1', 'local']);
	assert.notEqual(describeSyncEnvironment({ ...facts, installationId: () => 'b' }).id, host.id);
	const container = describeSyncEnvironment({ ...facts, hasContainerMarker: () => true });
	assert.equal(container.type, 'container');
	assert.notEqual(container.id, host.id);
	const named = { ...facts, env: { AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT: ' Box ' }, installationId: () => { throw new Error('not needed'); } };
	assert.deepEqual([describeSyncEnvironment(named).name, describeSyncEnvironment({ ...named, hostname: 'other' }).id], ['Box', describeSyncEnvironment(named).id]);
});

test('only a well-formed installation ID counts', () => {
	assert.equal(parseInstallationId(`${'a1'.repeat(16)}\n`), 'a1'.repeat(16));
	for (const bad of ['', 'x', 'A1'.repeat(16), `${'a1'.repeat(16)}0`]) { assert.equal(parseInstallationId(bad), undefined); }
});

test('the last synced environment is only used for the same repository', () => {
	const state = JSON.stringify({ repository: 'o/r', environmentId: 'box-1' });
	assert.equal(lastSyncedEnvironmentId(state, 'o/r'), 'box-1');
	assert.equal(lastSyncedEnvironmentId(state, 'o/other'), undefined);
	for (const bad of [undefined, '{', 'null', JSON.stringify({ repository: 'o/r', environmentId: 5 })]) { assert.equal(lastSyncedEnvironmentId(bad, 'o/r'), undefined); }
});

test('this machine is the detected environment, else the one it last synced as, else a new one', () => {
	const other: UsageSyncEnvironment = { id: 'other-1', name: 'Other', type: 'local' };
	assert.equal(matchThisMachine(copyWith(LAPTOP, BOX), LAPTOP, 'box-1'), LAPTOP);
	assert.deepEqual(matchThisMachine(copyWith(LAPTOP, BOX), other, 'box-1'), BOX);
	assert.equal(matchThisMachine(copyWith(LAPTOP), other, 'box-1'), other);
	assert.equal(matchThisMachine(copyWith(LAPTOP), other, undefined), other);
});
