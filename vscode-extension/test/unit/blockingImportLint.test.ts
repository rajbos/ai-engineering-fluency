import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

// Pins the ESLint guard against blocking calls imported by name (#3007): a synchronous
// `tasklist` slipped onto the extension host through `import { execFileSync } from 'child_process'`,
// which the `no-restricted-properties` ratchet cannot see.
const requireFromHere = createRequire(__filename);

function findExtensionRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 10; i++) {
		if (fs.existsSync(path.join(dir, 'eslint.config.mjs'))) { return dir; }
		dir = path.dirname(dir);
	}
	throw new Error(`Could not locate vscode-extension/ from ${__dirname}`);
}

const EXTENSION_ROOT = findExtensionRoot();
const BLOCKING = 'This blocks the extension host';

async function blockingFindings(code: string, relPath: string): Promise<string[]> {
	const { ESLint } = requireFromHere('eslint');
	const eslint = new ESLint({ cwd: EXTENSION_ROOT });
	const [result] = await eslint.lintText(code, { filePath: path.join(EXTENSION_ROOT, relPath) });
	return result.messages
		.filter((m: { message: string }) => m.message.includes(BLOCKING))
		.map((m: { line: number; ruleId: string }) => `${m.line}:${m.ruleId}`);
}

test('lint: a blocking call imported by name is an error on the extension host', async () => {
	const code = [
		"import { execFile, execFileSync } from 'child_process';",
		"import { readFileSync as read } from 'node:fs';",
		"import { promises } from 'fs';",
		"import * as fs from 'fs';",
		'export const used = [execFile, execFileSync, read, promises, fs];',
		'',
	].join('\n');
	assert.deepEqual(await blockingFindings(code, 'src/blockingImportProbe.ts'), ['1:no-restricted-syntax', '2:no-restricted-syntax']);
	assert.deepEqual(await blockingFindings(code, '../src/blockingImportProbe.ts'), ['1:no-restricted-syntax', '2:no-restricted-syntax'], 'shared src/ too');
});

test('lint: tests, webviews and the CLI may import blocking calls by name', async () => {
	const code = "import { execFileSync } from 'child_process';\nexport const used = execFileSync;\n";
	assert.deepEqual(await blockingFindings(code, 'test/unit/blockingImportProbe.test.ts'), []);
	assert.deepEqual(await blockingFindings(code, 'src/webview/blockingImportProbe.ts'), []);
});
