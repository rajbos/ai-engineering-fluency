/**
 * CL-02 (docs/SECURITY-TESTING.md): the action's tokens never reach its stdout, stderr,
 * $GITHUB_OUTPUT file or the spawned CLI, on success or failure paths.
 *
 * Runs the real entry point (src/index.js) as a child process with synthetic sentinel tokens.
 * The GitHub API and the sharing server are loopback stubs that reflect the request's
 * Authorization header into their responses (the worst case for error messages that quote a
 * body); a closed port stands in for a network error. PATH holds only fake `npx`/`gh` scripts,
 * so nothing is downloaded and no real credential or network is used.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), 'index.js');
// Built at runtime so no token-shaped literal sits in the source.
const GITHUB_SENTINEL = ['ghp', 'SENTINEL', 'cl02', 'gh'.repeat(12)].join('_');
const SERVER_SENTINEL = ['aef', 'SENTINEL', 'cl02', 'srv'.repeat(8)].join('_');
const SENTINELS = [GITHUB_SENTINEL, SERVER_SENTINEL];

let work;
let fakeBin;
let reflecting;
let reflectingUrl;
let closedUrl;
const seenAuth = [];

/** A stub that answers every request with `status` and a body that quotes the Authorization header. */
function startReflector() {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			const auth = req.headers.authorization ?? '';
			seenAuth.push(auth);
			req.resume();
			// 200 with a non-JSON body on /ok/*, an error status everywhere else.
			const status = req.url.startsWith('/ok/') ? 200 : 403;
			res.writeHead(status, { 'Content-Type': 'text/plain' });
			res.end(`${auth} was rejected ${'.'.repeat(280)} ${auth}`);
		});
		server.listen(0, '127.0.0.1', () => resolve(server));
	});
}

function freePortUrl() {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			server.close(() => resolve(`http://127.0.0.1:${port}`));
		});
	});
}

/** Fake `npx` and `gh` on POSIX. On Windows the action cannot spawn a script without a shell,
 * so PATH holds only this empty-of-executables folder and both spawns fail to start. */
function writeFakeBin(dir) {
	// npx: prints every environment entry that looks like a credential, then fails. If a token
	// ever reaches the CLI's environment, the action logs it from stderr and the test catches it.
	writeFileSync(join(dir, 'npx'), [
		'#!/usr/bin/env node',
		"const leaked = Object.entries(process.env).filter(([k, v]) => /TOKEN|SECRET/i.test(k) || /SENTINEL/.test(v));",
		"process.stderr.write(leaked.map(([k, v]) => `${k}=${v}`).join('\\n'));",
		'process.exit(1);',
	].join('\n'));
	// gh: fails like an unauthorized `gh api` call.
	writeFileSync(join(dir, 'gh'), [
		'#!/usr/bin/env node',
		"process.stderr.write('HTTP 401: Bad credentials (https://api.github.com/agents)\\n');",
		'process.exit(1);',
	].join('\n'));
	chmodSync(join(dir, 'npx'), 0o755);
	chmodSync(join(dir, 'gh'), 0o755);
}

before(async () => {
	work = mkdtempSync(join(tmpdir(), 'pr-ai-cost-cl02-'));
	fakeBin = mkdtempSync(join(tmpdir(), 'pr-ai-cost-cl02-bin-'));
	writeFakeBin(fakeBin);
	reflecting = await startReflector();
	reflectingUrl = `http://127.0.0.1:${reflecting.address().port}`;
	closedUrl = await freePortUrl();
});

after(() => {
	reflecting?.close();
	rmSync(work, { recursive: true, force: true });
	rmSync(fakeBin, { recursive: true, force: true });
});

/** Run the action once with the given inputs; returns its output and the $GITHUB_OUTPUT text. */
function runAction(name, { apiUrl, inputs }) {
	const runDir = mkdtempSync(join(work, `${name}-`));
	const outputFile = join(runDir, 'github_output');
	writeFileSync(outputFile, '');
	const eventFile = join(runDir, 'event.json');
	writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 7 } }));
	// Only what node needs: no real tokens from the developer's or CI's environment.
	const PATH = process.platform === 'win32' ? fakeBin : [fakeBin, dirname(process.execPath)].join(delimiter);
	const env = {
		PATH,
		...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
		HOME: runDir,
		USERPROFILE: runDir,
		GITHUB_REPOSITORY: 'acme/widget',
		GITHUB_EVENT_PATH: eventFile,
		GITHUB_OUTPUT: outputFile,
		GITHUB_WORKSPACE: runDir,
		GITHUB_API_URL: apiUrl,
		'INPUT_GITHUB-TOKEN': GITHUB_SENTINEL,
		'INPUT_SHARING-SERVER-TOKEN': SERVER_SENTINEL,
		'INPUT_CLI-VERSION': '0.0.0-test',
		GH_TOKEN: GITHUB_SENTINEL,
		GITHUB_TOKEN: GITHUB_SENTINEL,
		...Object.fromEntries(Object.entries(inputs).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
	};
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [ENTRY], { cwd: runDir, env });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => { stdout += d; });
		child.stderr.on('data', (d) => { stderr += d; });
		child.on('close', (code) => {
			const files = readdirSync(runDir).map((f) => readFileSync(join(runDir, f), 'utf8')).join('\n');
			resolve({ code, stdout, stderr, files, output: readFileSync(outputFile, 'utf8') });
		});
	});
}

function assertNoSentinel(run, label) {
	const all = `${run.stdout}\n${run.stderr}\n${run.files}`;
	for (const sentinel of SENTINELS) {
		assert.ok(!all.includes(sentinel), `${label}: a token reached the action's output:\n${all}`);
		// No 8+ character fragment of the secret part either (a quote cut in the middle).
		const secretPart = sentinel.split('_').slice(1).join('_');
		for (let i = 0; i + 8 <= secretPart.length; i++) {
			assert.ok(!all.includes(secretPart.slice(i, i + 8)), `${label}: a token fragment reached the output:\n${all}`);
		}
	}
}

test('comment mode: a GitHub API error that reflects the token fails the run without printing it', async () => {
	seenAuth.length = 0;
	const run = await runAction('comment-error', {
		apiUrl: reflectingUrl,
		inputs: { mode: 'comment', 'include-cloud-agent': 'true', 'sharing-server-url': reflectingUrl },
	});
	assert.ok(seenAuth.includes(`Bearer ${GITHUB_SENTINEL}`), 'the GitHub stub received the token');
	assert.ok(seenAuth.includes(`Bearer ${SERVER_SENTINEL}`), 'the sharing-server stub received the token');
	assert.equal(run.code, 1);
	assert.match(run.stderr, /GitHub API GET .* failed: 403 Bearer \[REDACTED\]/);
	assertNoSentinel(run, 'comment-error');
});

test('comment mode: a 200 non-JSON body that reflects the token is reported without quoting it', async () => {
	seenAuth.length = 0;
	const run = await runAction('comment-nonjson', { apiUrl: `${reflectingUrl}/ok`, inputs: { mode: 'comment' } });
	assert.ok(seenAuth.includes(`Bearer ${GITHUB_SENTINEL}`), 'the GitHub stub received the token');
	assert.equal(run.code, 1);
	assert.match(run.stderr, /returned a body that is not JSON/);
	assertNoSentinel(run, 'comment-nonjson');
});

test('report mode: sharing-server errors and non-JSON bodies are logged without the token', async () => {
	for (const serverUrl of [reflectingUrl, `${reflectingUrl}/ok`]) {
		seenAuth.length = 0;
		const run = await runAction('report', { apiUrl: reflectingUrl, inputs: { mode: 'report', 'sharing-server-url': serverUrl, 'pr-number': '7' } });
		assert.ok(seenAuth.includes(`Bearer ${SERVER_SENTINEL}`), 'the sharing-server stub received the token');
		assert.equal(run.code ?? 0, 0, run.stderr);
		assert.match(run.output, /ai-spend-reported=false/);
		assertNoSentinel(run, `report ${serverUrl}`);
	}
});

test('both mode: network errors (nothing listening) do not print either token', async () => {
	const run = await runAction('network', {
		apiUrl: closedUrl,
		inputs: { mode: 'both', 'include-cloud-agent': 'true', 'sharing-server-url': closedUrl },
	});
	assert.equal(run.code, 1);
	assertNoSentinel(run, 'network');
});

test('the fake CLI ran (or failed to start) without seeing any token', { skip: process.platform === 'win32' && 'npx scripts cannot be spawned without a shell on Windows' }, async () => {
	assert.ok(existsSync(join(fakeBin, 'npx')));
	const run = await runAction('cli-env', { apiUrl: closedUrl, inputs: { mode: 'report' } });
	// The fake npx printed nothing credential-like, so the logged stderr is empty.
	assert.match(run.stderr, /CLI exited with 1; stderr: $/m);
	assertNoSentinel(run, 'cli-env');
});
