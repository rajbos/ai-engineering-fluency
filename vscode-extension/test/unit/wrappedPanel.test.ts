import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as assert from 'node:assert/strict';
import type { SessionFileCache } from '../../../src/types';
import type { SessionAggregateInput } from '../../../src/statsHelpers';
import { decodePngDataUrl, readPosition, wrappedCutoffMs, wrappedFeedbackUrl, wrappedSessionInputs } from '../../src/wrappedPanel';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import { SWIPE_MAX_MS, SWIPE_MIN_DISTANCE, swipeDirection } from '../../src/webview/wrapped/swipe';
import { DEFAULT_SLIDE_SECONDS, buildSlides, slideSeconds } from '../../src/webview/wrapped/slides';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function cached(extra: Partial<SessionFileCache> = {}): SessionFileCache {
	return { tokens: 100, interactions: 2, modelUsage: {}, mtime: 0, ...extra };
}

/** A session file as the test host serves it: analysed, last written before the window ('old'), or unreadable. */
type Entry = SessionFileCache | 'old' | 'throws';
const OLD_MTIME = new Date(2025, 5, 1).getTime();

function host(entries: Record<string, Entry>, retained: SessionAggregateInput[] = [], tooLarge: string[] = []) {
	const calls: Array<{ liveFiles: readonly string[]; cutoffMs: number }> = [];
	const loaded: Array<{ file: string; cutoffMs: number }> = [];
	let active = 0;
	let peak = 0;
	return {
		calls,
		loaded,
		peak: () => peak,
		loadSession: async (file: string, cutoffMs: number) => {
			loaded.push({ file, cutoffMs });
			active++; peak = Math.max(peak, active);
			await new Promise(resolve => setTimeout(resolve, 1));
			active--;
			const entry = entries[file];
			if (entry === 'throws' || entry === undefined) { throw new Error('unreadable'); }
			if (entry === 'old') { return { mtimeMs: OLD_MTIME }; }
			return { mtimeMs: NOW.getTime(), session: entry };
		},
		tooLargeFiles: () => new Set(tooLarge),
		getEditorName: (file: string) => (file.startsWith('cli') ? 'Copilot CLI' : 'VS Code'),
		getRetainedSessions: (liveFiles: readonly string[], cutoffMs: number) => { calls.push({ liveFiles, cutoffMs }); return retained; },
	};
}

function pngDataUrl(bytes: number[]): string {
	return `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
}

test('wrappedCutoffMs: reaches back to January 1 when the year is the longest period', () => {
	assert.equal(wrappedCutoffMs(NOW), new Date(2026, 0, 1).getTime());
});

test('wrappedCutoffMs: in January the previous year is the earliest window', () => {
	assert.equal(wrappedCutoffMs(new Date(2027, 0, 20, 8, 0, 0)), new Date(2026, 0, 1).getTime());
});

test('wrappedCutoffMs: early in the year the rolling 90 days reach back further than January 1', () => {
	// February 10: the year starts January 1, but 90 days back is in the previous November.
	assert.equal(wrappedCutoffMs(new Date(2026, 1, 10, 8, 0, 0)), new Date(2025, 10, 13).getTime());
});

test('wrappedSessionInputs: analyses each file and maps it with its editor and file, in order', async () => {
	const a = cached({ tokens: 500 });
	const cli = cached();
	const { inputs, failed } = await wrappedSessionInputs(host({ a, cli }), ['a', 'cli'], NOW);
	assert.equal(failed, 0);
	assert.deepEqual(inputs, [
		{ editor: 'VS Code', session: a, sessionFile: 'a' },
		{ editor: 'Copilot CLI', session: cli, sessionFile: 'cli' },
	]);
});

test('wrappedSessionInputs: asks for every file, including ones the cache has not seen, with the window cutoff', async () => {
	const source = host({ cachedBefore: cached(), neverAnalysed: cached({ tokens: 7 }) });
	const { inputs } = await wrappedSessionInputs(source, ['cachedBefore', 'neverAnalysed'], NOW);
	assert.deepEqual(source.loaded.map(call => call.file).sort(), ['cachedBefore', 'neverAnalysed']);
	assert.ok(source.loaded.every(call => call.cutoffMs === wrappedCutoffMs(NOW)));
	assert.equal(inputs.length, 2, 'both count, not only the already-cached one');
});

test('wrappedSessionInputs: leaves out files with nothing to analyse, details-only placeholders and unreadable files, and counts the unreadable ones', async () => {
	const { inputs, failed } = await wrappedSessionInputs(host({ real: cached(), placeholder: cached({ detailsOnly: true }), tooOld: 'old', broken: 'throws' }), ['real', 'placeholder', 'tooOld', 'broken'], NOW);
	assert.deepEqual(inputs.map(i => i.sessionFile), ['real']);
	assert.equal(failed, 1);
});

test('wrappedSessionInputs: analyses a bounded number of files at once and reports progress up to the total', async () => {
	const files = Array.from({ length: 40 }, (_, i) => `f${i}`);
	const source = host(Object.fromEntries(files.map(file => [file, cached()])));
	const reports: Array<[number, number]> = [];
	await wrappedSessionInputs(source, files, NOW, { onProgress: (done, total) => reports.push([done, total]) });
	assert.ok(source.peak() > 1 && source.peak() <= 8, `peak concurrency ${source.peak()}`);
	assert.deepEqual(reports.at(-1), [40, 40]);
	assert.ok(reports.every(([done], index) => index === 0 || done >= reports[index - 1][0]), 'progress never goes backwards');
});

test('wrappedSessionInputs: stops analysing once cancelled', async () => {
	const files = Array.from({ length: 200 }, (_, i) => `f${i}`);
	const source = host(Object.fromEntries(files.map(file => [file, cached()])));
	await wrappedSessionInputs(source, files, NOW, { isCancelled: () => source.loaded.length >= 10 });
	assert.ok(source.loaded.length < 60, `loaded ${source.loaded.length} of 200 after cancelling`);
});

test('wrappedSessionInputs: records what happened to every file, per editor', async () => {
	const source = host(
		{ a: cached(), b: cached(), huge: cached({ tokens: 0, interactions: 0 }), old: 'old', cliBroken: 'throws', cliOk: cached() },
		[{ editorType: 'Claude Code', sessionData: cached({ tokens: 900 }), mtime: 1, sessionFile: '/gone.jsonl' }],
		['huge'],
	);
	const { inputs, coverage } = await wrappedSessionInputs(source, ['a', 'b', 'huge', 'old', 'cliBroken', 'cliOk'], NOW);
	assert.ok(!inputs.some(input => input.sessionFile === 'huge'), 'a file refused for size is not counted');
	assert.equal(coverage.files, 6);
	assert.deepEqual(coverage.editors.map(({ oldestLogDay, ...rest }) => rest), [
		{ editor: 'VS Code', files: 4, analysed: 2, beforeWindow: 1, tooLarge: 1, unreadable: 0 },
		{ editor: 'Copilot CLI', files: 2, analysed: 1, beforeWindow: 0, tooLarge: 0, unreadable: 1 },
	]);
	assert.equal(coverage.editors[0].oldestLogDay, '2025-06-01', 'the oldest file on disk, including ones before the window');
	assert.deepEqual([coverage.retainedSessions, coverage.retainedTokens], [1, 900]);
});

test('readPosition: accepts a period and a slide index, and nothing else', () => {
	assert.deepEqual(readPosition({ period: 'year', slide: 4 }), { period: 'year', slide: 4 });
	assert.deepEqual(readPosition({ period: 'last30', slide: 0 }), { period: 'last30', slide: 0 });
	for (const bad of [{ period: 'month', slide: 1 }, { period: 'year', slide: -1 }, { period: 'year', slide: 1.5 }, { period: 'year', slide: '2' }, { period: 'year', slide: 1000 }, {}]) {
		assert.equal(readPosition(bad), undefined, JSON.stringify(bad));
	}
});

test('wrappedSessionInputs: appends retained sessions, asked for with the live files and the cutoff', async () => {
	const gone = cached({ tokens: 900 });
	const source = host({ a: cached() }, [{ editorType: 'Claude Code', sessionData: gone, mtime: 1, sessionFile: '/gone.jsonl' }]);
	const { inputs } = await wrappedSessionInputs(source, ['a'], NOW);
	assert.deepEqual(inputs.at(-1), { editor: 'Claude Code', session: gone, sessionFile: '/gone.jsonl' });
	assert.deepEqual(source.calls, [{ liveFiles: ['a'], cutoffMs: wrappedCutoffMs(NOW) }]);
});

test('decodePngDataUrl: returns the bytes of a PNG data URL', () => {
	const bytes = decodePngDataUrl(pngDataUrl([...PNG_SIGNATURE, 1, 2, 3]));
	assert.ok(bytes);
	assert.deepEqual([...bytes], [...PNG_SIGNATURE, 1, 2, 3]);
});

test('decodePngDataUrl: rejects anything that is not a PNG data URL', () => {
	assert.equal(decodePngDataUrl(undefined), undefined);
	assert.equal(decodePngDataUrl(42), undefined);
	assert.equal(decodePngDataUrl(''), undefined);
	assert.equal(decodePngDataUrl('data:image/png;base64,'), undefined);
	assert.equal(decodePngDataUrl(`data:image/jpeg;base64,${Buffer.from(PNG_SIGNATURE).toString('base64')}`), undefined);
	assert.equal(decodePngDataUrl('data:image/png;base64,not base64!'), undefined);
	assert.equal(decodePngDataUrl(pngDataUrl([1, 2, 3, 4, 5, 6, 7, 8, 9])), undefined, 'right prefix, wrong signature');
	assert.equal(decodePngDataUrl(pngDataUrl(PNG_SIGNATURE)), undefined, 'a signature with no content');
});

test('decodePngDataUrl: rejects an implausibly large image', () => {
	const huge = Buffer.concat([Buffer.from(PNG_SIGNATURE), Buffer.alloc(12 * 1024 * 1024)]);
	assert.equal(decodePngDataUrl(`data:image/png;base64,${huge.toString('base64')}`), undefined);
});

test('wrappedFeedbackUrl: opens an issue form that exists in this repository', () => {
	let root = __dirname;
	while (!fs.existsSync(path.join(root, '.github', 'ISSUE_TEMPLATE'))) {
		assert.notEqual(path.dirname(root), root, 'repository root not found');
		root = path.dirname(root);
	}
	for (const [kind, title] of [['problem', '[BUG][vscode] Wrapped: '], ['wish', '[FEATURE][vscode] Wrapped: ']] as const) {
		const url = new URL(wrappedFeedbackUrl(kind));
		assert.equal(url.origin + url.pathname, 'https://github.com/rajbos/ai-engineering-fluency/issues/new');
		assert.equal(url.searchParams.get('title'), title);
		assert.ok(fs.existsSync(path.join(root, '.github', 'ISSUE_TEMPLATE', url.searchParams.get('template') ?? '')), url.href);
	}
});

test('swipeDirection: a finger moving left goes to the next slide, moving right to the previous', () => {
	assert.equal(swipeDirection(-120, 10, 200), 1);
	assert.equal(swipeDirection(120, -10, 200), -1);
	assert.equal(swipeDirection(-SWIPE_MIN_DISTANCE, 0, SWIPE_MAX_MS), 1, 'exactly at both limits still counts');
});

test('swipeDirection: taps, slow drags and vertical scrolls are not swipes', () => {
	assert.equal(swipeDirection(0, 0, 50), 0, 'a tap');
	assert.equal(swipeDirection(-(SWIPE_MIN_DISTANCE - 1), 0, 200), 0, 'too short');
	assert.equal(swipeDirection(-200, 0, SWIPE_MAX_MS + 1), 0, 'too slow');
	assert.equal(swipeDirection(-100, 90, 200), 0, 'mostly a vertical scroll');
	assert.equal(swipeDirection(60, 300, 200), 0);
});

test('slideSeconds: denser slides stay up longer than the default, none shorter', () => {
	assert.equal(slideSeconds('scale'), DEFAULT_SLIDE_SECONDS);
	assert.ok(slideSeconds('moments') > slideSeconds('models'), 'a grid of six figures needs more time than a top-three list');
	for (const mood of ['skyline', 'models', 'tools', 'places', 'spend', 'tasks', 'craft', 'planet', 'archetype', 'moments', 'journey', 'fluency'] as const) {
		assert.ok(slideSeconds(mood) > DEFAULT_SLIDE_SECONDS, mood);
	}
});

test('buildSlides: the models slide leads with the family and the spend slide splits cost by product and editor', () => {
	const usage = (model: string, tokens: number) => ({ [model]: { inputTokens: tokens / 2, outputTokens: tokens / 2, sessions: 1 } });
	const day = '2026-03-02';
	const entry = (model: string, tokens: number): SessionFileCache => cached({
		tokens, modelUsage: usage(model, tokens),
		dailyRollups: { [day]: { tokens, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage(model, tokens) } },
	});
	const period = buildWrappedData([
		{ editor: 'VS Code', session: entry('claude-opus-4.5', 2_000_000), sessionFile: '/a' },
		{ editor: 'Claude Code', session: entry('claude-sonnet-4.5', 1_000_000), sessionFile: '/b' },
	], {
		now: NOW, toolNameMap: {},
		modelPricing: { 'claude-opus-4.5': { inputCostPerMillion: 5, outputCostPerMillion: 25 }, 'claude-sonnet-4.5': { inputCostPerMillion: 3, outputCostPerMillion: 15 } },
	}).periods.year;
	const slides = buildSlides(period);
	const models = slides.find(slide => slide.id === 'models');
	assert.ok(models?.html.includes('<h2 class="headline" data-reveal>Claude Opus</h2>'), models?.html);
	assert.ok(models?.html.includes('<span class="rank-name" title="Claude Sonnet">Claude Sonnet</span>'), 'the ranking lists families');
	assert.ok(!models?.html.includes('claude-opus-4.5'), 'versions are not ranked on the slide');
	const spend = slides.find(slide => slide.id === 'spend');
	assert.ok(spend, 'a period with an estimated cost gets the spend slide');
	assert.ok(spend.html.includes('GitHub Copilot') && spend.html.includes('Claude Code'), spend.html);
	const places = slides.findIndex(slide => slide.id === 'places');
	assert.equal(slides.indexOf(spend), places + 1, 'spend follows the places slide');
	const unpriced = buildWrappedData([{ editor: 'VS Code', session: entry('model-without-a-price', 1000), sessionFile: '/a' }], { now: NOW, toolNameMap: {}, modelPricing: {} }).periods.year;
	assert.equal(buildSlides(unpriced).some(slide => slide.id === 'spend'), false, 'no estimate, no spend slide');
});

test('buildSlides: the models slide tells what stood out: a rising family and one only tried', () => {
	const usage = (model: string, tokens: number) => ({ [model]: { inputTokens: tokens / 2, outputTokens: tokens / 2, sessions: 1 } });
	const entry = (model: string, days: Record<string, number>): SessionFileCache => {
		const tokens = Object.values(days).reduce((sum, value) => sum + value, 0);
		const dailyRollups: NonNullable<SessionFileCache['dailyRollups']> = {};
		for (const [day, value] of Object.entries(days)) { dailyRollups[day] = { tokens: value, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage(model, value) }; }
		return cached({ tokens, modelUsage: usage(model, tokens), dailyRollups });
	};
	const period = buildWrappedData([
		{ editor: 'VS Code', session: entry('claude-sonnet-4.5', { '2026-03-02': 90_000 }), sessionFile: '/a' },
		{ editor: 'VS Code', session: entry('claude-opus-4.6', { '2026-11-20': 90_000 }), sessionFile: '/b' },
		{ editor: 'VS Code', session: entry('deepseek-v3', { '2026-05-10': 500, '2026-05-12': 500 }), sessionFile: '/c' },
	], { now: NOW, toolNameMap: {}, modelPricing: {} }).periods.year;
	const html = buildSlides(period).find(slide => slide.id === 'models')?.html ?? '';
	assert.ok(html.includes('On the rise') && html.includes('Claude Opus is new'), html);
	assert.ok(html.includes('Side quest') && html.includes('You tried DeepSeek in one session over 2 days.'), html);
	assert.ok(html.includes('from 3 families'), html);
});

test('buildSlides: tasks, skills and edits, and context-window moments get their slides only when there is data', () => {
	const day = '2026-03-02';
	const usage = { 'model-a': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const entry = (extra: Partial<SessionFileCache>): SessionFileCache => cached({
		tokens: 1000, modelUsage: usage,
		dailyRollups: { [day]: { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage } },
		...extra,
	});
	const options = { now: NOW, toolNameMap: {}, modelPricing: {} };
	const rich = buildWrappedData([{
		editor: 'VS Code', sessionFile: '/a', session: entry({
			taskCategory: 'Debugging', truncationCount: 2, maxRequestInputTokens: 120_000,
			usageAnalysis: {
				toolCalls: { total: 0, byTool: {} }, modeUsage: { ask: 1, agent: 0, plan: 0, customAgent: 0, cli: 0 },
				mcpTools: { total: 0, byServer: {}, byTool: {} }, skillCalls: { total: 3, byName: { 'pr-review': 3 } },
				editScope: { singleFileEdits: 2, multiFileEdits: 1, totalEditedFiles: 4, avgFilesPerSession: 0 },
			} as never,
		}),
	}], options).periods.year;
	const slides = buildSlides(rich);
	const tasks = slides.find(slide => slide.id === 'tasks');
	assert.ok(tasks?.html.includes('Debugging'), tasks?.html);
	const craft = slides.find(slide => slide.id === 'craft');
	assert.ok(craft?.html.includes('pr-review'), craft?.html);
	assert.ok(craft?.html.includes('data-count="2"') && craft.html.includes('data-count="4"'), 'single-file sessions and files edited are shown');
	const moments = slides.find(slide => slide.id === 'moments');
	assert.ok(moments?.html.includes('data-count="120000"') && moments.html.includes('data-count="2"'), moments?.html);

	const plain = buildSlides(buildWrappedData([{ editor: 'VS Code', sessionFile: '/a', session: entry({}) }], options).periods.year);
	assert.equal(plain.some(slide => slide.id === 'tasks' || slide.id === 'craft'), false);
});

test('buildSlides: the footprint slide leads with trees, or with days for one tree, and gives everyday comparisons', () => {
	const period = (co2Grams: number, waterLiters: number) => {
		const data = buildWrappedData([], { now: NOW, toolNameMap: {}, modelPricing: {} }).periods.year;
		return { ...data, totals: { ...data.totals, tokens: 1, co2Grams, waterLiters, treesEquivalent: co2Grams / 21000 } };
	};
	const many = buildSlides(period(63_000, 300)).find(slide => slide.id === 'planet');
	assert.ok(many, 'a period with a footprint gets the slide');
	assert.ok(many.html.includes('>3.0 trees<'), many.html);
	assert.ok(many.html.includes('525 km in a petrol car') && many.html.includes('2.0 full bathtubs'), many.html);
	const few = buildSlides(period(2100, 0.1)).find(slide => slide.id === 'planet');
	assert.ok(few?.html.includes('>37 days<'), few?.html);
	assert.equal(few?.html.includes('bathtubs'), false, 'comparisons under one are left out');
	const legacy = buildWrappedData([], { now: NOW, toolNameMap: {}, modelPricing: {} }).periods.year;
	const { treesEquivalent: _omit, ...oldTotals } = legacy.totals;
	assert.equal(buildSlides({ ...legacy, totals: { ...oldTotals, co2Grams: 5000 } }).some(slide => slide.id === 'planet'), false, 'payloads without the tree figure keep their slide order');
});
