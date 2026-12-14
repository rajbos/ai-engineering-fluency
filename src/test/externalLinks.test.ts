import test from 'node:test';
import * as assert from 'node:assert/strict';
import { ALLOWED_EXTERNAL_LINK_SCHEMES, isAllowedExternalUrl } from '../externalLinks';

// WV-04 (docs/SECURITY-TESTING.md): only http(s) URLs may leave a webview.

test('allowlist is exactly http and https', () => {
	assert.deepEqual([...ALLOWED_EXTERNAL_LINK_SCHEMES].sort(), ['http:', 'https:']);
	assert.ok(Object.isFrozen(ALLOWED_EXTERNAL_LINK_SCHEMES));
});

test('http and https URLs are allowed', () => {
	for (const url of [
		'https://github.com/rajbos/ai-engineering-fluency',
		'http://example.invalid/path?q=1&r=2',
		'HTTPS://EXAMPLE.INVALID/',
		'  https://example.invalid/  ',
	]) {
		assert.equal(isAllowedExternalUrl(url), true, url);
	}
});

test('file:, command:, script and OS-handler schemes are refused', () => {
	for (const url of [
		'file:///C:/Windows/System32/calc.exe',
		'file:///etc/passwd',
		'command:workbench.action.terminal.new',
		'command:aiEngineeringFluency.configureBackend?%5B%5D',
		'vscode://settings/editor',
		'vscode-insiders://settings',
		'javascript:alert(1)',
		'JavaScript:alert(1)',
		' javascript:alert(1)',
		'data:text/html,<script>alert(1)</script>',
		'ms-msdt:/id PCWDiagnostic',
		'ms-settings:privacy',
		'mailto:someone@example.invalid',
		'ftp://example.invalid/',
	]) {
		assert.equal(isAllowedExternalUrl(url), false, url);
	}
});

test('non-strings, empty, relative and unparsable input are refused', () => {
	for (const value of [undefined, null, 42, {}, ['https://example.invalid'], '', '   ', '/relative/path', '#anchor', 'not a url', 'https//missing-colon']) {
		assert.equal(isAllowedExternalUrl(value), false, JSON.stringify(value));
	}
});
