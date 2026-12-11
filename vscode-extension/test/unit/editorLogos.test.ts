import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { EDITOR_LOGOS, editorLogoHtml, hasEditorLogo } from '../../src/webview/shared/editorLogos';
import { buildToolboxCardHtml } from '../../src/webview/maturity/toolboxCard';
import { EDITOR_ICON_MAP } from '../../../src/editorIcons';

const imgSrcs = (html: string): string[] => [...html.matchAll(/<img [^>]*src="([^"]+)"/g)].map(m => m[1]);

describe('editorLogoHtml', () => {
	test('renders the official logo for a known editor, no emoji', () => {
		const html = editorLogoHtml('Cursor');
		assert.deepEqual(imgSrcs(html), [EDITOR_LOGOS['Cursor'].light]);
		assert.ok(!html.includes(EDITOR_ICON_MAP['Cursor']));
		assert.match(html, /class="editor-logo-wrap"/);
	});

	test('renders both variants for a flat logo so CSS can follow the theme', () => {
		const logo = EDITOR_LOGOS['Copilot CLI'];
		const html = editorLogoHtml('Copilot CLI');
		assert.match(html, /class="editor-logo editor-logo-light" src="[^"]+"/);
		assert.match(html, /class="editor-logo editor-logo-dark" src="[^"]+"/);
		assert.deepEqual(imgSrcs(html), [logo.light, logo.dark]);
	});

	test('pins one variant when a theme is given', () => {
		const logo = EDITOR_LOGOS['Copilot CLI'];
		assert.deepEqual(imgSrcs(editorLogoHtml('Copilot CLI', '', 'dark')), [logo.dark]);
		assert.deepEqual(imgSrcs(editorLogoHtml('Copilot CLI', '', 'light')), [logo.light]);
		// A logo without a dark variant is used as-is on dark backgrounds.
		assert.deepEqual(imgSrcs(editorLogoHtml('Cursor', '', 'dark')), [EDITOR_LOGOS['Cursor'].light]);
	});

	test('falls back to the escaped emoji for an editor without a logo', () => {
		assert.equal(hasEditorLogo('VS Code Exploration'), false);
		const html = editorLogoHtml('VS Code Exploration');
		assert.ok(!html.includes('<img'));
		assert.ok(html.includes(EDITOR_ICON_MAP['VS Code Exploration']));
		assert.match(html, /editor-logo-emoji/);
		assert.ok(!editorLogoHtml('<b>x</b>', '"><script>').includes('<script>'), 'class names are escaped');
	});

	test('maps both the Copilot App label and its pre-rename spelling to the Copilot logo', () => {
		assert.equal(hasEditorLogo('Copilot App'), true);
		assert.deepEqual(EDITOR_LOGOS['Copilot App'], EDITOR_LOGOS['Copilot CLI (App)']);
	});
});

describe('toolbox card editor pills', () => {
	test('show the logo, both variants so the card follows the theme, instead of the emoji', () => {
		const html = buildToolboxCardHtml({
			period: 'last30', sessions: 2, interactions: 3, tokens: 10,
			editors: [{ name: 'Copilot CLI', sessions: 2 }],
		});
		assert.deepEqual(imgSrcs(html), [EDITOR_LOGOS['Copilot CLI'].light, EDITOR_LOGOS['Copilot CLI'].dark!]);
		assert.doesNotMatch(html, /<div class="toolbox-pill"><span>/, 'the emoji span is replaced by the logo');
	});
});
