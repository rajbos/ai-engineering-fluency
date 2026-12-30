import test from 'node:test';
import * as assert from 'node:assert/strict';
import { TECH_HUB_PAGES, techHubTipVideo, techHubUrl, type TechHubPageKey } from '../techHubLinks';
import { INSIGHT_CATALOG, evaluateInsights, type InsightContext } from '../insightsEngine';
import { isAllowedExternalUrl } from '../externalLinks';
import fluencyLevelData from '../fluencyLevelData.json';

const PAGES = Object.entries(TECH_HUB_PAGES) as Array<[TechHubPageKey, { url: string; title: string }]>;

/** Every registered page as the scoring guide must link to it. */
const SCORING_GUIDE_URLS = new Set(PAGES.map(([key]) => techHubUrl(key, 'scoring-guide')));

/** The tech.hub.ms links in some markdown tips, compared by parsed host. */
function techHubLinks(tips: readonly string[]): string[] {
	return tips
		.flatMap(tip => [...tip.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]))
		.filter(url => new URL(url).hostname === 'tech.hub.ms');
}

test('every page is a plain https tech.hub.ms URL, listed once', () => {
	for (const [key, page] of PAGES) {
		const url = new URL(page.url);
		assert.equal(url.origin, 'https://tech.hub.ms', key);
		assert.equal(url.search + url.hash, '', `${key}: tags are added by techHubUrl`);
		assert.ok(page.title.length > 0, key);
	}
	assert.equal(new Set(PAGES.map(([, page]) => page.url)).size, PAGES.length);
});

test('techHubUrl reports only the product and the place in it', () => {
	const url = new URL(techHubUrl('agentMode', 'insight'));
	assert.equal(url.origin + url.pathname, TECH_HUB_PAGES.agentMode.url);
	assert.deepEqual(Object.fromEntries(url.searchParams), { utm_source: 'ai-engineering-fluency', utm_medium: 'insight' });
});

test('techHubTipVideo is a markdown link the webviews accept', () => {
	const match = /^\[▶ Agent Mode video\]\(([^)]+)\)$/.exec(techHubTipVideo('agentMode'));
	assert.ok(match);
	assert.equal(match[1], techHubUrl('agentMode', 'fluency-tip'));
	assert.ok(isAllowedExternalUrl(match[1]));
});

test('the scoring guide links only to registered pages, with its own tag', () => {
	const urls = techHubLinks(fluencyLevelData.flatMap(category => category.levels.flatMap(level => level.tips)));
	assert.ok(urls.length > 0);
	assert.deepEqual(urls.filter(url => !SCORING_GUIDE_URLS.has(url)), []);
});

test('every category has a Tech Hub link for Stage 4 in the scoring guide', () => {
	for (const category of fluencyLevelData) {
		const stage4 = category.levels.find(level => level.stage === 4);
		assert.ok(stage4 && techHubLinks(stage4.tips).length > 0, category.category);
	}
});

/** Evaluates one insight on its own, as if it applied. */
function evaluateOne(id: string, ctx: Partial<InsightContext> = {}) {
	const def = INSIGHT_CATALOG.find(d => d.id === id);
	assert.ok(def, id);
	const original = def.appliesTo;
	const others = INSIGHT_CATALOG.filter(d => d !== def).map(d => ({ d, appliesTo: d.appliesTo }));
	def.appliesTo = () => true;
	for (const { d } of others) { d.appliesTo = () => false; }
	try {
		const translate = (key: string, ...args: unknown[]) => [key, ...args].join('|');
		return evaluateInsights({ translate, ...ctx } as InsightContext, {}, 7, null)[0];
	} finally {
		def.appliesTo = original;
		for (const { d, appliesTo } of others) { d.appliesTo = appliesTo; }
	}
}

test('an insight with a page carries its tagged URL and a label with the page title', () => {
	const insight = evaluateOne('explore-model-providers');
	assert.equal(insight.learnMoreUrl, techHubUrl('bringYourOwnModel', 'insight'));
	assert.equal(insight.learnMoreLabel, `insight.shared.learnMore|${TECH_HUB_PAGES.bringYourOwnModel.title}`);
});

test('an insight without a page has no link', () => {
	const insight = evaluateOne('morning-sessions-pattern');
	assert.equal(insight.learnMoreUrl, undefined);
	assert.equal(insight.learnMoreLabel, undefined);
});

test('the automation insight links to the Copilot app video only when Copilot is a suggested platform', () => {
	const repeatedTasks = (editor: string) => ({
		clusters: [{ editors: [editor], representativePrompt: 'p', recurrence: { cadence: 'daily', activeDays: 5, typicalGapDays: 1 } }],
	}) as unknown as InsightContext['repeatedTasks'];
	const link = (editor: string) => evaluateOne('repeated-task-automation-candidate', { repeatedTasks: repeatedTasks(editor) }).learnMoreUrl;
	assert.equal(link('GitHub Copilot CLI'), techHubUrl('automateRecurringTasks', 'insight'));
	assert.equal(link('Claude Code'), undefined);
});
