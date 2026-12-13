/**
 * WV-03 (docs/SECURITY-TESTING.md): every webview page on every host carries a
 * nonce-based Content-Security-Policy.
 *
 * The VS Code extension, the desktop app, the Visual Studio extension and the
 * JetBrains plugin each build their own HTML around the same webview bundles. This
 * static check reads each host's HTML-building source and asserts that:
 *   - every HTML document a file builds (`<!DOCTYPE html>`) declares a CSP;
 *   - every CSP uses `default-src 'none'`;
 *   - every `script-src` allows scripts only by nonce (plus a host's own bundle
 *     origin), never `'unsafe-inline'`, `'unsafe-eval'`, a wildcard or a scheme;
 *   - every `<script>` tag carries a `nonce` attribute.
 *
 * Files are discovered, not listed, so a new panel or host template is checked
 * without anyone remembering to add it here. The per-host unit tests
 * (ThemedHtmlBuilderCspTests.cs, WebviewResourcesCspTest.kt) assert the same on the
 * rendered HTML; this test is the cross-host net that runs on every PR.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

// out/vscode-extension/test/unit -> repository root
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

interface HostTree { host: string; dir: string; ext: string }

const HOST_TREES: HostTree[] = [
	{ host: 'VS Code', dir: 'vscode-extension/src', ext: '.ts' },
	{ host: 'desktop', dir: 'desktop/src', ext: '.ts' },
	{ host: 'Visual Studio', dir: 'visualstudio-extension/src/AIEngineeringFluency', ext: '.cs' },
	{ host: 'JetBrains', dir: 'jetbrains-plugin/src/main', ext: '.kt' },
];

/** Shared CSP helper: its policy is used by most VS Code panels via buildCspMeta(). */
const VSCODE_CSP_HELPER = 'vscode-extension/src/utils/webviewUtils.ts';

function walk(dir: string, ext: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === 'test' || entry.name === 'node_modules' || entry.name === 'bin' || entry.name === 'obj') { continue; }
			out.push(...walk(full, ext));
		} else if (entry.name.endsWith(ext)) {
			out.push(full);
		}
	}
	return out;
}

/** Source lines with doc/line comments dropped, so prose about `<script>` is not checked. */
function codeLines(source: string): string[] {
	return source.split(/\r?\n/).filter(line => {
		const t = line.trim();
		return !(t.startsWith('*') || t.startsWith('//') || t.startsWith('/*'));
	});
}

function rel(file: string): string {
	return path.relative(REPO_ROOT, file).split(path.sep).join('/');
}

interface Template { host: string; file: string; code: string }

function discoverTemplates(): Template[] {
	const templates: Template[] = [];
	for (const tree of HOST_TREES) {
		for (const file of walk(path.join(REPO_ROOT, tree.dir), tree.ext)) {
			const code = codeLines(fs.readFileSync(file, 'utf8')).join('\n');
			if (/<!DOCTYPE html/i.test(code)) {
				templates.push({ host: tree.host, file: rel(file), code });
			}
		}
	}
	return templates;
}

const templates = discoverTemplates();

function scriptSrcDirectives(code: string): string[] {
	return [...code.matchAll(/script-src\s[^;"]*/g)].map(m => m[0]);
}

/** A script-src that allows only nonce-tagged scripts, plus a host's own bundle origin. */
function assertNonceOnlyScriptSrc(directive: string, where: string): void {
	assert.match(directive, /'nonce-/, `${where}: script-src must use a nonce: ${directive}`);
	for (const forbidden of [`'unsafe-inline'`, `'unsafe-eval'`, `'strict-dynamic'`]) {
		assert.ok(!directive.includes(forbidden), `${where}: script-src must not allow ${forbidden}: ${directive}`);
	}
	const sources = directive.replace(/^script-src\s+/, '').trim().split(/\s+/);
	for (const source of sources) {
		assert.ok(!/^(\*|https?:|data:|blob:|file:)$/.test(source), `${where}: script-src must not allow the whole ${source} scheme: ${directive}`);
	}
}

test('every host has at least one discovered webview template', () => {
	for (const tree of HOST_TREES) {
		assert.ok(templates.some(t => t.host === tree.host), `no HTML template found for ${tree.host} under ${tree.dir}`);
	}
});

test('every HTML document a host builds declares a Content-Security-Policy', () => {
	for (const t of templates) {
		const documents = (t.code.match(/<!DOCTYPE html/gi) ?? []).length;
		const inlineCsps = (t.code.match(/http-equiv=\\?"{0,2}Content-Security-Policy/g) ?? []).length;
		const helperCsps = (t.code.match(/\$\{buildCspMeta\(/g) ?? []).length;
		assert.equal(inlineCsps + helperCsps, documents, `${t.file}: ${documents} HTML document(s) but ${inlineCsps + helperCsps} CSP meta tag(s)`);
	}
});

test('every CSP uses default-src \'none\'', () => {
	for (const t of templates) {
		// A policy may be inlined in the meta tag or built in a variable first, so count
		// policies (each starts with default-src) against inline CSP meta tags.
		const inlineCsps = (t.code.match(/http-equiv=\\?"{0,2}Content-Security-Policy/g) ?? []).length;
		const defaultNone = (t.code.match(/default-src 'none'/g) ?? []).length;
		const anyDefault = (t.code.match(/default-src/g) ?? []).length;
		assert.equal(anyDefault, defaultNone, `${t.file}: every default-src must be 'none'`);
		assert.ok(defaultNone >= inlineCsps, `${t.file}: ${inlineCsps} CSP meta tag(s) but only ${defaultNone} default-src 'none'`);
	}
	const helper = fs.readFileSync(path.join(REPO_ROOT, VSCODE_CSP_HELPER), 'utf8');
	assert.match(helper, /`default-src 'none'`/, `${VSCODE_CSP_HELPER}: buildCspMeta must start from default-src 'none'`);
});

test('every script-src allows scripts only by nonce', () => {
	let checked = 0;
	for (const t of templates) {
		for (const directive of scriptSrcDirectives(t.code)) {
			assertNonceOnlyScriptSrc(directive, t.file);
			checked++;
		}
	}
	const helper = codeLines(fs.readFileSync(path.join(REPO_ROOT, VSCODE_CSP_HELPER), 'utf8')).join('\n');
	const helperDirectives = scriptSrcDirectives(helper);
	assert.ok(helperDirectives.length > 0, `${VSCODE_CSP_HELPER}: buildCspMeta has no script-src`);
	for (const directive of helperDirectives) {
		assertNonceOnlyScriptSrc(directive, VSCODE_CSP_HELPER);
	}
	assert.ok(checked >= 4, `expected script-src directives on every host, found ${checked}`);
});

test('every <script> tag in a host template carries a nonce', () => {
	for (const t of templates) {
		for (const tag of t.code.match(/<script\b[^>]*>/gi) ?? []) {
			assert.match(tag, /\bnonce=/, `${t.file}: <script> without a nonce: ${tag}`);
		}
	}
});

test('the checks reject the weak policies they exist to catch', () => {
	assert.throws(() => assertNonceOnlyScriptSrc(`script-src 'unsafe-inline'`, 'probe'));
	assert.throws(() => assertNonceOnlyScriptSrc(`script-src 'nonce-abc' 'unsafe-inline'`, 'probe'));
	assert.throws(() => assertNonceOnlyScriptSrc(`script-src 'nonce-abc' https:`, 'probe'));
	assert.throws(() => assertNonceOnlyScriptSrc(`script-src https://copilot-tracker.local`, 'probe'));
	assert.doesNotThrow(() => assertNonceOnlyScriptSrc(`script-src 'nonce-\${nonce}' app://static`, 'probe'));
});
