import test from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { copilotRuntimeHostFromWorkspaceYaml } from '../copilotCliStore';
import { CopilotCliAdapter } from '../adapters/copilotCliAdapter';
import { detectEditorSource, getEditorTypeFromPath, isCopilotAppSessionFile, copilotRuntimeHost, primeCopilotRuntimeHost, primeSessionEditorVariant, refineEditorLabelForInteractionModeSplitAsync, withoutEditorVariantReads } from '../workspaceHelpers';
import { readSmallMetadataFile, readSmallMetadataFileSync } from '../utils/safeFileRead';

const isJetBrainsCopilotSessionFile = (file: string): boolean => copilotRuntimeHost(file) === 'JetBrains';
const isJetBrainsCopilotWorkspaceYaml = (yaml: string): boolean => copilotRuntimeHostFromWorkspaceYaml(yaml) === 'JetBrains';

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
		'client_name:copilot-intellij\n',
		'client_name: copilot-intellij\n"client_name": unrelated\n',
		'client_name: copilot-intellij\n  extra\n',
		'client_name: copilot-intellij\nother: [unterminated\n',
	]) {
		assert.equal(isJetBrainsCopilotWorkspaceYaml(yaml), false, yaml);
	}
});

test('unavailable client metadata falls back with sanitized diagnostics and no synchronous I/O', async t => {
	const file = path.join('synthetic', '.copilot', 'session-state', '11111111-1111-4111-8111-111111111111', 'events.jsonl');
	const warnings: string[] = [];
	t.mock.method(fs, 'openSync', () => {
		assert.fail('editor attribution must not open metadata synchronously');
	});
	t.mock.method(fs, 'realpathSync', () => {
		assert.fail('editor attribution must not resolve metadata synchronously');
	});
	t.mock.method(fs.promises, 'open', async () => {
		throw Object.assign(new Error('private path or content'), { code: 'EBUSY' });
	});
	const warn = (message: string) => { warnings.push(message); };
	assert.equal(withoutEditorVariantReads(() => isJetBrainsCopilotSessionFile(file)), false);
	await primeCopilotRuntimeHost(file, warn);
	assert.equal(isJetBrainsCopilotSessionFile(file), false);
	assert.equal(getEditorTypeFromPath(file), 'Copilot CLI');
	assert.equal(detectEditorSource(file), 'Copilot CLI');
	assert.equal(new CopilotCliAdapter().getDisplayNameForDiscoveredPath(file), undefined);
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
		await primeSessionEditorVariant(file, 0);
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
	assert.equal(withoutEditorVariantReads(() => isJetBrainsCopilotSessionFile(files[0])), true, 'startup uses a primed label without reading metadata');
	fs.rmSync(yaml);
	await primeSessionEditorVariant(files[0], 0);
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), true, 'a transient read failure preserves the verified origin');
	fs.writeFileSync(yaml, 'client_name: unrelated\n');
	await primeSessionEditorVariant(files[0], 0);
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), false);
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n');
	await primeSessionEditorVariant(files[0], 0);
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), true, 'missing metadata is not negatively cached');
	fs.writeFileSync(yaml, 'client_name: copilot-intellij\n' + 'x'.repeat(64 * 1024));
	const warnings: string[] = [];
	await primeCopilotRuntimeHost(files[0], message => warnings.push(message));
	assert.equal(isJetBrainsCopilotSessionFile(files[0]), true, 'oversized metadata does not replace the verified origin');
	assert.deepEqual(warnings, ['[workspaceHelpers] Skipped oversized Copilot client metadata.']);
	const lateYaml = path.join(path.dirname(files[2]), 'workspace.yaml');
	fs.rmSync(lateYaml);
	await primeSessionEditorVariant(files[2], 0);
	assert.equal(isJetBrainsCopilotSessionFile(files[2]), false);
	fs.writeFileSync(lateYaml, 'client_name: air-plugin:idea\n');
	await primeSessionEditorVariant(files[2], 0);
	assert.equal(isJetBrainsCopilotSessionFile(files[2]), true, 'late metadata upgrades an unchanged session');
	const unrelated = path.join(home, 'other-tool', 'events.jsonl');
	fs.mkdirSync(path.dirname(unrelated));
	fs.writeFileSync(path.join(path.dirname(unrelated), 'workspace.yaml'), 'client_name: copilot-intellij\n');
	assert.equal(isJetBrainsCopilotSessionFile(unrelated), false, 'a marker does not claim another tool');
	assert.equal(isJetBrainsCopilotSessionFile(path.join(home, '.copilot', 'session-store.db#../other')), false, 'virtual IDs cannot escape session-state');
	assert.equal(isJetBrainsCopilotSessionFile(path.join(home, '.copilot', 'session-store.db#oksession-store.db#../other')), false, 'the entire virtual ID must be validated');
});

test('asynchronous attribution rejects temp metadata and symlinks into temp', async t => {
	const root = fs.mkdtempSync(path.join(__dirname, 'jetbrains-temp-link-'));
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jetbrains-origin-'));
	t.after(() => {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(temp, { recursive: true, force: true });
	});
	fs.writeFileSync(path.join(temp, 'workspace.yaml'), 'client_name: copilot-intellij\n');
	const link = path.join(root, '.copilot', 'session-state', 'synthetic');
	fs.mkdirSync(path.dirname(link), { recursive: true });
	fs.symlinkSync(temp, link, process.platform === 'win32' ? 'junction' : 'dir');
	const warnings: string[] = [];
	const file = path.join(link, 'events.jsonl');
	await primeCopilotRuntimeHost(file, message => warnings.push(message));
	assert.equal(isJetBrainsCopilotSessionFile(file), false);
	assert.deepEqual(warnings, ['[workspaceHelpers] Refusing to read metadata from OS temp directory.']);
});

test('bounded metadata readers reject growth and short reads', async t => {
	const root = fs.mkdtempSync(path.join(__dirname, 'metadata-races-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, 'workspace.yaml');
	const warnings: string[] = [];
	const initial = 'client_name: copilot-intellij\n';
	const open = fs.promises.open;
	for (const change of ['grow', 'short'] as const) {
		fs.writeFileSync(file, initial);
		let first = true;
		const openMock = t.mock.method(fs.promises, 'open', new Proxy(open, {
			apply(target, thisArg, args) {
				return Reflect.apply(target, thisArg, args).then((handle: fs.promises.FileHandle) => {
					handle.stat = new Proxy(handle.stat, {
						apply(stat, handleThis, statArgs) {
							return Reflect.apply(stat, handleThis, statArgs).then((result: fs.Stats) => {
								if (first) {
									first = false;
									if (change === 'grow') { fs.appendFileSync(file, 'client_name: other\n'); }
									else { fs.truncateSync(file, 0); }
								}
								return result;
							});
						},
					});
					return handle;
				});
			},
		}));
		assert.equal(await readSmallMetadataFile(file, 'test', message => warnings.push(message)), undefined);
		openMock.mock.restore();

		fs.writeFileSync(file, initial);
		let firstSync = true;
		const fstat = fs.fstatSync;
		const statMock = t.mock.method(fs, 'fstatSync', new Proxy(fstat, {
			apply(target, thisArg, args) {
				const result = Reflect.apply(target, thisArg, args);
				if (firstSync) {
					firstSync = false;
					if (change === 'grow') { fs.appendFileSync(file, 'client_name: other\n'); }
					else { fs.truncateSync(file, 0); }
				}
				return result;
			},
		}));
		assert.equal(readSmallMetadataFileSync(file, 'test', message => warnings.push(message)), undefined);
		statMock.mock.restore();
	}
	assert.equal(warnings.filter(w => w.includes('changed during reading')).length, 4);
});

test('Copilot App fallback uses bounded reads and rejects invalid virtual IDs', async t => {
	const root = fs.mkdtempSync(path.join(__dirname, 'app-origin-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const dir = path.join(root, '.copilot', 'session-state', 'synthetic');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'events.jsonl');
	const yaml = path.join(dir, 'workspace.yaml');
	fs.writeFileSync(yaml, 'client_name: github/autopilot\n');
	assert.equal(isCopilotAppSessionFile(file), true);
	assert.equal(await refineEditorLabelForInteractionModeSplitAsync(file, 'Copilot CLI'), 'Copilot App');
	assert.equal(isCopilotAppSessionFile(path.join(root, '.copilot', 'session-store.db#oksame-session-store.db#../synthetic')), false);
	fs.writeFileSync(yaml, 'client_name: github/autopilot\n' + 'x'.repeat(64 * 1024));
	assert.equal(isCopilotAppSessionFile(file), false);
	assert.equal(await refineEditorLabelForInteractionModeSplitAsync(file, 'Copilot CLI'), 'Copilot CLI');
});
