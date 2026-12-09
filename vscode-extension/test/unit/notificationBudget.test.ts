import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';
import {
	canShowNotification,
	daysBetween,
	EMPTY_NOTIFICATION_LEDGER,
	NOTIFICATION_LEDGER_FILE,
	NotificationBudget,
	recordNotification,
	sanitizeLedger,
	showWithTurnOff,
	type NotificationLedger,
} from '../../src/notificationBudget';

const mock = (vscode as any).__mock;

/** Local-time date so the local day keys in the module line up with the literals below. */
const at = (y: number, m: number, d: number, h = 12): Date => new Date(y, m - 1, d, h, 0, 0);

const empty = (): NotificationLedger => ({ ...EMPTY_NOTIFICATION_LEDGER, lastDayByKind: {} });

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notif-budget-'));
	return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('canShowNotification: one unsolicited notification per local day across kinds', () => {
	const morning = at(2026, 12, 9, 8);
	const ledger = recordNotification(empty(), 'whatsNew', morning);
	assert.equal(canShowNotification(empty(), 'insight', morning), true);
	assert.equal(canShowNotification(ledger, 'insight', at(2026, 12, 9, 17)), false);
	assert.equal(canShowNotification(ledger, 'whatsNew', at(2026, 12, 9, 17)), false);
	assert.equal(canShowNotification(ledger, 'insight', at(2026, 12, 10, 0)), true);
});

test('canShowNotification: urgent skips the daily budget but still respects per-kind spacing', () => {
	const now = at(2026, 12, 9);
	let ledger = recordNotification(empty(), 'whatsNew', now);
	assert.equal(canShowNotification(ledger, 'anomaly', now, { urgent: true, minDaysBetween: 1 }), true);
	ledger = recordNotification(ledger, 'anomaly', now);
	// The same anomaly a second time that day (another window, a reload) is refused.
	assert.equal(canShowNotification(ledger, 'anomaly', at(2026, 12, 9, 22), { urgent: true, minDaysBetween: 1 }), false);
	assert.equal(canShowNotification(ledger, 'anomaly', at(2026, 12, 10), { urgent: true, minDaysBetween: 1 }), true);
	// ...and an urgent notification uses up the day for everything else.
	assert.equal(canShowNotification(recordNotification(empty(), 'welcome', now), 'fluencyScoreBanner', now), false);
});

test('canShowNotification: weekly spacing for worktree findings and the Diagnostics warning', () => {
	const shown = recordNotification(empty(), 'worktreeFindings', at(2026, 12, 1));
	const weekly = { minDaysBetween: 7 };
	assert.equal(canShowNotification(shown, 'worktreeFindings', at(2026, 12, 7), weekly), false);
	assert.equal(canShowNotification(shown, 'worktreeFindings', at(2026, 12, 8), weekly), true);
	// Another kind is not held back by the worktree's spacing, only by the daily budget.
	assert.equal(canShowNotification(shown, 'onboardingDiagnostics', at(2026, 12, 2), weekly), true);
});

test('daysBetween: counts calendar days across month and year boundaries', () => {
	assert.equal(daysBetween('2026-12-09', '2026-12-09'), 0);
	assert.equal(daysBetween('2026-11-30', '2026-12-01'), 1);
	assert.equal(daysBetween('2026-12-31', '2027-01-07'), 7);
});

test('sanitizeLedger: tolerates missing, malformed and partial data', () => {
	assert.deepEqual(sanitizeLedger(undefined), empty());
	assert.deepEqual(sanitizeLedger([1, 2]), empty());
	assert.deepEqual(
		sanitizeLedger({ lastDay: 'yesterday', lastDayByKind: { anomaly: '2026-12-09', insight: 42 } }),
		{ lastDay: null, lastDayByKind: { anomaly: '2026-12-09' } },
	);
});

test('NotificationBudget: a claim is persisted and shared with a second instance (another window)', async () => {
	await withTempDir(async (dir) => {
		const now = at(2026, 12, 9);
		const windowA = new NotificationBudget(path.join(dir, 'nested'));
		const windowB = new NotificationBudget(path.join(dir, 'nested'));
		assert.equal(await windowA.tryClaim('insight', undefined, now), true);
		assert.equal(await windowB.canShow('whatsNew', undefined, now), false);
		assert.equal(await windowB.tryClaim('whatsNew', undefined, now), false);
		const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'nested', NOTIFICATION_LEDGER_FILE), 'utf8'));
		assert.deepEqual(onDisk, { lastDay: '2026-12-09', lastDayByKind: { insight: '2026-12-09' } });
	});
});

test('NotificationBudget: a refused claim records nothing', async () => {
	await withTempDir(async (dir) => {
		const budget = new NotificationBudget(dir);
		const now = at(2026, 12, 9);
		await budget.tryClaim('worktreeFindings', { minDaysBetween: 7 }, now);
		assert.equal(await budget.tryClaim('worktreeFindings', { minDaysBetween: 7, urgent: true }, at(2026, 12, 12)), false);
		assert.deepEqual((await budget.read()).lastDayByKind, { worktreeFindings: '2026-12-09' });
	});
});

test('NotificationBudget: a corrupt ledger file counts as empty', async () => {
	await withTempDir(async (dir) => {
		fs.writeFileSync(path.join(dir, NOTIFICATION_LEDGER_FILE), '{not json');
		assert.equal(await new NotificationBudget(dir).canShow('insight'), true);
	});
});

test('showWithTurnOff: "Don\'t show these" turns the setting off and returns no action', async () => {
	mock.reset();
	try {
		mock.setConfig({ 'aiEngineeringFluency.insights.toastsEnabled': true });
		mock.setNextPick("Don't show these");
		const choice = await showWithTurnOff('info', 'Tip', 'insights.toastsEnabled', 'Open');
		assert.equal(choice, undefined);
		assert.equal(vscode.workspace.getConfiguration('aiEngineeringFluency').get('insights.toastsEnabled'), false);
		assert.deepEqual(mock.state.lastInfoMessages, ['Tip', 'Turned off. You can turn these notifications back on with the aiEngineeringFluency.insights.toastsEnabled setting.']);
	} finally {
		mock.reset();
	}
});

test('showWithTurnOff: another action is passed through and leaves the setting alone', async () => {
	mock.reset();
	try {
		mock.setConfig({ 'aiEngineeringFluency.alerts.anomaliesEnabled': true });
		mock.setNextPick('Open');
		assert.equal(await showWithTurnOff('warning', 'Spike', 'alerts.anomaliesEnabled', 'Open'), 'Open');
		assert.equal(vscode.workspace.getConfiguration('aiEngineeringFluency').get('alerts.anomaliesEnabled'), true);
		assert.deepEqual(mock.state.lastWarningMessages, ['Spike']);
	} finally {
		mock.reset();
	}
});
