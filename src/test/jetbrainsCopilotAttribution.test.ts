import test from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import * as path from 'node:path';
import { isJetBrainsCopilotWorkspaceYaml } from '../copilotCliStore';
import { CopilotCliAdapter } from '../adapters/copilotCliAdapter';
import { detectEditorSource, getEditorTypeFromPath, isJetBrainsCopilotSessionFile, withoutEditorVariantReads } from '../workspaceHelpers';

test('JetBrains runtime origin requires one exact top-level client marker', () => {
	for (const marker of ['copilot-intellij', 'air-plugin:idea']) {
		for (const value of [marker, `'${marker}'`, `"${marker}"`]) {
			assert.equal(isJetBrainsCopilotWorkspaceYaml(`id: synthetic\r\nclient_name: ${value}\r\n`), true);
		}
	}
	for (const yaml of [
		'', 'client_name:\n', 'producer: copilot-agent\n', 'hostType: github\n',
		'client_name: copilot-cli\n', 'client_name: github/autopilot\n',
		'client_name: air-plugin:pycharm\n', 'client_name: copilot-intellij-other\n',
		'client_name: "copilot-intellij\n', 'client_name: [copilot-intellij]\n',
		'metadata:\n  client_name: copilot-intellij\n',
		'client_name: copilot-intellij\nclient_name: unrelated\n',
		'client_name: copilot-intellij\nclient_name: copilot-intellij\n',
	]) {
		assert.equal(isJetBrainsCopilotWorkspaceYaml(yaml), false, yaml);
	}
});

test('unavailable client metadata falls back with sanitized diagnostics and no startup I/O', t => {
	const file = path.join('synthetic', '.copilot', 'session-state', '11111111-1111-4111-8111-111111111111', 'events.jsonl');
	const warnings: string[] = [];
	let opens = 0;
	t.mock.method(fs, 'openSync', () => {
		opens++;
		throw Object.assign(new Error('private path or content'), { code: 'EBUSY' });
	});
	const warn = (message: string) => { warnings.push(message); };
	assert.equal(withoutEditorVariantReads(() => isJetBrainsCopilotSessionFile(file, warn)), false);
	assert.equal(opens, 0);
	assert.equal(isJetBrainsCopilotSessionFile(file, warn), false);
	assert.equal(opens, 1);
	assert.deepEqual(warnings, ['[workspaceHelpers] Unable to read Copilot client metadata (EBUSY).']);
});

test('both runtime origins use the existing Copilot adapter and shared JetBrains labels', async t => {
	const home = fs.mkdtempSync(path.join(__dirname, 'jetbrains-origin-'));
	const savedHome = process.env.HOME;
	const savedProfile = process.env.USERPROFILE;
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		if (savedHome === undefined) { delete process.env.HOME; } else { process.env.HOME = savedHome; }
		if (savedProfile === undefined) { delete process.env.USERPROFILE; } else { process.env.USERPROFILE = savedProfile; }
		fs.rmSync(home, { recursive: true, force: true });
	});
	const adapter = new CopilotCliAdapter();
	const files: string[] = [];
	for (const [index, marker] of ['copilot-intellij', 'air-plugin:idea', 'unrelated'].entries()) {
		const id = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
		const file = path.join(home, '.copilot', 'session-state', id, 'events.jsonl');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '{"type":"user.message","data":{"content":"Synthetic prompt"}}\n');
		fs.writeFileSync(path.join(path.dirname(file), 'workspace.yaml'), `client_name: ${marker}\n`);
		files.push(file);
		const expected = marker === 'unrelated' ? 'Copilot CLI' : 'JetBrains';
		for (const source of [file, path.join(home, '.copilot', `session-store.db#${id}`)]) {
			assert.equal(adapter.handles(source), source !== file, 'event logs keep the fallback parser; virtual DB paths keep the adapter');
			assert.equal(adapter.getDisplayName(source), expected);
			assert.equal(getEditorTypeFromPath(source), expected);
			assert.equal(detectEditorSource(source), expected);
		}
		assert.equal(adapter.getDisplayNameForDiscoveredPath(file), marker === 'unrelated' ? undefined : expected);
	}
	const discovered = await adapter.discover(() => { /* Synthetic discovery only. */ });
	assert.deepEqual([...discovered.sessionFiles].sort(), [...files].sort(), 'one existing runtime file per conversation');

	const yaml = path.join(path.dirname(files[0]), 'workspace.yaml');
	assert.equal(withoutEditorVariantReads(() => isJetBrainsCopilotSessionFile(files[0])), false, 'startup does not read metadata');
	fs.rmSync(yaml);
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), false);
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n');
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), true, 'missing metadata is not negatively cached');
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n' + 'x'.repeat(64 * 1024));
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), false, 'oversized metadata is refused');
	const unrelated = path.join(home, 'other-tool', 'events.jsonl');
	fs.mkdirSync(path.dirname(unrelated));
	fs.writeFileSync(path.join(path.dirname(unrelated), 'workspace.yaml'), 'client_name: copilot-intellij\n');
	assert.equal(isJetBrainsCopilotSessionFile(unrelated), false, 'a marker does not claim another tool');
	assert.equal(isJetBrainsCopilotSessionFile(path.join(home, '.copilot', 'session-store.db#../other')), false, 'virtual IDs cannot escape session-state');
});
