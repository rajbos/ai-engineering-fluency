/// <reference path="../../src/types/jsdom.d.ts" />
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { createPeriodSelector } from '../../src/webview/shared/periodSelector';

// Regression: the Chart view's toggle buttons and the shared time-window <select> fell back to
// the browser's default control font (Arial), whose vertical metrics differ from the page font
// the "Metric:" / "Split:" / "Time window:" labels use. In equally centred boxes that left the
// button text ~1.5px above the labels. Both controls must inherit the page font.
const webviewDir = join(__dirname, '../../../../src/webview');

test('chart: .toggle buttons inherit the page font', () => {
	const css = readFileSync(join(webviewDir, 'chart', 'styles.css'), 'utf8');
	const rule = /(?:^|\n)\.toggle\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
	assert.match(rule, /font-family:\s*inherit/);
});

test('period selector: the <select> inherits the page font', () => {
	const dom = new JSDOM('<!DOCTYPE html><body></body>');
	const g = globalThis as Record<string, unknown>;
	const saved = { document: g.document, HTMLElement: g.HTMLElement };
	g.document = dom.window.document;
	g.HTMLElement = dom.window.HTMLElement;
	try {
		const { wrapper } = createPeriodSelector({ selected: 'last30', onChange: () => {} });
		const select = wrapper.querySelector('select');
		assert.ok(select, 'period selector renders a <select>');
		assert.equal(select.style.fontFamily, 'inherit');
	} finally {
		g.document = saved.document;
		g.HTMLElement = saved.HTMLElement;
	}
});
