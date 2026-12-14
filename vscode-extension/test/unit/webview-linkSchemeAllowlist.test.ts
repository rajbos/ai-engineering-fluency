import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { markdownToHtml } from '../../src/webview/shared/formatUtils';
import { openAllowedExternalUrl } from '../../src/utils/webviewUtils';

// WV-04 (docs/SECURITY-TESTING.md): webview links reach the OS only for http(s) URLs.

describe('markdownToHtml link-scheme allowlist', () => {
	test('renders http and https links as anchors', () => {
		assert.equal(
			markdownToHtml('See [the docs](https://example.invalid/docs) now'),
			'See <a href="https://example.invalid/docs" target="_blank" rel="noopener noreferrer">the docs</a> now',
		);
		assert.match(markdownToHtml('[plain](http://example.invalid/)'), /<a href="http:\/\/example\.invalid\/"/);
	});

	test('keeps query strings escaped inside the href', () => {
		assert.equal(
			markdownToHtml('[q](https://example.invalid/?a=1&b=2)'),
			'<a href="https://example.invalid/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">q</a>',
		);
	});

	for (const url of [
		'file:///C:/Windows/System32/calc.exe',
		'command:workbench.action.terminal.new',
		'vscode://settings',
		'javascript:alert%281%29', // a literal ')' would end the markdown link early
		'data:text/html,x',
		'ms-msdt:/id',
		'/relative',
	]) {
		test(`renders ${url} as plain text with no anchor`, () => {
			const html = markdownToHtml(`Click [WV04_SENTINEL](${url}) here`);
			assert.equal(html, 'Click WV04_SENTINEL here');
			assert.doesNotMatch(html, /<a\b/);
			assert.doesNotMatch(html, /href/);
		});
	}

	test('handles a mix of allowed and refused links in one string', () => {
		const html = markdownToHtml('[ok](https://example.invalid/) and [bad](file:///etc/passwd)');
		assert.equal((html.match(/<a\b/g) ?? []).length, 1);
		assert.doesNotMatch(html, /file:/);
	});
});

describe('openAllowedExternalUrl (host side of the dashboard openExternal message)', () => {
	async function attempt(url: unknown): Promise<{ opened: string[]; warnings: string[]; result: boolean }> {
		const opened: string[] = [];
		const warnings: string[] = [];
		const result = await openAllowedExternalUrl(url, (m) => warnings.push(m), async (uri) => { opened.push(uri.toString()); return true; });
		return { opened, warnings, result };
	}

	test('opens an https URL', async () => {
		const { opened, warnings, result } = await attempt('https://example.invalid/team');
		assert.equal(result, true);
		assert.equal(opened.length, 1);
		assert.match(opened[0], /^https:\/\/example\.invalid\/team/);
		assert.deepEqual(warnings, []);
	});

	for (const url of ['file:///C:/Windows/System32/calc.exe', 'command:workbench.action.terminal.new', 'vscode://settings', 'ms-msdt:/id', 'javascript:alert(1)', undefined, 42, '']) {
		test(`refuses ${JSON.stringify(url)} without opening anything`, async () => {
			const { opened, warnings, result } = await attempt(url);
			assert.equal(result, false);
			assert.deepEqual(opened, []);
			assert.equal(warnings.length, 1);
		});
	}
});
