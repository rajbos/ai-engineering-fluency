import test from 'node:test';
import * as assert from 'node:assert/strict';
import { buildEfficiencyCommandPayload, efficiencyCommand } from '../commands/efficiency';
import { buildEfficiencyPayload, efficiencyEnrichCutoff } from '../helpers';
import { EFFICIENCY_BEHAVIOR_WEEKS } from '../../../src/efficiencyViewBuilder';
import { resolveModelCompareWindow } from '../../../src/efficiencyAnalysis';
import { createEmptyUsageAnalysisStats } from '../commands/payloads';
import { createProgram } from '../program';

const NOW = new Date('2026-10-07T12:00:00Z');

test('efficiency is registered with --json, like the other integration commands', () => {
	const registered = createProgram().commands.find(c => c.name() === 'efficiency');
	assert.equal(registered, efficiencyCommand);
	assert.ok(efficiencyCommand.options.some(o => o.long === '--json'));
	assert.ok(efficiencyCommand.options.some(o => o.long === '--full-history'));
});

test('efficiency payload with no session files is the shared builder\'s zero state', async () => {
	const payload = await buildEfficiencyCommandPayload([], { now: NOW });
	const expected = buildEfficiencyPayload({ dailyStats: [], usage: createEmptyUsageAnalysisStats(NOW), sessionInputs: [], now: NOW });
	assert.deepEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(JSON.stringify(expected)));
	// The fields the Efficiency webview dereferences on first render must be present.
	for (const key of ['weekly', 'deltas', 'value', 'skillTrends', 'modelDaily', 'attributionWindows', 'deltaWindows']) {
		assert.ok(key in payload, `missing ${key}`);
	}
	// A host without a debug-log scan or a team backend: the TTFT tab and Team button stay off.
	assert.equal(payload.ttftAvailable, false);
	assert.equal((payload as unknown as { backendConfigured?: boolean }).backendConfigured, false);
});

test('efficiency payload survives JSON serialisation unchanged in shape (hosts parse stdout)', async () => {
	const payload = await buildEfficiencyCommandPayload([], { now: NOW });
	const roundTripped = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
	assert.deepEqual(Object.keys(roundTripped).sort(), Object.keys(payload).filter(k => (payload as unknown as Record<string, unknown>)[k] !== undefined).sort());
	assert.ok(Array.isArray(roundTripped.weekly));
});

test('the enrichment cutoff is local midnight and covers the behaviour window and the 90-day comparison window', () => {
	const now = new Date(2026, 9, 7, 15, 30);
	const cutoff = efficiencyEnrichCutoff(now);
	assert.deepEqual(cutoff, new Date(2026, 9, 7 - 90));
	assert.equal(cutoff.getHours(), 0);
	// A shorter window would leave sessions inside the behaviour window without their analysis...
	assert.ok(cutoff <= new Date(2026, 9, 7 - EFFICIENCY_BEHAVIOR_WEEKS * 7));
	// ...or days of the Models and Compare tabs' "Last 90 days" with cost but no turn counters.
	assert.ok(cutoff <= new Date(`${resolveModelCompareWindow('last90', now).startKey}T00:00:00`));
	// A longer behaviour window wins over the comparison window.
	assert.deepEqual(efficiencyEnrichCutoff(now, 20), new Date(2026, 9, 7 - 140));
});
