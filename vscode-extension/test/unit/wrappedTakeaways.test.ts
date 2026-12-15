import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';
import type { SessionFileCache } from '../../../src/types';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import { WRAPPED_TAKEAWAY_IDS, type WrappedPeriodData, type WrappedTakeaway } from '../../../src/wrappedData';
import { WRAPPED_TAKEAWAY_ENTRIES, WrappedPanel, takeawayEntry, wrappedSessionInputs, type WrappedHost } from '../../src/wrappedPanel';
import { findViewIndexEntry } from '../../src/whatsNew/viewIndex';
import { DEFAULT_SLIDE_SECONDS, buildSlides, slideSeconds, summaryText } from '../../src/webview/wrapped/slides';
import { takeawayContent, type TakeawayContent } from '../../src/webview/wrapped/takeaways';
import { videoPeriod, videoSlides } from '../../src/webview/wrapped/videoPlan';

const NOW = new Date(2026, 11, 9, 12, 0, 0);

const CACHE: WrappedTakeaway = { id: 'cacheExpiry', score: 0.9, breaks: 590, sessions: 312, tokensRewritten: 93_700_000, extraCostUsd: 419.06 };
const CORRECTIONS: WrappedTakeaway = { id: 'corrections', score: 0.56, corrections: 339, sessions: 294, escalated: 22, topRepository: { name: 'SECRET-org/SECRET-repo', share: 0.54 } };
const REPEATED: WrappedTakeaway = { id: 'repeatedPrompts', score: 0.45, sessions: 354, requests: 49, recurring: 12 };
const EDITS: WrappedTakeaway = { id: 'editRework', score: 0.53, editTurns: 5321, reworkedShare: 0.376, best: { name: 'Copilot Fusion', oneShotShare: 0.881 }, worst: { name: 'Claude Opus', oneShotShare: 0.519 } };
const TOOLS: WrappedTakeaway = { id: 'toolFailures', score: 0.38, tool: 'SECRET-tool', calls: 1369, failed: 344, failureShare: 0.2513 };
const ASK: WrappedTakeaway = { id: 'askOnly', score: 0.5, askShare: 0.95, interactions: 400 };
const ALL = [CACHE, CORRECTIONS, REPEATED, EDITS, TOOLS, ASK];

/** A period with a little activity, so it has a story to append the takeaways to. */
function period(takeaways?: WrappedTakeaway[]): WrappedPeriodData {
	const usage = { 'claude-opus-4.5': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const session: SessionFileCache = {
		tokens: 1000, interactions: 2, modelUsage: usage, mtime: NOW.getTime(),
		dailyRollups: { '2026-03-02': { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage } },
	};
	const built = buildWrappedData([{ editor: 'VS Code', session, sessionFile: '/a' }], { now: NOW, modelPricing: {}, toolNameMap: {} }).periods.year;
	const { takeaways: _own, ...rest } = built;
	return takeaways ? { ...rest, takeaways } : rest;
}

// ── Slides ───────────────────────────────────────────────────────────────────

test('buildSlides: the takeaways close the story, one slide each, just before the summary', () => {
	const slides = buildSlides(period([CACHE, CORRECTIONS, EDITS]));
	const ids = slides.map(slide => slide.id);
	assert.deepEqual(ids.slice(-4), ['takeaway', 'takeaway', 'takeaway', 'summary']);
	const [first, second, third] = slides.filter(slide => slide.id === 'takeaway');
	assert.ok(first.html.includes('What to do differently · 1 of 3'), first.html);
	assert.ok(second.html.includes('What to do differently · 2 of 3'));
	assert.ok(third.html.includes('What to do differently · 3 of 3'));
	assert.ok(first.html.includes('data-open-takeaway="cacheExpiry"') && first.html.includes('Open Prompt Cache'), 'each slide has the button into its dashboard');
	assert.ok(second.html.includes('data-open-takeaway="corrections"'));
	assert.ok(third.html.includes('data-open-takeaway="editRework"'));
	assert.ok(slides.filter(slide => slide.id === 'takeaway').every(slide => slide.html.includes('Try this') && slide.html.includes('Only shown here')));
});

test('buildSlides: a single takeaway is not numbered, and none means no slide', () => {
	const single = buildSlides(period([ASK])).filter(slide => slide.id === 'takeaway');
	assert.equal(single.length, 1);
	assert.ok(single[0].html.includes('>What to do differently</p>'), single[0].html);
	assert.equal(buildSlides(period([])).some(slide => slide.id === 'takeaway'), false);
	assert.equal(buildSlides(period()).some(slide => slide.id === 'takeaway'), false, 'a payload built before takeaways existed keeps its slides');
});

test('buildSlides: a takeaway this build has no words for is skipped, and the rest are numbered among themselves', () => {
	const fromNewerHost = { id: 'somethingNew', score: 1, weight: 3 } as unknown as WrappedTakeaway;
	const slides = buildSlides(period([fromNewerHost, CACHE, CORRECTIONS])).filter(slide => slide.id === 'takeaway');
	assert.equal(slides.length, 2);
	assert.ok(slides[0].html.includes('1 of 2') && slides[0].html.includes('data-open-takeaway="cacheExpiry"'), slides[0].html);
	assert.ok(slides[1].html.includes('2 of 2'));
	assert.equal(takeawayContent(fromNewerHost), undefined);
	const story = buildSlides(period([fromNewerHost]));
	assert.equal(story.some(slide => slide.id === 'takeaway'), false);
	assert.equal(story.at(-1)?.id, 'summary', 'the story is still told');
});

test('buildSlides: a button into the dashboard is offered only when the last 30 days show the pattern too', () => {
	// The dashboards cover recent sessions, and some hide the tab or section when they have nothing to show.
	const [older, current, unknown] = buildSlides(period([{ ...CACHE, recent: false }, { ...CORRECTIONS, recent: true }, EDITS])).filter(slide => slide.id === 'takeaway');
	assert.equal(older.html.includes('data-open-takeaway'), false, older.html);
	assert.equal(older.html.includes('<button'), false, 'no button that would land on a hidden tab');
	assert.ok(older.html.includes('class="footnote takeaway-not-recent"') && older.html.includes('Nothing like it in the last 30 days'), older.html);
	assert.ok(older.html.includes('Try this'), 'the advice itself stays');
	assert.ok(current.html.includes('data-open-takeaway="corrections"') && !current.html.includes('takeaway-not-recent'));
	assert.ok(unknown.html.includes('data-open-takeaway="editRework"'), 'a payload that does not say keeps the button');
});

test('buildSlides: a takeaway slide stays up long enough to read the advice', () => {
	assert.ok(slideSeconds('takeaway') > DEFAULT_SLIDE_SECONDS);
});

test('buildSlides: names in a takeaway are escaped', () => {
	const hostile: WrappedTakeaway = { id: 'toolFailures', score: 0.5, tool: '<img src=x onerror=alert(1)>', calls: 100, failed: 40, failureShare: 0.4 };
	const html = buildSlides(period([hostile])).find(slide => slide.id === 'takeaway')!.html;
	assert.equal(html.includes('<img'), false, html);
	assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

// ── Words ────────────────────────────────────────────────────────────────────

/** The words of a takeaway this build knows. */
function words(takeaway: WrappedTakeaway): TakeawayContent {
	const content = takeawayContent(takeaway);
	assert.ok(content, `no words for ${takeaway.id}`);
	return content;
}

test('takeawayContent: the cold-cache slide gives the returns, the tokens and what they cost', () => {
	const content = words(CACHE);
	assert.equal(content.title, 'Sessions that went cold');
	assert.ok(content.body.startsWith('In 312 sessions the prompt cache expired between two requests: after a break of yours, or a tool or sub-agent that ran longer than the cache lasts.'), content.body);
	assert.deepEqual(content.stats.map(stat => [stat.value, stat.format]), [[590, 'number'], [93_700_000, 'compact'], [419.06, 'cost']]);
	const oneSession = words({ ...CACHE, sessions: 1 });
	assert.ok(oneSession.body.startsWith('In one session the prompt cache kept expiring between two requests'), oneSession.body);
	const unpriced = words({ ...CACHE, extraCostUsd: 0 });
	assert.equal(unpriced.stats.some(stat => stat.format === 'cost'), false, 'no $0.00 for models without a price');
});

test('takeawayContent: corrections name the repository when one stands out, and count escalations only when there are any', () => {
	const named = words(CORRECTIONS);
	assert.ok(named.body.startsWith('You stepped in to correct the AI 339 times, 54% of them in SECRET-org/SECRET-repo.'), named.body);
	assert.equal(named.stats.length, 3);
	const plain = words({ ...CORRECTIONS, topRepository: null, escalated: 0 } as WrappedTakeaway);
	assert.ok(plain.body.startsWith('You stepped in to correct the AI 339 times.'), plain.body);
	assert.equal(plain.stats.length, 2);
	assert.ok(named.tip.includes('AGENTS.md'));
});

test('takeawayContent: repeated requests say how many follow a rhythm, in the singular and the plural', () => {
	assert.equal(words(REPEATED).body, '354 sessions opened with a request you made three times or more in this period. 12 of those requests come back on a regular rhythm.');
	assert.equal(words({ ...REPEATED, recurring: 1 } as WrappedTakeaway).body, '354 sessions opened with a request you made three times or more in this period. One of those requests comes back on a regular rhythm.');
	assert.equal(words({ ...REPEATED, recurring: 0 } as WrappedTakeaway).body, '354 sessions opened with a request you made three times or more in this period.');
});

test('takeawayContent: edit rework compares two model families only when the builder named them', () => {
	assert.equal(words(EDITS).body, 'In 38% of the turns where the AI edited a file, it went back to a file it had just changed. Copilot Fusion landed 88% of its edit turns in one go, Claude Opus landed 52%.');
	assert.equal(words({ ...EDITS, best: null, worst: null } as WrappedTakeaway).body, 'In 38% of the turns where the AI edited a file, it went back to a file it had just changed.');
});

test('takeawayContent: tool failures and ask-mode use carry their figures', () => {
	assert.ok(words(TOOLS).body.startsWith('SECRET-tool failed 344 of the 1,369 times the agent called it.'), words(TOOLS).body);
	assert.ok(words(ASK).body.startsWith('95% of your 400 prompts were questions in ask mode.'), words(ASK).body);
});

test('takeawayContent: every takeaway has a title, a sentence, a tip, a button label and at least one figure', () => {
	assert.deepEqual(ALL.map(takeaway => takeaway.id).sort(), [...WRAPPED_TAKEAWAY_IDS].sort(), 'the samples cover every takeaway');
	for (const takeaway of ALL) {
		const content = words(takeaway);
		for (const text of [content.title, content.body, content.tip, content.open, ...content.stats.map(stat => stat.label)]) {
			assert.ok(text.length > 0 && !text.startsWith('wrapped.takeaway.'), `${takeaway.id}: "${text}" is not localized`);
		}
		assert.ok(content.stats.length >= 1, takeaway.id);
		assert.ok(content.open.startsWith('Open '), content.open);
	}
});

// ── What is shared ───────────────────────────────────────────────────────────

test('takeaways stay out of everything meant for sharing: the video, the card data and the copied summary', () => {
	const withNames = period([CORRECTIONS, TOOLS, CACHE]);
	const panel = buildSlides(withNames).map(slide => slide.html).join('');
	assert.ok(panel.includes('SECRET-org/SECRET-repo') && panel.includes('SECRET-tool'), 'the panel does show the names, so the checks below mean something');
	assert.deepEqual(videoPeriod(withNames).takeaways, []);
	assert.equal(videoSlides(withNames).some(slide => slide.id === 'takeaway'), false);
	assert.equal(JSON.stringify(videoSlides(withNames)).includes('SECRET'), false);
	assert.equal(JSON.stringify(videoPeriod(withNames)).includes('SECRET'), false);
	assert.equal(summaryText(withNames).includes('SECRET'), false);
	assert.equal(withNames.takeaways?.length, 3, 'the panel\'s own data is left alone');
});

// ── Where the buttons lead ───────────────────────────────────────────────────

test('every takeaway opens a View index entry that exists', () => {
	assert.deepEqual(Object.keys(WRAPPED_TAKEAWAY_ENTRIES).sort(), [...WRAPPED_TAKEAWAY_IDS].sort());
	for (const [takeaway, entryId] of Object.entries(WRAPPED_TAKEAWAY_ENTRIES)) {
		const entry = findViewIndexEntry(entryId);
		assert.ok(entry, `${takeaway} points at "${entryId}", which is not in the View index`);
		assert.ok(entry.nav.tab || entry.nav.anchor, `${takeaway} lands on a tab or a section, not just a view`);
	}
});

test('takeawayEntry: resolves a takeaway id and nothing else', () => {
	assert.equal(takeawayEntry('cacheExpiry'), 'efficiency.cache');
	assert.equal(takeawayEntry('corrections'), 'usage.corrections');
	for (const bad of ['', 'nope', '__proto__', 'constructor', 'toString', 'usage.corrections', 3, null, undefined, { id: 'corrections' }]) {
		assert.equal(takeawayEntry(bad), undefined, String(bad));
	}
});

/** The panel as the shim creates it: a message from the webview can be simulated on it. */
function openPanel(host: Partial<WrappedHost>): { send: (message: unknown) => Promise<void>; warnings: string[] } {
	const warnings: string[] = [];
	const panel = new WrappedPanel({ extensionUri: vscode.Uri.file('/ext'), onShown: () => { /* not under test */ }, warn: (message: string) => { warnings.push(message); }, ...host } as unknown as WrappedHost);
	panel.show();
	const webviewPanel = (panel as unknown as { panel: { _simulateMessage(message: unknown): Promise<void> } }).panel;
	return {
		warnings,
		send: async message => {
			await webviewPanel._simulateMessage(message);
			// The panel handles a message without holding up the webview: let that handling finish.
			await new Promise(resolve => setImmediate(resolve));
		},
	};
}

test('WrappedPanel: the button of a takeaway opens its dashboard, and an unknown takeaway opens nothing', async () => {
	const opened: string[] = [];
	const { send } = openPanel({ openViewEntry: async entryId => { opened.push(entryId); } });
	await send({ command: 'openTakeaway', takeaway: 'repeatedPrompts' });
	await send({ command: 'openTakeaway', takeaway: 'toolFailures' });
	await send({ command: 'openTakeaway', takeaway: 'efficiency.cache' });
	await send({ command: 'openTakeaway', takeaway: '__proto__' });
	await send({ command: 'openTakeaway' });
	assert.deepEqual(opened, ['usage.tools.skill-suggestions', 'usage.tools.reliability']);
});

test('WrappedPanel: a dashboard that fails to open is logged, not thrown', async () => {
	const { send, warnings } = openPanel({ openViewEntry: async () => { throw new Error('panel gone'); } });
	await send({ command: 'openTakeaway', takeaway: 'corrections' });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /could not open usage\.corrections: Error: panel gone/);
});

// ── Scheduled automation runs ────────────────────────────────────────────────

const RUN_ID = '11111111-2222-4333-8444-555555555555';
const RUN_FILE = `/home/u/.copilot/session-state/${RUN_ID}/events.jsonl`;
const TYPED_FILE = '/home/u/.copilot/session-state/99999999-2222-4333-8444-555555555555/events.jsonl';

function sessionHost(extra: Partial<WrappedHost>) {
	const session: SessionFileCache = { tokens: 100, interactions: 2, modelUsage: {}, mtime: 0 };
	return {
		loadSession: async () => ({ mtimeMs: NOW.getTime(), session }),
		tooLargeFiles: () => new Set<string>(),
		getEditorName: () => 'Copilot CLI',
		getRetainedSessions: () => [],
		...extra,
	};
}

test('wrappedSessionInputs: a run of a Copilot automation is marked as one, a typed session is not', async () => {
	const { inputs } = await wrappedSessionInputs(sessionHost({ getAutomationRuns: async () => new Map([[RUN_ID, 'Dependabot review']]) }), [RUN_FILE, TYPED_FILE], NOW);
	assert.equal(inputs[0].automation, 'Dependabot review');
	assert.equal('automation' in inputs[1], false);
});

test('wrappedSessionInputs: the review is built without the automation data when it cannot be read', async () => {
	const failing = await wrappedSessionInputs(sessionHost({ getAutomationRuns: async () => { throw new Error('locked database'); } }), [RUN_FILE], NOW);
	assert.equal(failing.inputs.length, 1);
	assert.equal(failing.failed, 0);
	assert.equal('automation' in failing.inputs[0], false);
	const without = await wrappedSessionInputs(sessionHost({}), [RUN_FILE], NOW);
	assert.equal('automation' in without.inputs[0], false, 'a host without the data leaves the method out');
});
