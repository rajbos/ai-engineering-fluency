#!/usr/bin/env node
'use strict';

/**
 * Renders the extension's webview panels headlessly over the LOCAL session data
 * (not the committed fixtures) and writes screenshots, the rendered text of each
 * view and a cross-harness comparison, so an agent or a human can review how the
 * product looks and behaves with real data.
 *
 * Usage (from the repo root):
 *   node .github/skills/local-data-review/local-review.js
 *        [--out <dir>] [--theme dark|light] [--view <id>[,<id>]]
 *        [--reuse-payloads] [--compare-only] [--window <id>] [--workspace <dir>]
 *
 *   --out             output directory (default: <repo>/local-review-output, git-ignored)
 *   --reuse-payloads  skip the slow payload build when <out>/payloads already has one
 *   --compare-only    only rewrite comparison.md/.json from <out>/payloads/efficiency.json
 *   --view            only render these views (ids from views.config.json)
 *   --window          window of the comparison report, an Efficiency › Compare window id:
 *                     last30, prev30, last90, thisMonth or lastMonth (default last90)
 *   --workspace       folder whose MCP/skill customization the usage view reads
 *                     (default: the repo root)
 *
 * Three steps, each of which can be read on its own:
 *   1. payloads  build-payloads.ts, bundled with esbuild and run under plain Node,
 *                builds each panel's payload with the desktop app's panel builder.
 *   2. render    the visual-view-diff harness page shell around each payload and the
 *                real webview bundle, in headless Chromium with the network blocked,
 *                for the initial render and every declared state that does not
 *                inject a synthetic host message.
 *   3. compare   compare-harnesses.ts, bundled the same way, runs the shared
 *                compareHarnesses() / compareModelAcrossHarnesses() (the
 *                Efficiency view's Compare and Models tabs) over the efficiency
 *                payload and renders a per-editor / per-kind / same-model report.
 *
 * Everything under the output directory is derived from private session data
 * (titles, repository names, paths). It must never be committed, uploaded or
 * pasted into an issue or PR. comparison.md holds numbers plus editor, model and
 * skill names only.
 *
 * No editor or IDE window is opened.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const HARNESS_DIR = path.join(__dirname, '..', 'visual-view-diff');
const { buildPageHtml, THEMES } = require(path.join(HARNESS_DIR, 'lib', 'harness'));
const { blockNetwork, loadChromium } = require(path.join(HARNESS_DIR, 'lib', 'browser'));
const { applySteps, isShowing } = require(path.join(HARNESS_DIR, 'lib', 'steps'));
const { parseArgs, readConfig, selectViews } = require(path.join(HARNESS_DIR, 'lib', 'config'));
const { bundleEntry } = require('./bundle');

const DIST_DIR = path.join(REPO_ROOT, 'vscode-extension', 'dist', 'webview');
/** Marks a directory as this skill's output, so a run only ever clears its own files. */
const MARKER = '.local-data-review-output';
/** A page taller than this is clipped; a runaway layout should not produce a gigabyte PNG. */
const MAX_PAGE_HEIGHT = 30000;
const RENDER_CONCURRENCY = 4;
/** A full-page screenshot of a tall real-data page can take well over Playwright's 30 s default. */
const FULL_PAGE_SCREENSHOT_TIMEOUT_MS = 120_000;
/** Efficiency › Compare window ids (ModelCompareWindowId in src/efficiencyAnalysis.ts). */
const COMPARE_WINDOWS = ['last30', 'prev30', 'last90', 'thisMonth', 'lastMonth'];

function fail(message) {
	console.error(`❌ ${message}`);
	process.exit(1);
}

/** The output directory, created or verified as ours before anything is written into it. */
function prepareOutDir(outDir, isDefault) {
	const stat = fs.lstatSync(outDir, { throwIfNoEntry: false });
	if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) { fail(`${outDir} is not a plain directory.`); }
	if (stat && !isDefault && fs.readdirSync(outDir).length > 0 && !fs.existsSync(path.join(outDir, MARKER))) {
		fail(`${outDir} is not empty and was not written by this skill; choose another --out.`);
	}
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, MARKER), 'Written by .github/skills/local-data-review. Contains private session data; never commit or upload.\n');
}

/** Bundles one of the skill's TypeScript entry points (see bundle.js), exiting with the install hint on failure. */
function bundle(entry, buildDir) {
	try {
		return bundleEntry(entry, path.join(buildDir, entry.replace(/\.ts$/, '.js')));
	} catch (error) {
		fail(String((error && error.message) || error));
	}
}

function bundlePayloadBuilder(buildDir) {
	if (!fs.existsSync(path.join(REPO_ROOT, 'cli', 'node_modules'))) {
		fail('cli/node_modules is missing. Run `pnpm install` in cli/ first.');
	}
	const outfile = bundle('build-payloads.ts', buildDir);
	// The SQLite reader (sql.js) loads its wasm from next to the bundle.
	for (const d of ['cli', 'vscode-extension', 'desktop']) {
		const wasm = path.join(REPO_ROOT, d, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
		if (fs.existsSync(wasm)) { fs.copyFileSync(wasm, path.join(buildDir, 'sql-wasm.wasm')); break; }
	}
	return outfile;
}

function buildPayloads(outDir, payloadDir, workspace) {
	const bundle = bundlePayloadBuilder(path.join(outDir, '.build'));
	console.log('📦 Building payloads from local session data (minutes on a large history)…');
	const run = spawnSync(process.execPath, ['--max-old-space-size=8192', bundle, payloadDir, workspace], { stdio: ['ignore', 'inherit', 'inherit'] });
	if (run.status !== 0 && !fs.existsSync(path.join(payloadDir, '_summary.json'))) {
		fail('building the payloads failed (see the output above).');
	}
}

/** Every (view, state) to render: the initial render plus each state that plays no host message. */
function renderTargets(views, payloadDir) {
	const targets = [];
	const skipped = [];
	for (const view of views) {
		if (!fs.existsSync(path.join(payloadDir, `${view.id}.json`))) {
			skipped.push({ id: view.id, reason: 'no local payload (this host does not build one for the view)' });
			continue;
		}
		targets.push({ view, state: null });
		for (const state of view.states || []) {
			// A `post` step delivers the fixture's synthetic host answer, which is not local data.
			if ((state.steps || []).some((step) => step.post)) {
				skipped.push({ id: `${view.id}--${state.id}`, reason: 'state injects a synthetic host message' });
				continue;
			}
			targets.push({ view, state });
		}
	}
	return { targets, skipped };
}

/**
 * A full-page screenshot with a generous timeout. A page too tall to capture in time
 * falls back to a viewport-only screenshot, so one tall page does not fail the run;
 * the text dump still holds the whole page. A viewport-only shot on a warn or empty
 * render keeps that status; the note says the image is partial.
 */
async function takeScreenshot(page, file, timeout = FULL_PAGE_SCREENSHOT_TIMEOUT_MS) {
	try {
		await page.screenshot({ path: file, fullPage: true, timeout });
		return { viewportOnly: false, note: null };
	} catch (error) {
		if (!error || error.name !== 'TimeoutError') { throw error; }
		await page.screenshot({ path: file, fullPage: false, timeout });
		return { viewportOnly: true, note: `full-page screenshot timed out after ${Math.round(timeout / 1000)} s; viewport only` };
	}
}

async function renderOne(browser, { view, state }, { defaults, payloadDir, shotsDir, textDir, pagesDir, theme }) {
	const id = state ? `${view.id}--${state.id}` : view.id;
	const bundlePath = path.join(DIST_DIR, `${view.bundle}.js`);
	if (!fs.existsSync(bundlePath)) { return { id, status: 'error', error: `missing bundle ${view.bundle}.js` }; }
	const payload = JSON.parse(fs.readFileSync(path.join(payloadDir, `${view.id}.json`), 'utf8'));
	const pageFile = path.join(pagesDir, `${id}.html`);
	fs.writeFileSync(pageFile, buildPageHtml({ globalName: view.global, fixture: payload, theme, bundlePath, repoRoot: REPO_ROOT, extraGlobals: view.globals }));

	const viewport = view.viewport || defaults.viewport;
	// The real clock, unlike render-views.js: local payloads are relative to today.
	const page = await browser.newPage({ viewport, deviceScaleFactor: 1, locale: 'en-US', colorScheme: THEMES[theme].colorScheme, reducedMotion: 'reduce' });
	const errors = [];
	page.on('console', (message) => { if (message.type() === 'error') { errors.push(message.text()); } });
	page.on('pageerror', (error) => errors.push(String((error && error.stack) || error)));
	try {
		await blockNetwork(page);
		await page.goto(pathToFileURL(pageFile).href, { waitUntil: 'networkidle', timeout: 60_000 });
		await page.waitForTimeout(view.settleMs ?? defaults.settleMs);
		if (state) {
			const applied = await applySteps(page, state.steps, { timeoutMs: view.stepTimeoutMs });
			if (!applied.ok) { return { id, status: 'unreachable', error: `${applied.step}: ${applied.reason}` }; }
			await page.waitForTimeout(state.settleMs ?? view.settleMs ?? defaults.settleMs);
			if (!(await isShowing(page, state.expect))) { return { id, status: 'unreachable', error: `'${state.expect}' is not showing` }; }
		}
		await page.evaluate(() => document.fonts && document.fonts.ready);
		const height = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
		if (height > viewport.height) {
			await page.setViewportSize({ width: viewport.width, height: Math.min(height, MAX_PAGE_HEIGHT) });
			await page.waitForTimeout(750);
		}
		const probe = await page.evaluate(() => ({
			rootChildren: document.getElementById('root')?.children.length ?? 0,
			text: document.body.innerText || '',
			harnessErrors: window.__HARNESS_ERRORS__ || [],
		}));
		const shot = await takeScreenshot(page, path.join(shotsDir, `${id}.${theme}.png`));
		fs.writeFileSync(path.join(textDir, `${id}.txt`), probe.text);
		const allErrors = [...probe.harnessErrors, ...errors];
		const status = probe.rootChildren === 0 ? 'empty' : allErrors.length > 0 ? 'warn' : shot.viewportOnly ? 'ok (viewport only)' : 'ok';
		return { id, status, height, textLength: probe.text.length, errors: allErrors.slice(0, 5), ...(shot.note ? { note: shot.note } : {}) };
	} catch (error) {
		return { id, status: 'error', error: String((error && error.message) || error) };
	} finally {
		await page.close();
	}
}

async function renderAll(views, options) {
	const { targets, skipped } = renderTargets(views, options.payloadDir);
	for (const dir of [options.shotsDir, options.textDir, options.pagesDir]) {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.mkdirSync(dir, { recursive: true });
	}
	console.log(`🖼️  Rendering ${targets.length} views and states (${options.theme})…`);
	const browser = await loadChromium().launch();
	const results = [];
	try {
		let next = 0;
		await Promise.all(Array.from({ length: RENDER_CONCURRENCY }, async () => {
			while (next < targets.length) {
				const result = await renderOne(browser, targets[next++], options);
				results.push(result);
				const icon = { ok: '✅', 'ok (viewport only)': '✅', warn: '⚠️ ', unreachable: '⏭️ ' }[result.status] || '❌';
				console.log(`   ${icon} ${result.id}${result.error ? ` — ${result.error}` : ''}${result.errors && result.errors.length ? ` — ${result.errors[0].slice(0, 160)}` : ''}`);
			}
		}));
	} finally {
		await browser.close();
		// The generated pages embed the full payloads; the JSON files are kept, the pages are not.
		fs.rmSync(options.pagesDir, { recursive: true, force: true });
	}
	results.sort((a, b) => a.id.localeCompare(b.id));
	return { results, skipped };
}

/**
 * Free text (a console error) as one Markdown table cell: one line, cut to a
 * readable length, with backslashes escaped before pipes so an input backslash
 * cannot un-escape the pipe that follows it.
 */
function tableCell(text) {
	return String(text).replace(/\s+/g, ' ').slice(0, 200).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function renderReportMarkdown({ results, skipped, summary, theme, windowId }) {
	const lines = [
		'# Local data review',
		'',
		`Generated ${new Date().toISOString()} from ${summary ? summary.sessionFiles : '?'} local session files. Theme: ${theme}.`,
		'',
		'> Everything in this directory is derived from private session data. Never commit, upload or paste it into an issue or PR.',
		'',
		'## Renders',
		'',
		'| View / state | Status | Height | Text | Notes |',
		'|---|---|---|---|---|',
		...results.map((r) => `| ${r.id} | ${r.status} | ${r.height ?? '—'} | ${r.textLength ?? '—'} | ${tableCell(r.error || [r.note, ...(r.errors || [])].filter(Boolean).join(' / '))} |`),
		'',
		'`unreachable`: the state\'s steps or `expect` selector did not apply to this data (a tab hidden in this host, a section with no rows). Worth a look, not necessarily a bug.',
		'`ok (viewport only)`: the page was too tall to capture in full in time; the screenshot shows its top and the text dump holds all of it.',
		'',
	];
	if (skipped.length > 0) {
		lines.push('## Not rendered', '', ...skipped.map((s) => `- ${s.id}: ${s.reason}`), '');
	}
	lines.push('## Files', '', '- `shots/<view>[--<state>].<theme>.png`: full-page screenshots', '- `text/<view>[--<state>].txt`: the rendered text of each, for reading numbers without the image', '- `payloads/<view>.json`: the payload each view was rendered from', `- \`comparison.md\`: per-harness comparison over the \`${windowId}\` window`, '');
	return lines.join('\n');
}

/**
 * comparison.md / comparison.json from the efficiency payload, through the bundled
 * compare-harnesses.ts (the shared Compare-tab code). False when there is no payload.
 */
function writeComparison(outDir, payloadDir, windowId) {
	const efficiencyFile = path.join(payloadDir, 'efficiency.json');
	if (!fs.existsSync(efficiencyFile)) { return false; }
	const { buildComparison, renderComparisonMarkdown, payloadNow } = require(bundle('compare-harnesses.ts', path.join(outDir, '.build')));
	const efficiency = JSON.parse(fs.readFileSync(efficiencyFile, 'utf8'));
	const comparison = buildComparison(efficiency, { window: windowId, now: payloadNow(efficiency) });
	fs.writeFileSync(path.join(outDir, 'comparison.json'), JSON.stringify(comparison, null, 2) + '\n');
	fs.writeFileSync(path.join(outDir, 'comparison.md'), renderComparisonMarkdown(comparison));
	return true;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const theme = typeof args.theme === 'string' ? args.theme : 'dark';
	if (theme !== 'dark' && theme !== 'light') { fail('--theme must be dark or light.'); }
	if (args.days !== undefined) { fail('--days was replaced by --window (an Efficiency › Compare window id).'); }
	const windowId = typeof args.window === 'string' ? args.window : 'last90';
	if (!COMPARE_WINDOWS.includes(windowId)) { fail(`--window must be one of: ${COMPARE_WINDOWS.join(', ')}.`); }
	const outDir = path.resolve(typeof args.out === 'string' ? args.out : path.join(REPO_ROOT, 'local-review-output'));
	const workspace = path.resolve(typeof args.workspace === 'string' ? args.workspace : REPO_ROOT);
	const payloadDir = path.join(outDir, 'payloads');
	if (args['compare-only'] === true) {
		if (!fs.existsSync(path.join(outDir, MARKER))) { fail(`${outDir} holds no previous output of this skill.`); }
		if (!writeComparison(outDir, payloadDir, windowId)) { fail(`${path.join(payloadDir, 'efficiency.json')} does not exist; run without --compare-only first.`); }
		console.log(`Wrote comparison.md and comparison.json (${windowId}) → ${path.relative(process.cwd(), outDir) || outDir}`);
		return;
	}
	if (!fs.existsSync(path.join(DIST_DIR, 'details.js'))) {
		fail(`${DIST_DIR} has no built webviews. Run \`node esbuild.js\` in vscode-extension/ first.`);
	}
	prepareOutDir(outDir, typeof args.out !== 'string');

	const summaryFile = path.join(payloadDir, '_summary.json');
	if (args['reuse-payloads'] === true && fs.existsSync(summaryFile)) {
		console.log('♻️  Reusing the payloads of the previous run.');
	} else {
		buildPayloads(outDir, payloadDir, workspace);
	}
	const summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, 'utf8')) : null;

	const config = readConfig(HARNESS_DIR);
	const views = selectViews(config, typeof args.view === 'string' ? args.view : undefined);
	const { results, skipped } = await renderAll(views, {
		defaults: config.defaults, payloadDir, theme,
		shotsDir: path.join(outDir, 'shots'), textDir: path.join(outDir, 'text'), pagesDir: path.join(outDir, '.pages'),
	});
	fs.writeFileSync(path.join(outDir, 'render-report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), theme, results, skipped }, null, 2) + '\n');
	fs.writeFileSync(path.join(outDir, 'report.md'), renderReportMarkdown({ results, skipped, summary, theme, windowId }));
	writeComparison(outDir, payloadDir, windowId);

	const count = (status) => results.filter((r) => r.status === status).length;
	const viewportOnly = count('ok (viewport only)');
	console.log(`\n${count('ok') + viewportOnly} ok${viewportOnly ? ` (${viewportOnly} viewport only)` : ''}, ${count('warn')} with console errors, ${count('unreachable')} unreachable, ${count('error') + count('empty')} failed → ${path.relative(process.cwd(), outDir) || outDir}`);
	console.log('Read report.md first, then comparison.md.');
	if (count('error') + count('empty') > 0) { process.exitCode = 1; }
}

if (require.main === module) {
	main().catch((error) => { console.error(error); process.exit(1); });
}

module.exports = { renderTargets, renderReportMarkdown, tableCell, takeScreenshot };
