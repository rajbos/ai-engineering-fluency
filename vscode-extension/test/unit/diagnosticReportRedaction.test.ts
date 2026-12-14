// DA-02 (docs/SECURITY-TESTING.md): the diagnostic report that "Copy report" and "Open issue" put on
// the clipboard for a public GitHub issue. A fixture report in the real line formats is seeded with
// sentinel identity and project values; the shared copy must carry none of them and still be useful.
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactDiagnosticReport, redactSessionPath, type DiagnosticRedactionContext } from '../../src/diagnosticReportRedaction';

const WIN_HOME = 'C:\\Users\\SentinelUser';
const POSIX_HOME = '/home/sentineluser';
const MACHINE_ID = 'SENTINEL-MACHINE-ID-0a1b2c3d4e5f';
const SESSION_ID = 'SENTINEL-SESSION-ID-9f8e7d6c';
const GITHUB_LOGIN = 'sentinel-gh-login';
const SERVER_URL = 'https://sentinel-team.internal.example';
const STORAGE_ACCOUNT = 'sentinelstorageacct';
const REPO = 'SENTINEL-REPO';

const WIN_CTX: DiagnosticRedactionContext = { homeDir: WIN_HOME, userNames: ['SentinelUser'], secrets: [MACHINE_ID, SESSION_ID, GITHUB_LOGIN] };
const POSIX_CTX: DiagnosticRedactionContext = { homeDir: POSIX_HOME, userNames: ['sentineluser'], secrets: [MACHINE_ID, SESSION_ID, GITHUB_LOGIN] };

const kiroEncoded = Buffer.from(`${WIN_HOME}\\code\\${REPO}`).toString('base64').replace(/=+$/, '');

/** A report in the line formats `generateDiagnosticReport()` in extension.ts writes. */
function fixtureReport(home: string, sep: string): string {
	const j = (...parts: string[]) => [home, ...parts].join(sep);
	const sessionFiles = [
		j('AppData', 'Roaming', 'Code', 'User', 'workspaceStorage', '3f2a9c', 'chatSessions', 'a1.json'),
		j('.claude', 'projects', `C--Users-SentinelUser-code-${REPO}`, '7d1e.jsonl'),
		j('code', REPO, '.vs', `${REPO}.sln`, 'copilot-chat', 'ab12', 'sessions', 'c3d4'),
		j('AppData', 'Roaming', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent', 'workspace-sessions', kiroEncoded, 's1.json'),
		j('.pi', 'agent', 'sessions', `--home-sentineluser-${REPO}--`, 's.jsonl'),
		j('code', REPO, '.crush', 'crush.db'),
	];
	const dir = (file: string) => file.slice(0, file.lastIndexOf(sep));
	return [
		'## System Information',
		'OS: win32 10.0.26300 (x64)',
		`Home Directory: ${home}`,
		`VS Code Machine ID: ${MACHINE_ID}`,
		`VS Code Session ID: ${SESSION_ID}`,
		'Remote Name: N/A',
		'',
		'## Backend Configuration',
		`GitHub Authentication: Authenticated (${GITHUB_LOGIN})`,
		'Team Server: Enabled',
		`  - Server URL: ${SERVER_URL}`,
		'Azure Storage: Enabled',
		`  - Storage Account: ${STORAGE_ACCOUNT}`,
		'',
		'## Session Files Discovery',
		`Total Session Files Found: ${sessionFiles.length}`,
		'Session File Locations (first 20):',
		...sessionFiles.flatMap((file, i) => [`  ${i + 1}. ${file}`, '     - Size: 1024 bytes', '     - Modified: 2026-12-01T10:00:00.000Z']),
		`     - Error: Error: ENOENT: no such file or directory, stat '${j('AppData', 'x.json')}'`,
		'',
		'## Token Usage Statistics',
		'Session Files by Directory:',
		...sessionFiles.map((file) => `  ${dir(file)}: 3`),
		'',
	].join('\n');
}

const SENTINELS = ['SentinelUser', 'sentineluser', MACHINE_ID, SESSION_ID, GITHUB_LOGIN, SERVER_URL, STORAGE_ACCOUNT, REPO, kiroEncoded, 'sentinel'];

function assertClean(label: string, text: string): void {
	for (const value of SENTINELS) {
		assert.ok(!text.toLowerCase().includes(value.toLowerCase()), `${label} must not contain ${value}\n${text}`);
	}
}

describe('DA-02 diagnostic report redaction', () => {
	for (const [label, home, sep, ctx] of [['Windows', WIN_HOME, '\\', WIN_CTX], ['POSIX', POSIX_HOME, '/', POSIX_CTX]] as const) {
		test(`${label}: no identity, machine, organization or project value survives`, () => {
			const report = fixtureReport(home, sep);
			for (const value of [MACHINE_ID, SESSION_ID, GITHUB_LOGIN, SERVER_URL, STORAGE_ACCOUNT, REPO]) {
				assert.ok(report.includes(value), `precondition: the fixture holds ${value}`);
			}
			assertClean(`${label} shared report`, redactDiagnosticReport(report, ctx));
		});

		test(`${label}: the report stays useful`, () => {
			const shared = redactDiagnosticReport(fixtureReport(home, sep), ctx);
			for (const kept of [
				'OS: win32 10.0.26300 (x64)', 'Home Directory: ~', 'VS Code Machine ID: (omitted)', 'VS Code Session ID: (omitted)',
				'GitHub Authentication: Authenticated', '  - Server URL: (omitted)', '  - Storage Account: (omitted)', 'Team Server: Enabled',
				'Total Session Files Found: 6', '     - Size: 1024 bytes', '     - Modified: 2026-12-01T10:00:00.000Z',
			]) {
				assert.ok(shared.includes(kept), `keeps "${kept}"`);
			}
			const s = sep;
			for (const layout of [
				`~${s}AppData${s}Roaming${s}Code${s}User${s}workspaceStorage${s}3f2a9c${s}chatSessions${s}a1.json`,
				`~${s}.claude${s}projects${s}<workspace>${s}7d1e.jsonl`,
				`<project>${s}.vs${s}<solution>${s}copilot-chat${s}ab12${s}sessions${s}c3d4`,
				`workspace-sessions${s}<workspace>${s}s1.json`,
				`~${s}.pi${s}agent${s}sessions${s}<workspace>${s}s.jsonl`,
				`<project>${s}.crush${s}crush.db`,
				`~${s}.claude${s}projects${s}<workspace>: 3`,
			]) {
				assert.ok(shared.includes(layout), `keeps the editor layout ${layout}\n${shared}`);
			}
			assert.equal(shared.split('\n').length, fixtureReport(home, sep).split('\n').length, 'no line is dropped');
		});
	}

	test('a WSL path to the Windows profile loses the user name', () => {
		assert.equal(
			redactSessionPath('/mnt/c/Users/SentinelUser/AppData/Roaming/Code/User/globalStorage/x.json', { ...POSIX_CTX, userNames: ['SentinelUser'] }),
			'/mnt/c/Users/<user>/AppData/Roaming/Code/User/globalStorage/x.json',
		);
	});

	test('a short user name is not replaced inside ordinary words', () => {
		const shared = redactDiagnosticReport('Cache Storage: Extension Global State', { homeDir: '/home/al', userNames: ['al'] });
		assert.equal(shared, 'Cache Storage: Extension Global State');
	});

	test('the line labels it redacts are the ones extension.ts writes', () => {
		const source = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', '..', 'src', 'extension.ts'), 'utf8');
		for (const label of ['`VS Code Machine ID: ${', '`VS Code Session ID: ${', '`  - Server URL: ${', '`  - Storage Account: ${', 'GitHub Authentication: ${githubAuthStatus.authenticated ? `Authenticated (${', '`  ${index + 1}. ${result.file}`', '`  ${dir}: ${count}`']) {
			assert.ok(source.includes(label), `extension.ts still writes ${label}`);
		}
		assert.ok(/diagHandleOpenIssue[\s\S]{0,200}shareableDiagnosticReport\(\)/.test(source), 'Open issue copies the redacted report');
		assert.ok(/diagHandleCopyReport[\s\S]{0,200}shareableDiagnosticReport\(\)/.test(source), 'Copy report copies the redacted report');
	});
});
