import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getNavButtons } from '../../src/webview/shared/buttonConfig';

// Tests run from out/vscode-extension/test/unit, so resolve sources from the extension folder.
const WEBVIEW_DIR = path.join(process.cwd(), 'src', 'webview');
const read = (...parts: string[]): string => fs.readFileSync(path.join(WEBVIEW_DIR, ...parts), 'utf8');

test('the shared navigation row includes Wrapped, whether or not a team server is configured', () => {
	for (const backendConfigured of [true, false]) {
		assert.ok(getNavButtons('btn-chart', backendConfigured).some(button => button.id === 'btn-wrapped'));
	}
});

test('Wrapped is the last button of the shared navigation row, with or without the Team Dashboard', () => {
	for (const backendConfigured of [true, false]) {
		assert.equal(getNavButtons(null, backendConfigured).at(-1)?.id, 'btn-wrapped');
	}
});

test('every button of the shared navigation row has a click handler in wireNavButtons', () => {
	const wiring = read('shared', 'navButtons.ts');
	for (const { id } of getNavButtons(null, true)) {
		assert.ok(wiring.includes(`getElementById('${id}')?.addEventListener('click'`), `${id} is rendered but not wired`);
	}
});

test('every view that renders the shared navigation row wires it with wireNavButtons', () => {
	const views = fs.readdirSync(WEBVIEW_DIR).filter(view => view !== 'shared' && fs.existsSync(path.join(WEBVIEW_DIR, view, 'main.ts')));
	const withRow = views.filter(view => /\b(getNavButtons|navButtonsHtml)\(/.test(read(view, 'main.ts')));
	assert.ok(withRow.length >= 10, `expected the views with a navigation row, found: ${withRow.join(', ')}`);
	for (const view of withRow) {
		assert.match(read(view, 'main.ts'), /\bwireNavButtons\(vscode\b/, `${view} renders the navigation row but does not wire it`);
	}
});
