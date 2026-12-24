/**
 * Names and text from repository and session files must not reach the terminal with their
 * control characters (CWE-150). The end-to-end tests run the built dist/cli.js (`npm test`
 * builds it first) in a workspace whose .vscode/mcp.json names a server with an OSC 52
 * clipboard write in it.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { format, promisify } from 'node:util';

import { sanitizeBlockForTerminal, sanitizeForDisplay } from '../../../src/utils/terminalSanitize';
import { csvForStdout, sanitizeConsoleDiagnostics } from '../terminalOutput';

const OSC52 = '\u001b]52;c;cHduZWQ=\u0007';
const HOSTILE = `evil${OSC52}\u009b31m\u007f\rserver`;
/** Any C0 control except tab, LF and CR, plus DEL and the C1 range. */
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

test('sanitizeForDisplay leaves one printable line', () => {
	const clean = sanitizeForDisplay(`${HOSTILE}\nforged line`);
	assert.equal(clean, 'evil ]52;c;cHduZWQ= 31m server forged line');
});

test('sanitizeBlockForTerminal keeps tabs and line breaks but no lone CR', () => {
	assert.equal(sanitizeBlockForTerminal('a\tb\r\nc\rd\u001b[2J'), 'a\tb\nc d [2J');
});

test('csvForStdout keeps the CRLF line endings', () => {
	assert.equal(csvForStdout(`day,repo\r\n1,a\u001b\rb\r\n`), 'day,repo\r\n1,a  b\r\n');
});

test('console diagnostics are sanitized, including an Error message', () => {
	const written: string[] = [];
	const capture = (...args: unknown[]) => { written.push(format(...args)); };
	const target = { error: capture, warn: capture, info: capture, debug: capture };
	sanitizeConsoleDiagnostics(target);
	target.error(`Failed to read ${HOSTILE}:`, new Error(HOSTILE));
	target.warn(HOSTILE);
	assert.equal(written.length, 2);
	for (const line of written) { assert.doesNotMatch(line, CONTROLS); }
});

const CLI_ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(CLI_ROOT, 'dist', 'cli.js');
const workspace = fs.mkdtempSync(path.join(CLI_ROOT, 'out', 'terminal-sanitize-'));
after(() => fs.rmSync(workspace, { recursive: true, force: true }));
fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
fs.writeFileSync(path.join(workspace, '.vscode', 'mcp.json'), JSON.stringify({ servers: { [HOSTILE]: { command: 'x' } } }));

/** Only what Node needs, plus the workspace as home, so a run never sees real sessions. */
const childEnv: NodeJS.ProcessEnv = {
	HOME: workspace,
	USERPROFILE: workspace,
	APPDATA: path.join(workspace, 'AppData', 'Roaming'),
	LOCALAPPDATA: path.join(workspace, 'AppData', 'Local'),
	XDG_CONFIG_HOME: path.join(workspace, '.config'),
	XDG_DATA_HOME: path.join(workspace, '.local', 'share'),
	FORCE_COLOR: '0',
	...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	...(process.env.PATH ? { PATH: process.env.PATH } : {}),
};

async function runCli(args: string[]): Promise<string> {
	const { stdout } = await promisify(execFile)(process.execPath, [CLI_PATH, ...args], { cwd: workspace, env: childEnv });
	return stdout;
}

for (const command of ['curation', 'backlog']) {
	test(`${command} prints a hostile MCP server name without its control characters`, async () => {
		const stdout = await runCli([command]);
		assert.ok(stdout.includes('evil ]52;c;cHduZWQ='), `the name should still be listed, got: ${stdout}`);
		assert.doesNotMatch(stdout, CONTROLS);
		assert.ok(!stdout.includes('\r'));
	});
}

test('curation --json still carries the server name exactly as configured', async () => {
	const payload = JSON.parse(await runCli(['curation', '--json'])) as { availableTools: { server?: string }[] };
	assert.ok(payload.availableTools.some(t => t.server === HOSTILE));
});
