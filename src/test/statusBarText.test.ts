import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
    formatStatusBarTokens,
    hasNothingToShow,
    periodTotalCost,
    statusBarCostValues,
    statusBarPeriods,
    statusBarTokenValues,
} from '../statusBarText';
import type { DetailedStats, PeriodStats } from '../types';

function period(tokens: number, extra: Partial<PeriodStats> = {}): PeriodStats {
    return { tokens, sessions: 1, ...extra } as PeriodStats;
}

function stats(): DetailedStats {
    return {
        today: period(1_200, { billingGroupCosts: { 'GitHub Copilot': 1, Anthropic: 0.5 } }),
        month: period(30_000, { billingGroupCosts: {} }),
        lastMonth: period(0),
        last30Days: period(45_000, { estimatedCostCopilot: 2.25 }),
        lastUpdated: new Date(0),
    };
}

test('each display setting maps to its periods in display order', () => {
    assert.deepEqual(statusBarPeriods('none'), []);
    assert.deepEqual(statusBarPeriods('today'), ['today']);
    assert.deepEqual(statusBarPeriods('last30days'), ['last30days']);
    assert.deepEqual(statusBarPeriods('currentMonth'), ['currentMonth']);
    assert.deepEqual(statusBarPeriods('both'), ['today', 'last30days']);
    assert.deepEqual(statusBarPeriods('todayAndCurrentMonth'), ['today', 'currentMonth']);
});

test('token values come from the matching period, formatted by the host', () => {
    assert.deepEqual(statusBarTokenValues('both', stats(), String), ['1200', '45000']);
    assert.deepEqual(statusBarTokenValues('todayAndCurrentMonth', stats(), String), ['1200', '30000']);
});

test('period cost sums providers, keeps an empty breakdown at zero and falls back for old stats', () => {
    const s = stats();
    assert.equal(periodTotalCost(s.today), 1.5);
    assert.equal(periodTotalCost(s.month), 0, 'an empty breakdown is a real zero, not a reason to fall back');
    assert.equal(periodTotalCost(s.last30Days), 2.25);
    assert.deepEqual(statusBarCostValues('both', s, 'en-US'), ['$1.50', '$2.25']);
});

test('tokens are compact or grouped depending on the setting', () => {
    assert.equal(formatStatusBarTokens(1_234_567, true, 'en-US'), '1.2M');
    assert.equal(formatStatusBarTokens(1_234_567, false, 'en-US'), '1,234,567');
});

test('hasNothingToShow: usage without sessions counts only while its month cost is on show', () => {
    const period = (sessions: number, cost: number) => ({ tokens: 0, sessions, billingGroupCosts: { 'GitHub Copilot': cost } });
    const stats = (sessions: number, monthCost: number) => ({ today: period(0, 0), last30Days: period(sessions, 0), month: period(sessions, monthCost) }) as unknown as DetailedStats;
    assert.equal(hasNothingToShow(stats(0, 0), 'currentMonth', true), true);
    assert.equal(hasNothingToShow(stats(0, 12), 'currentMonth'), false);
    assert.equal(hasNothingToShow(stats(0, 12), 'none', true), false, 'a budget shows the month cost');
    for (const setting of ['none', 'today', 'both'] as const) { assert.equal(hasNothingToShow(stats(0, 12), setting), true, setting); }
    assert.equal(hasNothingToShow(stats(1, 0), 'none'), false);
});
