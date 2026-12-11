import test from 'node:test';
import * as assert from 'node:assert/strict';

import { COPILOT_PRODUCT, getEditorProduct, getModelFamily, getWrappedEditorName, groupRepositories } from '../wrappedGroups';
import { getRepoDisplayName } from '../workspaceHelpers';

test('getModelFamily: drops versions, dates and serving modes but keeps the line and tier', () => {
	const cases: Array<[string, string]> = [
		['claude-opus-4.5', 'Claude Opus'],
		['claude-opus-4.6-fast', 'Claude Opus'],
		['claude-opus-4.6-(fast-mode)-(preview)', 'Claude Opus'],
		['claude-sonnet-4-6', 'Claude Sonnet'],
		['claude-haiku-4-5-20251001', 'Claude Haiku'],
		['claude-sonnet-5.5', 'Claude Sonnet'],
		['gpt-5.1-codex-mini', 'GPT Codex Mini'],
		['gpt-5.3-codex', 'GPT Codex'],
		['gpt-4o', 'GPT'],
		['gpt-4.1-mini', 'GPT Mini'],
		['o3-mini', 'OpenAI o-series Mini'],
		['gemini-2.5-flash-lite', 'Gemini Flash Lite'],
		['gemini-3-pro-preview', 'Gemini Pro'],
		['mistral-large-2512', 'Mistral Large'],
		['ministral-8b-2410', 'Ministral'],
		['deepseek-v4-flash-free', 'DeepSeek Flash'],
		['kimi-k2.7-code', 'Kimi Code'],
		['qwen2.5', 'Qwen'],
		['mai-code-1.1-flash', 'MAI Code Flash'],
	];
	for (const [model, family] of cases) { assert.equal(getModelFamily(model), family, model); }
});

test('getModelFamily: prefixed ids resolve to the same family as the plain id', () => {
	assert.equal(getModelFamily('copilot/claude-opus-4.5'), 'Claude Opus');
	assert.equal(getModelFamily('customendpoint/Mistral/mistral-medium-latest'), 'Mistral Medium');
	assert.equal(getModelFamily('0b5c6a7e-1234-4abc-9def-0123456789ab/claude-sonnet-4.5'), 'Claude Sonnet');
});

test('getModelFamily: routers keep their own name', () => {
	assert.equal(getModelFamily('auto'), 'Auto');
	assert.equal(getModelFamily('hydrafusion'), 'Copilot Fusion');
});

test('getEditorProduct: every Copilot surface is GitHub Copilot', () => {
	for (const editor of ['VS Code', 'VS Code Insiders', 'Copilot CLI', 'Copilot CLI (App)', 'JetBrains', 'Visual Studio', 'Eclipse', 'SSMS']) {
		assert.equal(getEditorProduct(editor), COPILOT_PRODUCT, editor);
	}
});

test('getEditorProduct: other tools group by product, or stand on their own', () => {
	assert.equal(getEditorProduct('Claude Code'), 'Claude');
	assert.equal(getEditorProduct('Claude Desktop Cowork'), 'Claude');
	assert.equal(getEditorProduct('Codex CLI'), 'OpenAI Codex');
	assert.equal(getEditorProduct('Kiro CLI'), 'Kiro');
	assert.equal(getEditorProduct('Cursor'), 'Cursor');
	assert.equal(getEditorProduct('Gemini CLI'), 'Gemini CLI');
});

test('getWrappedEditorName: shortens the Copilot app label and keeps the rest', () => {
	assert.equal(getWrappedEditorName('Copilot CLI (App)'), 'Copilot App');
	assert.equal(getWrappedEditorName('Copilot CLI'), 'Copilot CLI');
	assert.equal(getWrappedEditorName('constructor'), 'constructor');
});

test('groupRepositories: merges remote spellings, case and a bare name into its one owner/name', () => {
	const grouped = groupRepositories({
		'https://github.com/rajbos/ai-engineering-fluency.git': 100,
		'git@github.com:RajBos/AI-Engineering-Fluency.git': 10,
		'ai-engineering-fluency': 50,
		'https://github.com/acme/tools': 5,
		'https://github.com/other/tools': 7,
		'tools': 3,
		'scratch': 2,
	}, getRepoDisplayName);
	assert.deepEqual(grouped, {
		'rajbos/ai-engineering-fluency': 160,
		'acme/tools': 5,
		'other/tools': 7,
		'tools': 3,
		'scratch': 2,
	}, 'an ambiguous bare name and one with no match stay on their own');
});
