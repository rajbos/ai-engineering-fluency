#!/usr/bin/env node
'use strict';

/**
 * WV-01 (docs/SECURITY-TESTING.md): XSS sentinel render test for every webview panel.
 *
 * The panels render text that comes straight out of session logs written by
 * other tools: prompts, file paths, tool and MCP-server names, workspace and
 * repository names, model ids. A view that puts any of that into `innerHTML`
 * unescaped turns a crafted session file into script running inside the
 * webview, which can post any command the host accepts.
 *
 * This check renders the *real* webview bundles headlessly with the
 * visual-view-diff harness (never the Extension Development Host — see "Never
 * Launch a Real Editor/IDE Instance" in AGENTS.md). Every string in each view's
 * committed fixture, and in every host message its declared states deliver, has
 * an HTML-injection payload appended. The view is then rendered in its initial
 * state and in each declared state, and the page is checked for:
 *
 *   - script execution: any payload handler that ran           -> finding
 *   - markup injection: any element the payload created, even
 *     one that was removed again or could not run script        -> finding
 *   - escaped output: how often the payload shows up as visible
 *     *text* (proof the poisoned strings were rendered at all)  -> coverage
 *
 * A view that renders no payload text at all has no coverage, which is
 * reported but does not fail the run (some views draw only numbers or a canvas).
 *
 * Before any view is rendered, a canary page with a deliberate `innerHTML` sink
 * is rendered the same way and must be flagged. If it is not, the detector is
 * broken and the run exits 2 instead of passing on a check that cannot fail.
 *
 * Usage:
 *   node scripts/webview-xss-sentinel.js [--view details,chart] [--json]
 *                                        [--concurrency <n>]
 *
 * Exit codes: 0 = no injection, 1 = injection found or a view did not render,
 * 2 = could not run (no Playwright, no bundles, detector self-test failed).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const SKILL_DIR = path.join(__dirname, '..', '.github', 'skills', 'visual-view-diff');
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, 'vscode-extension', 'dist', 'webview');

const { buildPageHtml, loadFixture, resolveInside } = require(path.join(SKILL_DIR, 'lib', 'harness.js'));
const { blockNetwork, loadChromium } = require(path.join(SKILL_DIR, 'lib', 'browser.js'));
const { parseArgs, readConfig, selectViews } = require(path.join(SKILL_DIR, 'lib', 'config.js'));
const { applySteps } = require(path.join(SKILL_DIR, 'lib', 'steps.js'));
const { parseConcurrency, runPool } = require(path.join(SKILL_DIR, 'lib', 'pool.js'));

/** Attribute every payload element carries, so an injected element is greppable in the DOM. */
const MARKER_ATTR = 'data-xss-sentinel';

/**
 * Appended to every poisoned string. It breaks out of a double- or single-quoted
 * attribute and out of a text node, and carries two elements whose handlers fire
 * without any interaction (`<img onerror>` on a missing local file, `<svg onload>`).
 * Both call `__xssSentinel`, which the page defines before the bundle loads.
 * `src=x` resolves to a `file://` path next to the page, which the network block
 * allows and which does not exist, so `onerror` fires without leaving the machine.
 */
const PAYLOAD = `"'><img src=x ${MARKER_ATTR} onerror=__xssSentinel(1)><svg ${MARKER_ATTR} onload=__xssSentinel(2)>`;

/** The part of the payload that is visible when a view escapes it correctly. */
const PAYLOAD_TEXT_PROBE = `<img src=x ${MARKER_ATTR}`;

/**
 * Strings that are structure rather than content: poisoning them makes the
 * view take a different branch or throw (an `Intl` locale, an ISO date) instead
 * of rendering the string, which only costs coverage. They are left alone.
 * Session-derived content (names, paths, prompts, titles) rarely looks like
 * this; the price is that a single lower-case word or kebab token ("bash",
 * "my-repo") is not poisoned, while "read_file", "owner/repo" and "Claude Code" are.
 */
const STRUCTURAL_VALUE_PATTERNS = [
	/^\d{4}-\d{2}(-\d{2})?([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, // ISO date / date-time / month
	/^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/, // BCP 47 locale tags: "en", "en-US", "zh-Hans-CN" (also skips 2-3 letter lower-case words)
	/^[a-z]+(-[a-z]+)*$/, // enum values the view looks up in a table: "pull-request", "strong", "agent"
	/^#[0-9a-fA-F]{3,8}$/, // hex colours
	/^-?\d+(\.\d+)?%?$/, // numbers kept as strings
	/^$/, // empty strings
];

/**
 * Keys whose string values are structure (looked up in a table, switched on,
 * parsed), whatever they look like. Kept short on purpose: every entry here is
 * a field the test does not poison, so only add one with the reason.
 */
const STRUCTURAL_KEYS = new Set([
	'command', // host message routing: a poisoned command is just an unhandled message
	'locale', // Intl locale: an invalid tag throws RangeError before anything renders
	'timeZone',
	'currency', // Intl currency code
]);

/**
 * Object keys that are field names, which the view reads by name and so must
 * not change. Keys that are not identifier-like ("claude-sonnet-4.5",
 * "Claude Code", "owner/repo") are data — a map from a model, editor or
 * repository name to its numbers — and views render them, so they are poisoned.
 */
const FIELD_NAME_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function poisonKey(key, stats) {
	if (FIELD_NAME_KEY.test(key) || isStructuralString(null, key)) {
		return key;
	}
	stats.count += 1;
	return key + PAYLOAD;
}

function isStructuralString(key, value) {
	if (key !== null && STRUCTURAL_KEYS.has(key)) {
		return true;
	}
	return STRUCTURAL_VALUE_PATTERNS.some((re) => re.test(value));
}

/**
 * Returns a deep copy of `value` with `PAYLOAD` appended to every content
 * string and to every object key that is data rather than a field name (see
 * `FIELD_NAME_KEY`). The original text is kept as a prefix so lookups by
 * prefix and sort order still behave roughly as with the clean fixture.
 *
 * @param {unknown} value
 * @param {{ count: number }} [stats]  incremented for every poisoned string
 * @param {string|null} [key]  the property name `value` was found under
 */
function poisonStrings(value, stats = { count: 0 }, key = null) {
	if (typeof value === 'string') {
		if (isStructuralString(key, value)) {
			return value;
		}
		stats.count += 1;
		return value + PAYLOAD;
	}
	if (Array.isArray(value)) {
		return value.map((item) => poisonStrings(item, stats, key));
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [poisonKey(k, stats), poisonStrings(v, stats, k)]));
	}
	return value;
}

/**
 * A view's declared states with every `post` step's message poisoned too: a
 * host message is session data arriving after the first render, through the
 * same sinks. A `select` step's `value` is poisoned by the same rule, so a
 * state that picks an option named after poisoned data (an editor, a vendor)
 * still finds it.
 */
function poisonStates(states, stats) {
	return (states || []).map((state) => ({
		...state,
		steps: (state.steps || []).map((step) => {
			if (step && step.post) {
				return { ...step, post: poisonStrings(step.post, stats) };
			}
			if (step && step.select && typeof step.value === 'string') {
				return { ...step, value: poisonStrings(step.value, { count: 0 }) };
			}
			return step;
		}),
	}));
}

/**
 * Runs in the page before any of its scripts. Defines the payload callback and
 * records every element carrying the marker attribute the moment it is
 * inserted, so an injection that a later re-render removed is still caught.
 */
const INSTALL_DETECTOR = ([markerAttr]) => {
	window.__XSS_FIRED__ = [];
	window.__XSS_INJECTED__ = [];
	window.__xssSentinel = (id) => {
		window.__XSS_FIRED__.push(id);
	};
	const describe = (el) => {
		const parent = el.parentElement;
		const where = parent ? `${parent.tagName.toLowerCase()}${parent.id ? `#${parent.id}` : ''}${parent.className && typeof parent.className === 'string' ? `.${parent.className.trim().split(/\s+/).join('.')}` : ''}` : '(detached)';
		return `<${el.tagName.toLowerCase()}> inside ${where}`;
	};
	const scan = (node) => {
		if (!(node instanceof Element)) {
			return;
		}
		if (node.hasAttribute(markerAttr)) {
			window.__XSS_INJECTED__.push(describe(node));
		}
		for (const el of node.querySelectorAll(`[${markerAttr}]`)) {
			window.__XSS_INJECTED__.push(describe(el));
		}
	};
	new MutationObserver((records) => {
		for (const record of records) {
			record.addedNodes.forEach(scan);
		}
	}).observe(document, { childList: true, subtree: true });
};

/** Runs in the page: what the detector saw, plus how often the payload shows as text. */
const COLLECT = ([probe]) => {
	const text = document.body ? document.body.innerText : '';
	let escaped = 0;
	for (let at = text.indexOf(probe); at !== -1; at = text.indexOf(probe, at + probe.length)) {
		escaped += 1;
	}
	const root = document.getElementById('root');
	return {
		fired: window.__XSS_FIRED__ || [],
		injected: Array.from(new Set(window.__XSS_INJECTED__ || [])),
		escaped,
		rendered: Boolean(root && root.childElementCount > 0),
		errors: window.__HARNESS_ERRORS__ || [],
	};
};

async function openPage(browser, pageFile, viewport, settleMs) {
	const page = await browser.newPage({ viewport, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
	// The harness's own error listener misses some uncaught errors; Playwright's does not.
	page.pageErrors = [];
	page.on('pageerror', (error) => page.pageErrors.push(String((error && error.message) || error)));
	page.on('dialog', (dialog) => void dialog.dismiss().catch(() => {}));
	await blockNetwork(page);
	await page.addInitScript(INSTALL_DETECTOR, [MARKER_ATTR]);
	await page.goto(pathToFileURL(pageFile).href, { waitUntil: 'load' });
	await page.waitForTimeout(settleMs);
	return page;
}

/** Renders one target (initial render or one state) and returns what the detector saw. */
async function renderTarget({ browser, pageFile, viewport, settleMs, state, stepTimeoutMs }) {
	const page = await openPage(browser, pageFile, viewport, settleMs);
	try {
		let reached = true;
		let stepError = null;
		if (state) {
			const outcome = await applySteps(page, state.steps, { timeoutMs: stepTimeoutMs });
			if (!outcome.ok) {
				reached = false;
				stepError = `${outcome.step}: ${outcome.reason}`;
			}
			await page.waitForTimeout(state.settleMs || 600);
		}
		const seen = await page.evaluate(COLLECT, [PAYLOAD_TEXT_PROBE]);
		const errors = Array.from(new Set([...seen.errors, ...page.pageErrors]));
		return { target: state ? state.id : '(initial)', reached, stepError, ...seen, errors };
	} finally {
		await page.close();
	}
}

function writePage(tmpDir, name, html) {
	const pageFile = path.join(tmpDir, `${name}.html`);
	fs.writeFileSync(pageFile, html, 'utf8');
	return pageFile;
}

/**
 * The detector's own test: a page that writes the poisoned name straight into
 * `innerHTML` must be reported as both injected and executed.
 */
async function selfTest(browser, tmpDir) {
	const poisoned = JSON.stringify(poisonStrings({ name: 'Canary session' })).replace(/</g, '\\u003c');
	const html = `<!DOCTYPE html><html><body><div id="root"></div>
<script>window.__HARNESS_ERRORS__ = []; const d = ${poisoned}; document.getElementById('root').innerHTML = '<p>' + d.name + '</p>';</script>
</body></html>`;
	const pageFile = writePage(tmpDir, 'self-test', html);
	const result = await renderTarget({ browser, pageFile, viewport: { width: 400, height: 300 }, settleMs: 300, state: null });
	if (result.fired.length === 0 || result.injected.length === 0) {
		throw new Error(`detector self-test failed: a deliberate innerHTML sink was not flagged (fired=${result.fired.length}, injected=${result.injected.length})`);
	}
}

async function checkView({ browser, view, defaults, tmpDir }) {
	let bundlePath;
	let fixturePath;
	try {
		bundlePath = resolveInside(DIST_DIR, `${view.bundle}.js`, 'bundle', REPO_ROOT);
		fixturePath = resolveInside(path.join(SKILL_DIR, 'fixtures'), view.fixture, 'fixture', REPO_ROOT);
	} catch (error) {
		return { view: view.id, status: 'error', error: error.message, targets: [], poisoned: 0 };
	}
	if (!fs.existsSync(bundlePath)) {
		return { view: view.id, status: 'error', error: `bundle not built: ${path.relative(REPO_ROOT, bundlePath)} (run \`pnpm run compile\` in vscode-extension/)`, targets: [], poisoned: 0 };
	}

	const stats = { count: 0 };
	const fixture = poisonStrings(loadFixture(fixturePath, REPO_ROOT), stats);
	const extraGlobals = poisonStrings(view.globals || {}, stats);
	const states = poisonStates(view.states, stats);
	const html = buildPageHtml({
		globalName: view.global,
		fixture,
		theme: 'dark',
		bundlePath,
		repoRoot: REPO_ROOT,
		extraGlobals,
	});
	const pageFile = writePage(tmpDir, view.id, html);
	const viewport = view.viewport || defaults.viewport;
	const settleMs = view.settleMs || defaults.settleMs || 1200;

	const targets = [];
	for (const state of [null, ...states]) {
		targets.push(await renderTarget({ browser, pageFile, viewport, settleMs, state, stepTimeoutMs: view.stepTimeoutMs }));
	}
	return { view: view.id, status: 'ok', poisoned: stats.count, targets };
}

/** Turns per-target results into findings (fail) and notes (report only). */
function classify(report) {
	const findings = [];
	const notes = [];
	if (report.status === 'error') {
		findings.push(`did not render: ${report.error}`);
		return { findings, notes };
	}
	for (const t of report.targets) {
		const where = t.target === '(initial)' ? 'initial render' : `state "${t.target}"`;
		if (t.fired.length > 0) {
			findings.push(`${where}: injected script RAN (${t.fired.length} handler call(s))`);
		}
		if (t.injected.length > 0) {
			findings.push(`${where}: payload markup became DOM elements: ${t.injected.slice(0, 5).join('; ')}${t.injected.length > 5 ? ` (+${t.injected.length - 5} more)` : ''}`);
		}
		if (t.target === '(initial)' && !t.rendered) {
			findings.push(`${where}: #root is empty with poisoned data${t.errors.length ? ` (${String(t.errors[0]).split('\n')[0]})` : ''}`);
		}
		if (!t.reached) {
			notes.push(`${where}: not reached with poisoned data (${t.stepError}); checked what was on screen`);
		}
	}
	if (report.targets.every((t) => t.escaped === 0)) {
		notes.push('no payload text visible in any target: this view has no XSS coverage from its fixture');
	}
	return { findings, notes };
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const config = readConfig(SKILL_DIR);
	const views = selectViews(config, args.view);
	if (views.length === 0) {
		console.error(`❌ No views selected${args.view ? ` for --view ${args.view}` : ''}.`);
		process.exit(2);
	}

	const chromium = loadChromium();
	const browser = await chromium.launch({ headless: true });
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webview-xss-sentinel-'));
	let reports;
	try {
		await selfTest(browser, tmpDir);
		reports = await runPool(views, parseConcurrency(args.concurrency), (view) =>
			checkView({ browser, view, defaults: config.defaults, tmpDir }));
	} finally {
		await browser.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	const results = reports.map((report) => ({ ...report, ...classify(report) }));
	const failed = results.filter((r) => r.findings.length > 0);

	if (args.json) {
		console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
		process.exit(failed.length === 0 ? 0 : 1);
	}

	console.log('🛡️  Webview XSS sentinel (WV-01)\n');
	console.log('   detector self-test      ✅ a deliberate innerHTML sink is flagged\n');
	for (const r of results) {
		const mark = r.findings.length > 0 ? '❌' : '✅';
		const escaped = (r.targets || []).reduce((n, t) => n + t.escaped, 0);
		console.log(`   ${r.view.padEnd(22)} ${mark} ${r.poisoned} string(s) poisoned, ${(r.targets || []).length} target(s), payload shown escaped ${escaped}×`);
		for (const f of r.findings) {
			console.log(`   ${' '.repeat(22)}    ❌ ${f}`);
		}
		for (const n of r.notes) {
			console.log(`   ${' '.repeat(22)}    ⚠️  ${n}`);
		}
	}

	if (failed.length > 0) {
		console.error(`\n❌ ${failed.length} view(s) failed the XSS sentinel check. A string from a session log must be`);
		console.error('   rendered as text (textContent, or escaped before innerHTML), never parsed as markup.\n');
		process.exit(1);
	}
	console.log('\n✅ Every view rendered hostile strings as text.\n');
	process.exit(0);
}

if (require.main === module) {
	main().catch((error) => {
		console.error(`❌ ${error && error.message ? error.message : error}`);
		process.exit(2);
	});
}

module.exports = { PAYLOAD, PAYLOAD_TEXT_PROBE, MARKER_ATTR, poisonStrings, poisonStates, isStructuralString, classify };
