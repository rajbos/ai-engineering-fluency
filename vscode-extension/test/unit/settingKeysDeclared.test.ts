/**
 * Every `aiEngineeringFluency.*` setting the extension reads must be a contributed setting.
 * A read of an undeclared key silently returns its code default: users cannot see the
 * setting, and a declared setting under another name does nothing (the Windsurf toggle
 * was once declared as `copilotTokenTracker.windsurf.enabled` but read as
 * `aiEngineeringFluency.windsurf.enabled`).
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Tests run from out/vscode-extension/test/unit; walk up to the package root.
function findPackageRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 8; i++) {
		if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'src', 'extension.ts'))) {
			return dir;
		}
		dir = path.dirname(dir);
	}
	throw new Error('vscode-extension root not found');
}

function listTsFiles(dir: string): string[] {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) { return listTsFiles(full); }
		return entry.name.endsWith('.ts') ? [full] : [];
	});
}

const NAMESPACE = 'aiEngineeringFluency';
// getConfiguration('aiEngineeringFluency').get<T>('key' ...) / .inspect('key')
const CHAINED_READ = /getConfiguration\(\s*['"]aiEngineeringFluency['"]\s*\)\s*\.(?:get|inspect)(?:<[^>()]*>)?\(\s*['"]([\w.]+)['"]/g;
// config.get('key'), cfg.inspect('key'), readUserLevelSetting(config, 'key', ...) in files that
// obtain the aiEngineeringFluency configuration.
const VARIABLE_READ = /(?:\b(?:config|cfg|configuration)\.(?:get|inspect)(?:<[^>()]*>)?\(|readUserLevelSetting(?:<[^>()]*>)?\(\s*\w+\s*,)\s*['"]([\w.]+)['"]/g;

test('every aiEngineeringFluency setting read in src/ is contributed in package.json', () => {
	const root = findPackageRoot();
	const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
	const declared = new Set(Object.keys(pkg.contributes.configuration.properties));

	const reads: { key: string; file: string }[] = [];
	for (const file of listTsFiles(path.join(root, 'src'))) {
		const source = fs.readFileSync(file, 'utf8');
		const rel = path.relative(root, file);
		for (const match of source.matchAll(CHAINED_READ)) {
			reads.push({ key: `${NAMESPACE}.${match[1]}`, file: rel });
		}
		if (/getConfiguration\(\s*['"]aiEngineeringFluency['"]\s*\)/.test(source)) {
			for (const match of source.matchAll(VARIABLE_READ)) {
				reads.push({ key: `${NAMESPACE}.${match[1]}`, file: rel });
			}
		}
	}

	assert.ok(reads.length >= 20, `expected to find the extension's setting reads, found ${reads.length}`);
	assert.ok(reads.some((r) => r.key === 'aiEngineeringFluency.windsurf.enabled'), 'the Windsurf toggle read should be found');
	const undeclared = reads.filter((r) => !declared.has(r.key)).map((r) => `${r.key} (${r.file})`);
	assert.deepEqual(undeclared, []);
});

test('no setting is contributed under the retired copilotTokenTracker namespace', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(findPackageRoot(), 'package.json'), 'utf8'));
	const legacy = Object.keys(pkg.contributes.configuration.properties).filter((k) => k.startsWith('copilotTokenTracker.'));
	assert.deepEqual(legacy, []);
});
