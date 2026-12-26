// Unit tests for the tray's counterpart of the VS Code status bar item (trayStatus.ts).
// Bundled with esbuild and run with `node --test` by `pnpm test` in desktop/; no Electron.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildTrayStatus, TRAY_APP_NAME, TRAY_TOOLTIP_MAX_LENGTH } from '../trayStatus';
import type { DetailedStats, PeriodStats } from '../../../src/types';

function period(tokens: number, sessions: number, cost = 0): PeriodStats {
    return { tokens, sessions, billingGroupCosts: { 'GitHub Copilot': cost } } as unknown as PeriodStats;
}

function stats(today: PeriodStats, last30Days: PeriodStats, month = last30Days): DetailedStats {
    return { today, month, lastMonth: period(0, 0), last30Days, lastUpdated: new Date(0) };
}

const options = { compactNumbers: true, locale: 'en-US' };

test('shows the status bar default: today and last 30 days tokens', () => {
    const status = buildTrayStatus(stats(period(1_234_567, 3), period(34_500_000, 40)), options);
    assert.equal(status.menuLabel, 'Tokens: 1.2M today | 34.5M last 30 days');
    assert.equal(status.tooltip, `${TRAY_APP_NAME}\nTokens: 1.2M today | 34.5M last 30 days`);
});

test('honours the compact numbers display setting', () => {
    const status = buildTrayStatus(stats(period(1_234_567, 3), period(2_000_000, 4)), { ...options, compactNumbers: false });
    assert.equal(status.menuLabel, 'Tokens: 1,234,567 today | 2,000,000 last 30 days');
});

test('adds the cost line when cost is shown', () => {
    const status = buildTrayStatus(stats(period(1_000, 1, 1.5), period(5_000, 2, 12), period(4_000, 2, 9)), { ...options, showCost: 'todayAndCurrentMonth' });
    assert.equal(status.menuLabel, 'Tokens: 1K today | 5K last 30 days  ·  Cost: $1.50 today | $9.00 this month');
    assert.equal(status.tooltip.split('\n').length, 3);
});

test('says it is loading before the first scan finishes', () => {
    const status = buildTrayStatus(null, options);
    assert.match(status.menuLabel, /Loading/);
    assert.ok(status.tooltip.startsWith(TRAY_APP_NAME));
});

test('reports no session data instead of zeros, like the status bar', () => {
    const status = buildTrayStatus(stats(period(0, 0), period(0, 0)), options);
    assert.equal(status.menuLabel, 'No session data found');
});

test('today with no activity still shows the last 30 days', () => {
    const status = buildTrayStatus(stats(period(0, 0), period(10_000, 5)), options);
    assert.equal(status.menuLabel, 'Tokens: 0 today | 10K last 30 days');
});

test('the tooltip stays within the Windows tray tooltip limit', () => {
    const huge = period(123_456_789_012, 9, 987_654_321.12);
    const status = buildTrayStatus(stats(huge, huge), { compactNumbers: false, locale: 'en-US', showCost: 'both' });
    assert.ok(status.tooltip.length <= TRAY_TOOLTIP_MAX_LENGTH, `tooltip is ${status.tooltip.length} chars`);
    assert.ok(status.tooltip.startsWith(`${TRAY_APP_NAME}\nTokens:`), 'the tokens line is kept, the cost line dropped');
});

test('usage only GitHub reports shows its month cost without sessions, when cost is shown', () => {
    const remote = stats(period(0, 0), period(0, 0), period(0, 0, 12));
    assert.match(buildTrayStatus(remote, { ...options, showCost: 'currentMonth' }).menuLabel, /\$12\.00 this month/);
    assert.equal(buildTrayStatus(remote, options).menuLabel, 'No session data found');
    assert.equal(buildTrayStatus(remote, { ...options, showCost: 'today' }).menuLabel, 'No session data found');
});
