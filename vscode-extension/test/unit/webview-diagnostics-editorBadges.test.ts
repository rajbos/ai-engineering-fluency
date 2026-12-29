import test from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Editor badges are borderless and sit in columns wide enough that names such
// as "Mistral Vibe Desktop" never wrap onto a second line.
const webviewDir = join(__dirname, '../../../../src/webview/diagnostics');
const css = readFileSync(join(webviewDir, 'styles.css'), 'utf8');
const reportTab = readFileSync(join(webviewDir, 'reportTab.ts'), 'utf8');

test('diagnostics: editor badge variants have no border', () => {
	const rules = [...css.matchAll(/\.editor-badge[\w-]*\s*\{([^}]*)\}/g)];
	assert.ok(rules.length > 5);
	for (const [, body] of rules) {
		assert.doesNotMatch(body, /(^|[;\s])border\s*:/);
	}
});

test('diagnostics: editor badges do not wrap inside the Source / Editor columns', () => {
	assert.doesNotMatch(css, /\.(candidate-paths|session-folders)-table \.editor-badge/);
	assert.match(/\.editor-badge\s*\{([^}]*)\}/.exec(css)?.[1] ?? '', /white-space:\s*nowrap/);
});

test('diagnostics: Source and Editor columns are at least 230px wide', () => {
	for (const id of ['source', 'editor']) {
		const m = new RegExp(`id: "${id}"[\\s\\S]*?width: "(\\d+)px"`).exec(reportTab);
		assert.ok(m, `${id} column has a width`);
		assert.ok(Number(m[1]) >= 230);
	}
});
