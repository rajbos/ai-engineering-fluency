import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { CLI_LOCALE_BUNDLES, createTranslator, resolvedLocale } from '../l10n';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

test('the CLI binds every shipped package.nls.<locale>.json bundle', () => {
	const shipped = fs.readdirSync(path.join(REPO_ROOT, 'vscode-extension'))
		.map(f => /^package\.nls\.(.+)\.json$/.exec(f)?.[1]?.toLowerCase())
		.filter((id): id is string => !!id)
		.sort();
	assert.deepEqual(Object.keys(CLI_LOCALE_BUNDLES).sort(), shipped);
});

test('the CLI translator resolves real shipped strings', () => {
	const key = 'insight.missingInstructions.title';
	const bundle = (file: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vscode-extension', file), 'utf8'));
	assert.equal(createTranslator('en')(key), bundle('package.nls.json')[key]);
	assert.equal(createTranslator('zh-CN')(key), bundle('package.nls.zh-cn.json')[key] ?? bundle('package.nls.json')[key]);
	assert.equal(resolvedLocale('zh-CN'), 'zh-cn');
	assert.equal(resolvedLocale('fr-FR'), 'en');
});

test('the serve command strings resolve in English and zh-cn, with placeholders filled', () => {
	const bundle = (file: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vscode-extension', file), 'utf8'));
	const en = bundle('package.nls.json');
	const zh = bundle('package.nls.zh-cn.json');
	const keys = [
		'serve.banner.listening',
		'serve.banner.token',
		'serve.banner.endpoints',
		'serve.banner.docs',
		'serve.hostRefused',
		'serve.remoteWarning',
	];
	for (const key of keys) {
		assert.ok(en[key], `missing English string for ${key}`);
		assert.ok(zh[key], `missing zh-cn translation for ${key}`);
		assert.equal(createTranslator('en')(key), en[key]);
		assert.equal(createTranslator('zh-CN')(key), zh[key]);
	}
	assert.equal(
		createTranslator('en')('serve.banner.listening', 'http://127.0.0.1:4770'),
		en['serve.banner.listening'].replace('{0}', 'http://127.0.0.1:4770'),
	);
	assert.equal(
		createTranslator('zh-CN')('serve.hostRefused', '0.0.0.0'),
		zh['serve.hostRefused'].replaceAll('{0}', '0.0.0.0'),
	);
	// The startup banner lists the served endpoints; keep it in step with the server's routes.
	for (const endpoint of ['/health', '/stats', '/usage', '/fluency', '/environmental', '/work-items', '/chart', '/usage-analysis', '/sessions/recent', '/events', '/refresh']) {
		assert.ok(en['serve.banner.endpoints'].includes(endpoint), `banner is missing ${endpoint}`);
		assert.ok(zh['serve.banner.endpoints'].includes(endpoint), `zh-cn banner is missing ${endpoint}`);
	}
});

test('CLI production code imports no VS Code extension source', () => {
	const offenders: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== 'test') { walk(full); }
			} else if (entry.name.endsWith('.ts')) {
				const text = fs.readFileSync(full, 'utf8');
				if (/from\s+['"][^'"]*vscode-extension\/src\//.test(text)) { offenders.push(path.relative(REPO_ROOT, full)); }
			}
		}
	};
	walk(path.join(REPO_ROOT, 'cli', 'src'));
	assert.deepEqual(offenders, []);
});
