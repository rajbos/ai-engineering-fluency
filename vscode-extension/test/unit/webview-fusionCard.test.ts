import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildRouterSectionHtml, sanitizeRouterPayload } from '../../src/webview/usage/fusionCard';
import { deriveHydraFusionAggregate } from '../../../src/hydrafusion';

const aggregate = deriveHydraFusionAggregate({
	sessions: 2, totalTurns: 4, compoundTurns: 2, judgeAccepts: 1, judgeRejects: 1, escalatedTurns: 1,
	totalAiu: 40, reviewAiu: 10, degradedTurns: 0,
	patternCounts: [{ pattern: 'cascade', turns: 3, aiu: 30 }, { pattern: 'single', turns: 1, aiu: 10 }],
});

describe('sanitizeRouterPayload', () => {
	test('returns undefined for a missing or non-object payload', () => {
		assert.equal(sanitizeRouterPayload(undefined), undefined);
		assert.equal(sanitizeRouterPayload('x'), undefined);
	});

	test('keeps numeric fields, nulls periods without turns and drops unknown keys', () => {
		const out = sanitizeRouterPayload({ last30Days: { ...aggregate, prompt: 'secret' }, today: { totalTurns: 0 }, month: 'bad' })!;
		assert.equal(out.last30Days!.totalTurns, 4);
		assert.equal('prompt' in out.last30Days!, false);
		assert.equal(out.today, null);
		assert.equal(out.month, null);
		assert.equal(out.lastMonth, null);
	});

	test('coerces non-numeric values to zero / null rather than rendering NaN', () => {
		const out = sanitizeRouterPayload({ today: { ...aggregate, totalAiu: 'x', judgeRejectionRatePercent: 'x', aiuPerTurn: undefined } })!;
		assert.equal(out.today!.totalAiu, 0);
		assert.equal(out.today!.judgeRejectionRatePercent, null);
		assert.equal(out.today!.aiuPerTurn, null);
	});
});

describe('buildRouterSectionHtml', () => {
	test('renders nothing when no period has routed turns', () => {
		assert.equal(buildRouterSectionHtml(undefined), '');
		assert.equal(buildRouterSectionHtml({ today: null, last30Days: null }), '');
	});

	test('renders one table with a column per period and a row per metric', () => {
		const html = buildRouterSectionHtml({ today: null, last30Days: aggregate });
		assert.match(html, /id="section-router"/);
		assert.match(html, /Copilot Fusion Router/);
		assert.match(html, /<table[^>]*class="[^"]*router-table/);
		// All four periods are columns, routed or not.
		for (const period of ['today', 'last30Days', 'month', 'lastMonth']) {
			assert.match(html, new RegExp(`router-col-${period}`), `column for ${period}`);
		}
		for (const header of ['Today', 'Last 30 days', 'This month', 'Last month', 'Metric']) {
			assert.match(html, new RegExp(`>${header}<`), `header ${header}`);
		}
		// The routed period's values land in its column; headline rates included.
		assert.match(html, /50\.0%/);
		// Pattern mix: one name/turns pair per line, in the aggregate's order.
		assert.match(html, /<dl class="router-pattern-mix"><dt[^>]*>cascade<\/dt><dd[^>]*>3<\/dd><dt[^>]*>single<\/dt><dd[^>]*>1<\/dd><\/dl>/);
		assert.match(html, /10\.00/);
		// Periods without routed turns show a muted dash in every metric row.
		assert.match(html, /data-table-muted">–</);
	});

	test('shows an em dash when the judge never ran', () => {
		const noJudge = deriveHydraFusionAggregate({ ...aggregate, judgeAccepts: 0, judgeRejects: 0 });
		const html = buildRouterSectionHtml({ today: noJudge });
		assert.match(html, /<th[^>]*>Judge rejection rate<\/th>(?:(?!<\/tr>).)*>—</s);
	});

	test('escapes pattern names', () => {
		const evil = { ...aggregate, patternCounts: [{ pattern: '<img onerror=x>', turns: 1, aiu: 1 }] };
		const html = buildRouterSectionHtml({ today: evil });
		assert.doesNotMatch(html, /<img/);
		assert.match(html, /&lt;img onerror=x&gt;/);
	});

	test('shows a muted dash for a routed period without pattern counts', () => {
		const html = buildRouterSectionHtml({ today: { ...aggregate, patternCounts: [] } });
		assert.doesNotMatch(html, /router-pattern-mix/);
		assert.match(html, /<th[^>]*>Pattern mix<\/th>(?:(?!<\/tr>).)*data-table-muted">–</s);
	});
});
