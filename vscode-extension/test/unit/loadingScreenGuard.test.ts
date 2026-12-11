/**
 * Guard for one rule: a view opens with the data the extension already holds, marked as still
 * loading when more is coming. The full-screen loader is only for a view with nothing to show.
 *
 * Why a guard: the status bar shows cached numbers seconds after a start, and views kept being
 * added (or changed) that opened on the full-screen loader, or showed "today: 0" unmarked, for
 * as long as the session scan ran. Each one was fixed on its own and the next view repeated it.
 *
 * `CopilotTokenTracker` cannot be instantiated in a unit test (it needs a VS Code host), so the
 * first half asserts on the source, like instantCacheBoot.test.ts. The state itself is a plain
 * class and is tested for real below.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractBracesBlock } from './sourceStructureTestHelpers';
import { StatsLoadingState } from '../../src/statsLoadingState';

const SRC_DIR = path.join(__dirname, '../../../../src');
const EXTENSION_SRC = fs.readFileSync(path.join(SRC_DIR, 'extension.ts'), 'utf8');

const RULE = [
	'A view must open with the data the extension already holds and mark it as still loading',
	'(payload field `statsLoading`, banner from src/webview/shared/statsLoading.ts).',
	'The full-screen loader is only for a view that holds nothing to show.',
	'If that is the case here, add the method to FULL_SCREEN_LOADERS in this test with the reason.',
].join(' ');

/**
 * Every method allowed to put up the full-screen loader, how often, and why nothing better is
 * available there. Adding an entry is a decision a reviewer should see; do not add one to get
 * a view "working" when the extension already holds numbers it could show.
 */
const FULL_SCREEN_LOADERS: Record<string, { calls: number; why: string }> = {
	loadDetailsIntoPanel: { calls: 1, why: 'reached only when no detailed stats are held (first start with an empty cache, or the retry button)' },
	loadEnvironmentalIntoPanel: { calls: 1, why: 'same as Details: only when no detailed stats are held' },
	showLogViewer: { calls: 1, why: 'parses one session file on demand; nothing of it is held before' },
	showMaturity: { calls: 1, why: 'scores are computed on open; during the first scan from the cached sessions (provisionalUsageStats), so this is short' },
	showEfficiency: { calls: 1, why: 'needs session signals nothing holds until they are built once; during the first scan showProvisionalEfficiency() replaces it with the cached sessions' },
	refreshEfficiencyPanel: { calls: 1, why: 'only when there are no figures on show to keep while it recomputes' },
};

/** Name of the class method each `this.getLoadingHtml(` call sits in. */
function loaderCallSites(): Record<string, number> {
	const methodStart = /^(?:\t| {2})(?:public |private )(?:async )?(\w+)\(/gm;
	const methods: { name: string; at: number }[] = [];
	for (let match = methodStart.exec(EXTENSION_SRC); match; match = methodStart.exec(EXTENSION_SRC)) {
		methods.push({ name: match[1], at: match.index });
	}
	const sites: Record<string, number> = {};
	const call = 'this.getLoadingHtml(';
	for (let at = EXTENSION_SRC.indexOf(call); at !== -1; at = EXTENSION_SRC.indexOf(call, at + 1)) {
		const owner = methods.filter(method => method.at < at).pop();
		assert.ok(owner, 'a getLoadingHtml() call outside any method');
		sites[owner.name] = (sites[owner.name] ?? 0) + 1;
	}
	return sites;
}

test('the full-screen loader is used only where a view has nothing to show', () => {
	const sites = loaderCallSites();
	for (const [method, count] of Object.entries(sites)) {
		const allowed = FULL_SCREEN_LOADERS[method];
		assert.ok(allowed, `${method}() puts up the full-screen loader. ${RULE}`);
		assert.equal(count, allowed.calls, `${method}() now calls getLoadingHtml() ${count} time(s), expected ${allowed.calls}. ${RULE}`);
	}
	for (const method of Object.keys(FULL_SCREEN_LOADERS)) {
		assert.ok(sites[method], `${method}() no longer uses the full-screen loader: remove it from FULL_SCREEN_LOADERS`);
	}
});

test('views that hold data check for it before they fall back to the loader', () => {
	const before = (body: string, first: string, then: string, message: string): void => {
		const firstAt = body.indexOf(first);
		const thenAt = body.indexOf(then);
		assert.ok(firstAt !== -1 && thenAt !== -1 && firstAt < thenAt, `${message} ${RULE}`);
	};
	before(extractBracesBlock(EXTENSION_SRC, 'public async showDetails(): Promise<void> {'),
		'const stats = this.currentDetailedStats;', 'await this.loadDetailsIntoPanel(panel);',
		'Details must render the stats it holds before it considers the loader.');
	before(extractBracesBlock(EXTENSION_SRC, 'public async showEnvironmental(): Promise<void> {'),
		'if (this.currentDetailedStats) {', 'void this.loadEnvironmentalIntoPanel(panel);',
		'Environmental must render the stats it holds before it considers the loader.');
	before(extractBracesBlock(EXTENSION_SRC, 'public async showUsageAnalysis(): Promise<void> {'),
		'const usageForOpen = this.currentUsageAnalysisStats;', 'void this.loadAnalysisStatsInBackground(this.analysisPanel);',
		'Usage Analysis must render the stats it holds before it loads in the background.');
	// During the first scan the status bar already shows numbers; these two views are built from
	// the same cached sessions instead of waiting for (or repeating) the scan.
	before(extractBracesBlock(EXTENSION_SRC, 'private async loadAnalysisStatsInBackground(panel: vscode.WebviewPanel): Promise<void> {'),
		'await this.postProvisionalUsageStats(panel, startedAtGeneration)', 'await this.calculateUsageAnalysisStats(true, undefined, startedAtGeneration);',
		'Usage Analysis must try the cached sessions before it walks every session file.');
	before(extractBracesBlock(EXTENSION_SRC, 'public async showMaturity(): Promise<void> {'),
		'await this.provisionalUsageStats();', 'this.calculateMaturityScores(true)',
		'Fluency Score must try the cached sessions before it walks every session file.');
	before(extractBracesBlock(EXTENSION_SRC, 'public async showEfficiency(): Promise<void> {'),
		'await this.showProvisionalEfficiency(panel);', 'await this.runEfficiencyBuild(',
		'Efficiency must try the cached sessions before its own full build.');
	before(extractBracesBlock(EXTENSION_SRC, 'private async refreshEfficiencyPanel(): Promise<void> {'),
		"if (this._lastEfficiencyViewData) { void panel.webview.postMessage({ command: 'statsLoading', loading: true }); }", 'this.getLoadingHtml(',
		'Refreshing Efficiency must keep the figures on show.');
});

/** Host payload builders and the view that renders them. A view listed here shows numbers that can be provisional. */
const VIEWS_WITH_PROVISIONAL_NUMBERS: { view: string; panel: string; payloads: string[] }[] = [
	{ view: 'details', panel: 'this.detailsPanel', payloads: ['private getDetailsHtml(', 'private updateDetailsPanelIfOpen(detailedStats: DetailedStats, silent: boolean): void {'] },
	{ view: 'environmental', panel: 'this.environmentalPanel', payloads: ['private getEnvironmentalHtml(webview: vscode.Webview, stats: DetailedStats): string {', 'private updateEnvironmentalPanelIfOpen(detailedStats: DetailedStats, silent: boolean): void {'] },
	{ view: 'usage', panel: 'this.analysisPanel', payloads: ['private _buildAnalysisUpdateData(', 'private _buildUsageAnalysisInitialData('] },
	{ view: 'maturity', panel: 'this.maturityPanel', payloads: ['private getMaturityHtml('] },
	// Every Chart payload, first render and updates alike, goes through this one builder.
	{ view: 'chart', panel: 'this.chartPanel', payloads: ['private buildChartData('] },
];

test('every payload with provisional numbers says so, and its view shows and updates the banner', () => {
	const registered = /new StatsLoadingState<SessionFilePreload>\(\(\) => \[([^\]]*)\]\)/.exec(EXTENSION_SRC)?.[1] ?? '';
	for (const { view, panel, payloads } of VIEWS_WITH_PROVISIONAL_NUMBERS) {
		for (const marker of payloads) {
			// Sliced to the next method rather than brace-matched: some signatures hold an object type.
			const from = EXTENSION_SRC.indexOf(marker);
			assert.notEqual(from, -1, `marker not found in extension.ts: ${marker}`);
			const body = EXTENSION_SRC.slice(from, EXTENSION_SRC.indexOf('\n\n', EXTENSION_SRC.indexOf('statsLoading', from) === -1 ? from : EXTENSION_SRC.indexOf('statsLoading', from)));
			assert.ok(body.length < 6000 && body.includes('statsLoading: this.statsLoading.active'), `${marker} must send statsLoading. ${RULE}`);
		}
		assert.ok(registered.includes(panel), `${panel} must be in the StatsLoadingState panel list, or its banner never goes away`);
		const main = fs.readFileSync(path.join(SRC_DIR, 'webview', view, 'main.ts'), 'utf8');
		assert.ok(/(buildStatsLoadingBanner|statsLoadingBannerHtml)\(/.test(main), `the ${view} view must render the shared banner`);
		assert.ok(main.includes('watchStatsLoading('), `the ${view} view must call watchStatsLoading() so the host can switch the banner`);
	}
	assert.ok(EXTENSION_SRC.includes('queryStatsLoading:      () => this.statsLoading.broadcast(),'), 'a view asking on load must get an answer');
});

// Not in the list above: Efficiency's figures come from a build of its own, which is done later
// than the scan. The scan's "done" message must not take its banner away, so it is not a panel of
// StatsLoadingState; the finished build replaces the document instead.
test('Efficiency marks figures built from the cached sessions, until its own build replaces them', () => {
	const registered = /new StatsLoadingState<SessionFilePreload>\(\(\) => \[([^\]]*)\]\)/.exec(EXTENSION_SRC)?.[1] ?? '';
	assert.ok(registered && !registered.includes('this.efficiencyPanel'));
	const provisional = extractBracesBlock(EXTENSION_SRC, 'private async showProvisionalEfficiency(panel: vscode.WebviewPanel): Promise<void> {');
	const shownAt = provisional.indexOf('await this.renderEfficiencyData(panel, data, true);');
	assert.ok(shownAt !== -1 && shownAt < provisional.indexOf('await this.statsLoading.whenSettled(MAX_SCAN_WAIT_MS);'), 'shown as loading first, then wait for the scan, but never forever');
	assert.ok(provisional.includes('if (this.statsLoading.active) { delete this._statsGeneration.usage; }'), 'after giving up on the scan the full build must not reuse incomplete usage stats');
	const html = EXTENSION_SRC.slice(EXTENSION_SRC.indexOf('private getEfficiencyHtml('));
	assert.match(html.slice(0, 900), /\.\.\.data,\s*statsLoading,/);
	const main = fs.readFileSync(path.join(SRC_DIR, 'webview', 'efficiency', 'main.ts'), 'utf8');
	assert.ok(main.includes('statsLoadingBannerHtml(data.statsLoading)') && main.includes('watchStatsLoading();'));
});

test('usage stats from the cached sessions do not outlive the scan', () => {
	const body = extractBracesBlock(EXTENSION_SRC, 'private async provisionalUsageStats(): Promise<UsageAnalysisStats | undefined> {');
	assert.ok(body.includes('this.statsLoading.whenSettled().then(() => { delete this._statsGeneration.usage; });'),
		'otherwise a view opened after the scan reads the incomplete stats as the full result');
});

test('StatsLoadingState: whenSettled waits for the scan, and not once it is done', async () => {
	const state = new StatsLoadingState<string>(() => []);
	let settled = 0;
	const waiting = [state.whenSettled(), state.whenSettled()].map(done => done.then(() => { settled++; }));
	state.set(true);
	await Promise.resolve();
	assert.equal(settled, 0);
	state.set(false);
	await Promise.all(waiting);
	assert.equal(settled, 2);
	await state.whenSettled();

	const hung = new StatsLoadingState<string>(() => []);
	await hung.whenSettled(5);
	assert.equal(hung.active, true, 'a scan that never ends does not keep a view waiting');
	hung.set(false);
});

test('StatsLoadingState: provisional from the start, tells every open view on a change, and drops held sessions when done', () => {
	const posted: object[] = [];
	const panel = { webview: { postMessage: (message: object) => { posted.push(message); } } };
	const state = new StatsLoadingState<string>(() => [panel, undefined]);
	assert.equal(state.active, true);

	state.hold(['a.jsonl'], 3);
	assert.deepEqual(state.heldFor(3), ['a.jsonl']);
	assert.equal(state.heldFor(4), undefined, 'a cache clear makes the held sessions unusable');

	assert.equal(state.set(true), false, 'no change, no message');
	assert.deepEqual(posted, []);
	assert.equal(state.set(false), true);
	assert.deepEqual(posted, [{ command: 'statsLoading', loading: false }]);
	assert.equal(state.heldFor(3), undefined, 'verified stats replace the cached ones');

	state.hold(['b.jsonl'], 3);
	assert.equal(state.heldFor(3), undefined, 'nothing is held once the scan has published');
	state.broadcast();
	assert.deepEqual(posted.at(-1), { command: 'statsLoading', loading: false });
});
