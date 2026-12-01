import test from 'node:test';
import * as assert from 'node:assert/strict';

import { summarizeVendorOverview, type VendorOverviewCell, type VendorOverviewData } from '../../../src/vendorOverview';
import { resetDataTableState } from '../../src/webview/shared/dataTable';
import { setFormatLocale } from '../../src/webview/shared/formatUtils';
import { initializeWebviewLocalization } from '../../src/webview/shared/localization';
import {
	VENDORS_GROUPS_TABLE_ID, VENDORS_SURFACES_TABLE_ID, VENDORS_TABLE_ID, VENDORS_VENDOR_SELECT_ID, VENDORS_WINDOW_SELECT_ID,
	renderVendorsTab, vendorWindowOptions,
} from '../../src/webview/efficiency/vendorsTab';

setFormatLocale('en-US');
initializeWebviewLocalization({});

const NOW = new Date(2026, 6, 15, 12, 0, 0);

function cell(over: Partial<VendorOverviewCell>): VendorOverviewCell {
	return {
		dayKey: '2026-07-10', vendor: 'Anthropic', surface: 'Claude Code', group: 'work', repo: 'widget',
		sessions: 4, costUsd: 10, tokens: 1_000_000, lines: 2000, linesCostUsd: 10, ...over,
	};
}

function render(data: VendorOverviewData, state = { days: 30, vendor: '' }): string {
	for (const id of [VENDORS_TABLE_ID, VENDORS_GROUPS_TABLE_ID, VENDORS_SURFACES_TABLE_ID]) { resetDataTableState(id); }
	return renderVendorsTab(data, summarizeVendorOverview(data, { days: state.days, now: NOW, vendor: state.vendor || undefined }), state);
}

/** The first `<tr>` containing `text`. */
function rowHtml(html: string, text: string): string {
	const match = html.match(new RegExp(`<tr[^>]*>(?:(?!</tr>).)*?${text}(?:(?!</tr>).)*</tr>`, 's'));
	assert.ok(match, `row for ${text}`);
	return match[0];
}

/** The markup of one of the tab's tables, from its root element to the next heading or the end. */
function tableHtml(html: string, tableId: string): string {
	const start = html.indexOf(`id="${tableId}"`);
	assert.ok(start >= 0, `table ${tableId}`);
	const end = html.indexOf('<h3>', start);
	return html.slice(start, end < 0 ? undefined : end);
}

const DATA: VendorOverviewData = {
	windowDays: 84,
	hasGroupRules: true,
	cells: [
		cell({ tasks: { 'Feature Dev': 3, 'Debugging': 1 } }),
		cell({ group: 'open source', repo: 'tracker', costUsd: 30, lines: 3000, linesCostUsd: 30, sessions: 6 }),
		cell({ surface: 'Claude Desktop', group: 'Unknown', repo: 'Unknown', costUsd: 5, lines: null, linesCostUsd: 0, sessions: 2 }),
		cell({ vendor: 'GitHub Copilot', surface: 'Copilot CLI', costUsd: 8, lines: 0, linesCostUsd: 8, sessions: 3 }),
	],
};

test('Vendors tab: per-vendor row shows cost, share, lines, cost per 1K lines, where it went and the task mix', () => {
	const html = render(DATA);
	const anthropic = rowHtml(tableHtml(html, VENDORS_TABLE_ID), 'Anthropic');
	assert.match(anthropic, /\$45\.00/);
	assert.match(anthropic, /85%/, '45 of 53 dollars');
	// 5,000 measured lines for the $40 spent in the sessions that measured them.
	assert.match(anthropic, /\$8\.00/);
	assert.match(anthropic, /open source 67% · work 22% · Unknown 11%/);
	assert.match(anthropic, /Feature Dev 75% · Debugging 25%/);
	assert.match(anthropic, /class="vendor-badge"/);
});

test('Vendors tab: a measured 0 reads "No lines changed", distinct from "Not measured"', () => {
	const html = render(DATA);
	const copilot = rowHtml(tableHtml(html, VENDORS_TABLE_ID), 'GitHub Copilot');
	assert.match(copilot, /No lines changed/);
	assert.doesNotMatch(copilot, /Not measured/);
	assert.match(copilot, /none changed in this period/);

	const desktop = rowHtml(tableHtml(html, VENDORS_SURFACES_TABLE_ID), 'Claude Desktop');
	assert.match(desktop, /Not measured/);
	assert.doesNotMatch(desktop, /No lines changed/);
	assert.match(desktop, /It is not zero/);
	assert.match(html, /record lines changed: Claude Code, Copilot CLI\. Not measured, and left out of both: Claude Desktop\./);
});

test('Vendors tab: the repo-group table lists the repositories behind each group', () => {
	const groups = tableHtml(render(DATA), VENDORS_GROUPS_TABLE_ID);
	const openSource = rowHtml(groups, 'open source');
	assert.match(openSource, /tracker/);
	assert.match(openSource, /\$30\.00/);
	assert.match(rowHtml(groups, 'Unknown'), /Not measured/);
});

test('Vendors tab: the vendor filter narrows the breakdown tables but not the per-vendor table', () => {
	const html = render(DATA, { days: 30, vendor: 'GitHub Copilot' });
	assert.match(tableHtml(html, VENDORS_TABLE_ID), /Anthropic/);
	const surfaces = tableHtml(html, VENDORS_SURFACES_TABLE_ID);
	assert.match(surfaces, /Copilot CLI/);
	assert.doesNotMatch(surfaces, /Claude Code/);
	assert.match(html, new RegExp(`id="${VENDORS_VENDOR_SELECT_ID}"[^>]*>.*<option value="GitHub Copilot" selected>`, 's'));
});

test('Vendors tab: the repo-groups hint shows only when no rules are defined', () => {
	assert.doesNotMatch(render(DATA), /repo-groups\.json/);
	assert.match(render({ ...DATA, hasGroupRules: false }), /every repository is its own group.*~\/\.ai-fluency\/repo-groups\.json/s);
});

test('Vendors tab: an empty period keeps the pickers and says to pick a longer one', () => {
	const html = render({ ...DATA, cells: [cell({ dayKey: '2026-05-01' })] }, { days: 7, vendor: '' });
	assert.match(html, new RegExp(`id="${VENDORS_WINDOW_SELECT_ID}"`));
	assert.match(html, /No sessions in this period/);
	assert.doesNotMatch(html, new RegExp(`id="${VENDORS_TABLE_ID}"`));
});

test('Vendors tab: names from session data and the rules file are escaped', () => {
	const html = render({ ...DATA, cells: [cell({ vendor: '<b>V</b>', surface: '<i>S</i>', group: '<u>G</u>', repo: '<script>R</script>' })] });
	for (const raw of ['<b>V</b>', '<i>S</i>', '<u>G</u>', '<script>R</script>']) { assert.ok(!html.includes(raw), `unescaped ${raw}`); }
	assert.match(html, /&lt;b&gt;V&lt;\/b&gt;/);
});

test('vendorWindowOptions: only periods the payload covers, or its whole span when shorter than all of them', () => {
	assert.deepEqual(vendorWindowOptions({ windowDays: 84 }), [7, 30, 84]);
	assert.deepEqual(vendorWindowOptions({ windowDays: 30 }), [7, 30]);
	assert.deepEqual(vendorWindowOptions({ windowDays: 5 }), [5]);
});
