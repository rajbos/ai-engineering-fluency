import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getDataDirPath } from '../../../src/dataDir';
import { storeCopilotQuotaReading } from '../../../src/copilotQuotaCost';
import { createDetailsPayload, createNoSessionsDetailsPayload } from '../commands/payloads';
import { calculateDetailedStats } from '../helpers';
import { disableCache } from '../cliCache';

// HOME/USERPROFILE point at a scratch dir, so the developer's own quota readings are not used.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'untracked-copilot-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
test.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

/** The quota resets by UTC month; in the hours the local month differs there is no figure to test. */
const monthEdge = new Date().getMonth() !== new Date().getUTCMonth();

test('calculateDetailedStats adds the stored quota reading to this month only', { skip: monthEdge }, async () => {
	disableCache();
	const before = await calculateDetailedStats([]);
	assert.equal(before.month.estimatedCostCopilot, 0);
	assert.equal(before.month.untrackedCopilotCostUsd, undefined);

	const now = new Date();
	await storeCopilotQuotaReading(getDataDirPath(), { takenAt: now.toISOString(), day: now.toISOString().slice(0, 10), usedCredits: 1_234, entitlementCredits: 5_000 });
	const stats = await calculateDetailedStats([]);
	assert.deepEqual(createNoSessionsDetailsPayload(before).month, {}, 'no sessions and no reading: still the empty payload');
	assert.deepEqual(createNoSessionsDetailsPayload(stats).month, stats.month, 'no sessions but usage elsewhere: reported');
	assert.equal(stats.month.untrackedCopilotCostUsd, 12.34);
	assert.equal(stats.month.billingGroupCosts?.['GitHub Copilot'], 12.34);
	for (const period of [stats.today, stats.last30Days, stats.lastMonth]) { assert.equal(period.untrackedCopilotCostUsd, undefined); }
	// The desktop app, Visual Studio and JetBrains views read this payload.
	assert.equal(createDetailsPayload(stats, null).month.untrackedCopilotCostUsd, 12.34);
});

/** Runs the built CLI against a scratch home only. */
function runCliIn(home: string, ...args: string[]): string {
	const cli = path.join(__dirname, '..', '..', 'dist', 'cli.js');
	const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
	return execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, cwd: home });
}
const runCli = (...args: string[]): string => runCliIn(fakeHome, ...args);

test('usage, budget and segment report the stored reading without any session files', { skip: monthEdge }, () => {
	fs.writeFileSync(path.join(getDataDirPath(), 'cli-config.json'), JSON.stringify({ budget: { monthlyCostUsd: 10 } }));
	const run = (...args: string[]) => JSON.parse(runCli(...args));

	const usage = run('usage', '--json');
	assert.equal(usage.month.sessions, 0, 'the scratch home has no sessions');
	assert.equal(usage.month.untrackedCopilotCostUsd, 12.34);
	assert.equal(usage.budget.state, 'exceeded');
	assert.equal(run('all', '--json').details.month.untrackedCopilotCostUsd, 12.34);
	assert.equal(run('budget', '--json').costStatus.spent, 12.34);
	assert.equal(run('segment', '--json').budget.state, 'exceeded');
});

test('usage --cost shows the month\'s cost when the only session files are from long ago', { skip: monthEdge }, () => {
	const project = path.join(fakeHome, '.claude', 'projects', 'old');
	fs.mkdirSync(project, { recursive: true });
	const file = path.join(project, '11111111-2222-3333-4444-555555555555.jsonl');
	const old = { sessionId: '11111111-2222-3333-4444-555555555555', cwd: fakeHome, timestamp: '2025-01-05T10:00:00.000Z' };
	fs.writeFileSync(file, [
		{ ...old, type: 'user', uuid: 'a', message: { role: 'user', content: 'hello' } },
		{ ...old, type: 'assistant', uuid: 'b', message: { id: 'm', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 5 } } },
	].map(line => JSON.stringify(line)).join('\n') + '\n');
	fs.utimesSync(file, new Date(old.timestamp), new Date(old.timestamp));

	const month = (output: string): string => output.split('This Month')[1].split('Last Month')[0];
	const withCost = month(runCli('usage', '--cost'));
	assert.match(withCost, /No local sessions in this period/);
	assert.match(withCost, /\$12\.3400/);
	assert.match(withCost, /incl\. \$12\.34 GitHub counted/);
	assert.match(month(runCli('usage')), /No activity in this period/);
});

test('usage --cost shows the cost across providers and the tokens it leaves out', t => {
	// The size-guarded session reader refuses os.tmpdir().
	const home = fs.mkdtempSync(path.join(__dirname, 'usage-cost-'));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const project = path.join(home, '.claude', 'projects', 'recent');
	fs.mkdirSync(project, { recursive: true });
	const write = (sessionId: string, model: string): void => {
		const base = { sessionId, cwd: home, timestamp: new Date().toISOString() };
		fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), [
			{ ...base, type: 'user', uuid: 'a', message: { role: 'user', content: 'hello' } },
			{ ...base, type: 'assistant', uuid: 'b', requestId: sessionId, message: { id: sessionId, role: 'assistant', model, content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
		].map(line => JSON.stringify(line)).join('\n') + '\n');
	};
	const last30Days = (output: string): string => output.split('Last 30 Days')[1];

	write('22222222-2222-4333-8444-555555555555', 'claude-sonnet-4');
	const priced = last30Days(runCliIn(home, 'usage', '--cost'));
	assert.match(priced, /Estimated cost \(all\): +\$3\.0000/);
	assert.doesNotMatch(priced, /leaves out/);

	write('33333333-2222-4333-8444-555555555555', 'claude-unlisted-99');
	const withGap = last30Days(runCliIn(home, 'usage', '--cost'));
	assert.match(withGap, /Estimated cost \(all\): +\$3\.0000/);
	assert.match(withGap, /Cost leaves out 1\.0M tokens without a known price/);
	assert.doesNotMatch(runCliIn(home, 'usage'), /Estimated cost|leaves out/);
});
