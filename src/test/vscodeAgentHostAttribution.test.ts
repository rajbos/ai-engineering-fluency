import test from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import * as path from 'node:path';
import { copilotRuntimeHostFromWorkspaceYaml } from '../copilotCliStore';
import { CopilotCliAdapter } from '../adapters/copilotCliAdapter';
import { copilotRuntimeHost, copilotRuntimeHostSync, detectEditorSource, getEditorTypeFromPath, primeCopilotRuntimeHost, refineEditorLabelForInteractionModeSplit, refineEditorLabelForInteractionModeSplitAsync } from '../workspaceHelpers';

/** A synthetic Copilot home outside the OS temp folder, which the metadata readers refuse. */
function session(t: { after(fn: () => void): void }, clientName: string): { events: string; virtual: string; yaml: string } {
	const root = fs.mkdtempSync(path.join(__dirname, 'agent-host-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const copilot = path.join(root, '.copilot');
	const dir = path.join(copilot, 'session-state', 'synthetic');
	fs.mkdirSync(dir, { recursive: true });
	const yaml = path.join(dir, 'workspace.yaml');
	fs.writeFileSync(yaml, `id: synthetic\nclient_name: ${clientName}\n`);
	return { events: path.join(dir, 'events.jsonl'), virtual: path.join(copilot, 'session-store.db#synthetic'), yaml };
}

test('only the exact agent host marker names VS Code', () => {
	assert.equal(copilotRuntimeHostFromWorkspaceYaml('client_name: vscode-agent-host\n'), 'VS Code');
	for (const other of ['vscode', 'vscode-agent-host-worktree', 'VSCode-Agent-Host', 'github/cli', 'github/autopilot', 'constructor']) {
		assert.equal(copilotRuntimeHostFromWorkspaceYaml(`client_name: ${other}\n`), undefined, other);
	}
});

test('VS Code agent host sessions are labelled VS Code by every detector', async t => {
	const { events, virtual } = session(t, 'vscode-agent-host');
	assert.equal(getEditorTypeFromPath(events), 'Copilot CLI', 'nothing is claimed before the metadata is read');
	assert.equal(await primeCopilotRuntimeHost(events), 'VS Code');
	const adapter = new CopilotCliAdapter();
	for (const file of [events, virtual]) {
		assert.equal(copilotRuntimeHost(file), 'VS Code');
		assert.equal(getEditorTypeFromPath(file), 'VS Code');
		assert.equal(detectEditorSource(file), 'VS Code');
		assert.equal(adapter.getDisplayName(file), 'VS Code');
		assert.deepEqual(adapter.getSessionKinds(file), ['vscode']);
		assert.equal(refineEditorLabelForInteractionModeSplit(file, 'Copilot CLI'), 'VS Code');
		assert.equal(await refineEditorLabelForInteractionModeSplitAsync(file, 'Copilot CLI'), 'VS Code', 'the team server upload uses this one');
	}
	assert.equal(adapter.getDisplayNameForDiscoveredPath(events), 'VS Code');
});

test('a worker learns the VS Code origin from the host without reading metadata', t => {
	const { events } = session(t, 'vscode-agent-host');
	const worker = new CopilotCliAdapter();
	worker.noteSessionKinds(events, ['vscode']);
	assert.equal(worker.getDisplayNameForDiscoveredPath(events), 'VS Code');
	worker.noteSessionKinds(events, []);
	assert.equal(worker.getDisplayNameForDiscoveredPath(events), undefined);
});

test('the origin survives missing metadata and follows a changed client', async t => {
	const { events, yaml } = session(t, 'vscode-agent-host');
	assert.equal(copilotRuntimeHostSync(events), 'VS Code');
	fs.rmSync(yaml);
	assert.equal(await primeCopilotRuntimeHost(events), undefined);
	assert.equal(copilotRuntimeHostSync(events), 'VS Code');
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n');
	assert.equal(copilotRuntimeHostSync(events), 'JetBrains');
	fs.writeFileSync(yaml, 'client_name: github/cli\n');
	assert.equal(await primeCopilotRuntimeHost(events), null);
	assert.equal(getEditorTypeFromPath(events), 'Copilot CLI');
});
