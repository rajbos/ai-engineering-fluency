import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getNavButtons } from '../../src/webview/shared/buttonConfig';

// Tests run from out/vscode-extension/test/unit, so resolve sources from the extension folder.
const WEBVIEW_DIR = path.join(process.cwd(), 'src', 'webview');
const read = (...parts: string[]): string => fs.readFileSync(path.join(WEBVIEW_DIR, ...parts), 'utf8');

const DECEMBER = new Date(2026, 11, 15);

test('the shared navigation row includes Wrapped in season, whether or not a team server is configured', () => {
	for (const backendConfigured of [true, false]) {
		assert.ok(getNavButtons('btn-chart', backendConfigured, DECEMBER).some(button => button.id === 'btn-wrapped'));
	}
});

test('Wrapped is the last button of the shared navigation row, with or without the Team Dashboard', () => {
	for (const backendConfigured of [true, false]) {
		assert.equal(getNavButtons(null, backendConfigured, DECEMBER).at(-1)?.id, 'btn-wrapped');
	}
});

test('the Wrapped button stays through January 31, then goes until December 1', () => {
	const shown = (now: Date): boolean => getNavButtons(null, false, now).some(button => button.id === 'btn-wrapped');
	assert.equal(shown(new Date(2027, 0, 31, 23, 59, 59)), true);
	assert.equal(shown(new Date(2027, 1, 1, 0, 0, 0)), false);
	assert.equal(shown(new Date(2027, 10, 30, 23, 59, 59)), false);
	assert.equal(shown(new Date(2027, 11, 1, 0, 0, 0)), true);
});

test('out of season the rest of the navigation row is unchanged', () => {
	const ids = (now: Date): string[] => getNavButtons(null, true, now).map(button => button.id);
	assert.deepEqual(ids(new Date(2027, 5, 15)), ids(DECEMBER).filter(id => id !== 'btn-wrapped'));
});

test('every button of the shared navigation row has a click handler in wireNavButtons', () => {
	const wiring = read('shared', 'navButtons.ts');
	for (const { id } of getNavButtons(null, true, DECEMBER)) {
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
