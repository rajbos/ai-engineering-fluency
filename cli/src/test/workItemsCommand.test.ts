/**
 * The `work-items` command path: synthetic Copilot-CLI-style session files are parsed,
 * grouped through the shared `collectWorkItemReport()` and exported as the
 * `work-items --json` payload the GitHub Action reads (`buildWorkItemsJsonPayload()`).
 * Session files are synthetic, written to a temporary directory.
 */
import test, { before } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';

import * as path from 'path';

import { disableCache } from '../cliCache';
import { createProgram } from '../program';
import { collectWorkItemsForFiles } from '../commands/workItems';
import { buildWorkItemsJsonPayload, buildWorkItemsViewData, type WorkItemsViewData } from '../../../src/workItemsViewBuilder';

// node --test runs each test file in its own process, so this only affects this file.
before(() => disableCache());

const NOW = new Date('2026-11-29T12:00:00Z');

/** A minimal Copilot CLI events log whose first user message carries the work reference. */
function cliSession(id: string, message: string, timestamp: number, totalNanoAiu = 0): string {
	const lines: Array<Record<string, unknown>> = [
		{ type: 'session.start', timestamp, data: { version: '1.0.0' } },
		{ type: 'user.message', timestamp, data: { content: message } },
		{ type: 'assistant.message', timestamp: timestamp + 1000, data: { content: 'On it.' } },
	];
	if (totalNanoAiu > 0) {
		lines.push({ type: 'session.usage_checkpoint', timestamp: timestamp + 2000, data: { totalNanoAiu } });
	}
	return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}

function writeSessions(t: { after: (fn: () => void) => void }, sessions: Array<[string, string, number, number?]>): string[] {
	// Not os.tmpdir(): the CLI refuses to parse session files from the OS temp directory.
	const dir = fs.mkdtempSync(path.join(process.cwd(), '.work-items-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return sessions.map(([id, message, ts, nanoAiu], i) => {
		const file = path.join(dir, `events-${i}.jsonl`);
		fs.writeFileSync(file, cliSession(id, message, ts, nanoAiu));
		return file;
	});
}

test('work-items command is registered with its documented options', () => {
	const cmd = createProgram().commands.find(c => c.name() === 'work-items');
	assert.ok(cmd, 'work-items command is registered');
	const flags = cmd.options.map(o => o.long);
	for (const flag of ['--json', '--window', '--repository', '--pr']) {
		assert.ok(flags.includes(flag), `missing option ${flag}`);
	}
});

test('collectWorkItemsForFiles groups sessions by their PR reference and sums cost signals', async (t) => {
	const day = Date.parse('2026-11-28T10:00:00Z');
	// The URL leads the message: the session title is the first 60 characters of the first prompt.
	const files = writeSessions(t, [
		// The trailing "no that is wrong" is a detected user correction (correctionCounts).
		['s1', 'https://github.com/acme/widget/pull/12 no that is wrong, revert it', day, 2_500_000_000],
		['s2', 'https://github.com/acme/widget/pull/12 follow-up please', day + 3_600_000],
		['s3', 'unrelated exploration', day + 7_200_000],
	]);

	const report = await collectWorkItemsForFiles(files, NOW);
	const prItem = report.items.find(i => i.refs.some(r => r.number === 12 && r.repositoryId === 'github.com/acme/widget'));
	assert.ok(prItem, 'one item linked to acme/widget#12');
	assert.equal(prItem.sessions.length, 2);
	assert.deepEqual(prItem.evidence, ['pull-request']);
	assert.equal(prItem.confidence, 'strong');
	assert.ok(prItem.tokens > 0, 'tokens are estimated from the session content');
	assert.ok(prItem.costUsd !== undefined && prItem.costUsd >= 0, 'cost comes from the shared calculateEstimatedCost()');
	// 2_500_000_000 nano-AIU = 2.5 AI credits on the checkpointed session.
	assert.equal(prItem.copilotCredits, 2.5);
	assert.equal(prItem.corrections, 1, 'the detected user correction comes from the shared usage analysis');
	// The unrelated session stays ungrouped (its title carries no hard key).
	assert.equal(report.ungrouped.length, 1);
});

test('work-items --json payload filters by repository and PR and carries totals', async (t) => {
	const day = Date.parse('2026-11-28T10:00:00Z');
	const files = writeSessions(t, [
		['s1', 'https://github.com/acme/widget/pull/12 work', day],
		['s2', 'https://github.com/acme/other/pull/12 work', day + 1000],
	]);

	const report = await collectWorkItemsForFiles(files, NOW);
	const payload = buildWorkItemsJsonPayload(report, NOW, 30, { repository: 'acme/widget', pr: 12 });
	assert.equal(payload.repository, 'github.com/acme/widget');
	assert.equal(payload.pr, 12);
	assert.equal(payload.items.length, 1);
	assert.equal(payload.items[0].refs[0].repositoryId, 'github.com/acme/widget');
	assert.equal(payload.totals.sessions, 1);
	assert.ok(payload.totals.tokens > 0);
	assert.equal(payload.windowDays, 30);
	assert.equal(payload.lastUpdated, NOW.toISOString());

	// Without filters the other repository's item is included too.
	const unfiltered = buildWorkItemsJsonPayload(report, NOW, 30);
	assert.equal(unfiltered.items.length, 2);
	assert.ok(!('repository' in unfiltered) && !('pr' in unfiltered));
});

test('work-items --json is a superset of the Work view payload, so hosts embed it as the view data', async (t) => {
	// The JetBrains plugin (and any host without a native Work panel) hands this output straight to
	// the work-items webview, which reads WorkItemsViewData: lastUpdated, windowDays, items, ungroupedCount.
	const day = Date.parse('2026-11-28T10:00:00Z');
	const files = writeSessions(t, [
		['s1', 'https://github.com/acme/widget/pull/12 work', day],
		['s2', 'no reference here at all', day + 1000],
	]);

	const report = await collectWorkItemsForFiles(files, NOW);
	const view = buildWorkItemsViewData(report, NOW);
	const json = buildWorkItemsJsonPayload(report, NOW);
	for (const key of Object.keys(view) as Array<keyof typeof view>) {
		assert.deepEqual(json[key], view[key], `work-items --json must carry the view field "${key}" unchanged`);
	}
});

test('unfiltered work-items --json payload is the Work webview payload plus totals', async (t) => {
	// The Visual Studio host feeds `work-items --json` straight to the work-items webview bundle
	// (CliBridge.BuildWorkItemsInitialJson), so it must stay a superset of WorkItemsViewData.
	const day = Date.parse('2026-11-28T10:00:00Z');
	const files = writeSessions(t, [
		['s1', 'https://github.com/acme/widget/pull/12 work', day],
		['s2', 'unrelated exploration', day + 1000],
	]);

	const report = await collectWorkItemsForFiles(files, NOW);
	const payload = buildWorkItemsJsonPayload(report, NOW);
	// Compile-time half of the contract: the JSON payload is assignable to the view type.
	const asViewData: WorkItemsViewData = payload;
	const { totals, ...viewFields } = JSON.parse(JSON.stringify(asViewData)) as typeof payload;

	assert.deepEqual(viewFields, JSON.parse(JSON.stringify(buildWorkItemsViewData(report, NOW))));
	assert.equal(totals.sessions, 1);
});

test('a file-based session no adapter owns keeps its activity time, so a recent item is not stale', async (t) => {
	// Copilot CLI event logs have no ecosystem adapter: their last activity is the file's mtime.
	const now = new Date();
	const files = writeSessions(t, [
		['s1', 'https://github.com/acme/widget/pull/12 work', now.getTime() - 3_600_000],
	]);

	const report = await collectWorkItemsForFiles(files, now);
	assert.equal(report.items.length, 1);
	const item = report.items[0];
	assert.ok(item.lastInteraction, 'the item carries a last-activity time');
	assert.ok(Math.abs(Date.parse(item.lastInteraction) - now.getTime()) < 60_000, 'taken from the file mtime');
	assert.notEqual(item.status, 'stale', 'a session written just now is shown by the default "current" filter');
});
