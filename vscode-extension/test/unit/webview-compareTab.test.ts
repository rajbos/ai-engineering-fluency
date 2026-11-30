import test from 'node:test';
import * as assert from 'node:assert/strict';

import { compareHarnesses, type ModelDailyInput } from '../../../src/efficiencyAnalysis';
import { createEmptyDailyModelEfficiencyEntry } from '../../../src/modelEfficiency';
import type { DailyModelEfficiencyEntry } from '../../../src/types';
import { resetDataTableState } from '../../src/webview/shared/dataTable';
import { COMPARE_INDICATORS_TABLE_ID } from '../../src/webview/efficiency/compareTab';
import { setFormatLocale } from '../../src/webview/shared/formatUtils';
import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import { renderCompareTab } from '../../src/webview/efficiency/compareTab';

setFormatLocale('en-US');
initializeWebviewLocalization({});

const NOW = new Date(2026, 6, 15, 12, 0, 0);
const BASE = { calls: 100, editTurns: 40, oneShotEditTurns: 30, inputTokens: 100_000, outputTokens: 10_000, sessionShare: 10, sessions: 10 };

function day(editor: string, overrides: Partial<DailyModelEfficiencyEntry>): ModelDailyInput {
	return { date: '2026-07-10', editor, modelEfficiency: { 'claude-sonnet-4.5': { ...createEmptyDailyModelEfficiencyEntry(), ...BASE, ...overrides } } };
}

/** The `<tr>` of the indicators table whose row header is `editor`. */
function rowHtml(html: string, editor: string): string {
	const match = html.match(new RegExp(`<tr[^>]*>(?:(?!</tr>).)*?${editor}(?:(?!</tr>).)*</tr>`, 's'));
	assert.ok(match, `row for ${editor}`);
	return match[0];
}

test('Compare tab: a measured 0 reads "No lines changed", distinct from "Not measured"', () => {
	resetDataTableState(COMPARE_INDICATORS_TABLE_ID);
	const cmp = compareHarnesses([
		day('Copilot CLI', { cost: 8, locSessionShare: 10, locCost: 8 }),
		day('Cursor', { cost: 5 }),
		day('VS Code', { cost: 10, linesAdded: 800, linesRemoved: 200, locSessionShare: 10, locCost: 10 }),
	], [], { scope: 'editor', window: 'last30' }, NOW);
	const html = renderCompareTab(cmp, 'editor', 'last30', undefined);

	const cli = rowHtml(html, 'Copilot CLI');
	assert.match(cli, /No lines changed/);
	assert.doesNotMatch(cli, /Not measured/);
	assert.match(cli, /none changed in this window/, 'the cell title explains the measured zero');

	const cursor = rowHtml(html, 'Cursor');
	assert.match(cursor, /Not measured/);
	assert.doesNotMatch(cursor, /No lines changed/);

	assert.match(rowHtml(html, 'VS Code'), /\$10\.00/);
	// The coverage note lists the measured-zero editor as measuring, and only Cursor as left out.
	assert.match(html, /record lines changed: Copilot CLI, VS Code\. Not measured, and left out of it: Cursor\./);
});
