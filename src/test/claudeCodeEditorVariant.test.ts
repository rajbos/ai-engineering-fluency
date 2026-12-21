import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { detectClaudeCodeEditorVariant, CLAUDE_CODE_VSCODE_LABEL } from '../workspaceHelpers';

// Each case writes its own session file: the detector caches definitive answers per path.
function withSessionFile(content: string, fn: (filePath: string) => void): void {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-variant-'));
	const filePath = path.join(dir, 'session.jsonl');
	fs.writeFileSync(filePath, content, 'utf8');
	try { fn(filePath); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const cases: Array<[string, string]> = [
	['claude-desktop', 'Claude Desktop'],
	['cli', 'Claude Code CLI'],
	['claude-vscode', CLAUDE_CODE_VSCODE_LABEL],
	['sdk-ts', 'Claude Code'],
];

for (const [entrypoint, expected] of cases) {
	test(`detectClaudeCodeEditorVariant: entrypoint "${entrypoint}" maps to "${expected}"`, () => {
		withSessionFile(`${JSON.stringify({ type: 'user', entrypoint })}\n`, filePath => {
			assert.equal(detectClaudeCodeEditorVariant(filePath), expected);
		});
	});
}

test('detectClaudeCodeEditorVariant: skips blank and unparseable lines before the entrypoint', () => {
	const head = ['', '{"type":"summary"', '   ', JSON.stringify({ entrypoint: 'cli' })].join('\n');
	withSessionFile(head, filePath => {
		assert.equal(detectClaudeCodeEditorVariant(filePath), 'Claude Code CLI');
	});
});

test('detectClaudeCodeEditorVariant: non-object JSON lines and empty entrypoints are ignored', () => {
	const head = ['null', '42', '"text"', JSON.stringify({ entrypoint: '' }), JSON.stringify({ entrypoint: 'claude-desktop' })].join('\n');
	withSessionFile(head, filePath => {
		assert.equal(detectClaudeCodeEditorVariant(filePath), 'Claude Desktop');
	});
});

test('detectClaudeCodeEditorVariant: falls back to "Claude Code" when no entrypoint is recorded', () => {
	withSessionFile(`${JSON.stringify({ type: 'user' })}\n`, filePath => {
		assert.equal(detectClaudeCodeEditorVariant(filePath), 'Claude Code');
	});
});

test('detectClaudeCodeEditorVariant: falls back to "Claude Code" for a missing file', () => {
	assert.equal(detectClaudeCodeEditorVariant(path.join(os.tmpdir(), 'does-not-exist-claude-variant.jsonl')), 'Claude Code');
});
