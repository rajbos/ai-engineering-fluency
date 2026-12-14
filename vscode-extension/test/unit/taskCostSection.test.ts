import test from 'node:test';
import * as assert from 'node:assert/strict';
import { buildTaskCostSectionHtml, findCostHeavyCategory, type TaskCostSectionStats } from '../../src/webview/usage/taskCostSection';
import type { TaskCategoryCostRow } from '../../../src/taskCategoryCost';

const emptyStats: TaskCostSectionStats = { today: {}, last30Days: {}, month: {}, lastMonth: {} };

function row(category: string, tokenSharePercent: number, costSharePercent: number): TaskCategoryCostRow {
	return { category, tokens: 1, sessions: 1, costUsd: 1, tokenSharePercent, costSharePercent, costPerSession: 1 };
}

test('buildTaskCostSectionHtml renders nothing when no period has classified spend', () => {
	assert.equal(buildTaskCostSectionHtml(emptyStats), '');
});

test('buildTaskCostSectionHtml renders the last-30-days table with a total row', () => {
	const html = buildTaskCostSectionHtml({
		...emptyStats,
		last30Days: { taskCategoryCost: {
			Coding: { tokens: 3_000_000, sessions: 2, costUsd: 9 },
			Delegation: { tokens: 1_000_000, sessions: 1, costUsd: 30 },
		} },
	});
	assert.ok(html.includes('id="section-task-category-cost"'));
	assert.ok(html.includes('Cost by Task Category'));
	assert.ok(html.indexOf('Delegation') < html.indexOf('Coding'), 'most expensive category first');
	assert.ok(html.includes('$39.00'), 'total cost in the footer');
	// Delegation: 25% of tokens, 77% of cost — called out.
	assert.ok(html.includes('Delegation takes 77% of the cost but only 25% of the tokens'));
});

test('buildTaskCostSectionHtml shows the empty message when only another period has data', () => {
	const html = buildTaskCostSectionHtml({ ...emptyStats, today: { taskCategoryCost: { Coding: { tokens: 10, sessions: 1, costUsd: 1 } } } });
	assert.ok(html.includes('No classified sessions in this period.'));
});

test('findCostHeavyCategory picks the largest gap of at least 10 points', () => {
	assert.equal(findCostHeavyCategory([row('Coding', 50, 55), row('Testing', 10, 15)]), null);
	assert.equal(findCostHeavyCategory([row('Coding', 50, 30), row('Delegation', 20, 35), row('Debugging', 10, 35)])?.category, 'Debugging');
	assert.equal(findCostHeavyCategory([]), null);
});
