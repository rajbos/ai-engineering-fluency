/**
 * PA-02: the repository hygiene analysis runs `git` in a workspace folder that came from session
 * logs and is echoed back by the Usage Analysis webview. Only a folder the host listed, with a
 * safe local-path shape, may reach it.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { checkKnownWorkspacePath } from '../../src/webviewMessageGuards';
import { readTrackerSource } from './sourceStructureTestHelpers';

function run(candidate: unknown, known: string[], platform: NodeJS.Platform): { result: string | undefined; logs: string[] } {
	const logs: string[] = [];
	return { result: checkKnownWorkspacePath(candidate, known, 'analyseRepository', m => logs.push(m), platform), logs };
}

test('accepts exactly a listed workspace folder', () => {
	assert.equal(run('/home/u/code/widget', ['/home/u/code/other', '/home/u/code/widget'], 'linux').result, '/home/u/code/widget');
	assert.equal(run('C:\\code\\widget', ['C:\\code\\widget'], 'win32').result, 'C:\\code\\widget');
	assert.equal(run('\\\\wsl$\\Ubuntu\\home\\u\\widget', ['\\\\wsl$\\Ubuntu\\home\\u\\widget'], 'win32').result, '\\\\wsl$\\Ubuntu\\home\\u\\widget');
});

test('refuses a folder the view did not list, including a prefix or sibling of a listed one', () => {
	const known = ['/home/u/code/widget'];
	for (const candidate of ['/home/u/Downloads/untrusted', '/home/u/code', '/home/u/code/widget/sub', '/home/u/code/widget2']) {
		const { result, logs } = run(candidate, known, 'linux');
		assert.equal(result, undefined, candidate);
		assert.match(logs[0], /^⛔ \[analyseRepository\] .*not a workspace this view listed$/);
	}
	assert.equal(run('/home/u/code/widget', [], 'linux').result, undefined);
});

test('refuses a listed folder whose log-derived shape is unsafe', () => {
	// The listed folders come from session logs, so being listed is not enough on its own.
	const cases: Array<[string, NodeJS.Platform]> = [
		['/home/u/code/widget/../../../etc', 'linux'],
		['relative/widget', 'linux'],
		['\\\\attacker.example\\share\\widget', 'win32'],
		['//attacker.example/share/widget', 'win32'],
		['\\\\?\\C:\\code\\widget', 'win32'],
		['C:\\code\\wid\0get', 'win32'],
	];
	for (const [candidate, platform] of cases) {
		const { result, logs } = run(candidate, [candidate], platform);
		assert.equal(result, undefined, candidate);
		assert.equal(logs.length, 1);
	}
});

test('refuses non-string and empty values', () => {
	for (const candidate of [undefined, null, 42, {}, ['/w'], '']) {
		assert.equal(run(candidate, ['/w'], 'linux').result, undefined);
	}
});

test('wiring: the hygiene analysis checks the folder before it runs git, for single and batch runs', () => {
	const src = readTrackerSource();
	const start = src.indexOf('private async handleAnalyseRepository(');
	const body = src.slice(start, src.indexOf('\n\t}\n', start));
	const check = body.indexOf('checkKnownWorkspacePath(workspacePath, (this._lastCustomizationMatrix?.workspaces ?? []).map(w => w.workspacePath)');
	assert.ok(check > 0, 'handleAnalyseRepository must call checkKnownWorkspacePath');
	const resolved = body.indexOf('const workspaceRoot = this.resolveWorkspaceRoot(workspacePath);');
	const local = body.indexOf('await isLocalGitFolder(workspaceRoot)');
	const run = body.indexOf('this.runRepoHygieneAnalysis(workspaceRoot)');
	assert.ok(check < resolved && resolved < local && local < run, 'the folder that is checked must be the one git runs in');
	// Both entry points go through handleAnalyseRepository; nothing else starts the analysis.
	assert.match(src, /analyseRepository: \(message\) => this\.dispatch\('analyseRepository', \(\) => this\.handleAnalyseRepository\(message\.workspacePath\)\)/);
	assert.equal(src.split('this.runRepoHygieneAnalysis(').length - 1, 1);
});
