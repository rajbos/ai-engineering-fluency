const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const extensionRoot = path.join(repoRoot, 'vscode-extension');
const outUnitDir = path.join(extensionRoot, 'out', 'vscode-extension', 'test', 'unit');
const shimPath = path.join(outUnitDir, 'vscode-shim-register.js');

const testFiles = fs.readdirSync(outUnitDir)
	.filter((name) => name.endsWith('.test.js'))
	.sort((a, b) => a.localeCompare(b));

// Each file still runs in its own `node --test --test-force-exit` process (one
// wildcard `node --test` run used to hang on Windows), but several run at once.
// TEST_CONCURRENCY=1 restores the old strictly sequential behaviour.
const defaultConcurrency = Math.max(1, Math.min(8, os.availableParallelism() - 1));
const requested = Number.parseInt(process.env.TEST_CONCURRENCY ?? '', 10);
const concurrency = Number.isInteger(requested) && requested > 0 ? requested : defaultConcurrency;

function runFile(fileName) {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			['--require', shimPath, '--test', '--test-force-exit', path.join(outUnitDir, fileName)],
			{ cwd: extensionRoot },
		);
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		child.on('error', (error) => resolve({ fileName, status: 1, output: `${output}${error.stack ?? error}\n` }));
		child.on('close', (code, signal) => resolve({ fileName, status: code ?? (signal ? 1 : 0), output }));
	});
}

async function main() {
	// Run every file even after a failure, so one failing file cannot hide the
	// results of the others; exit non-zero at the end instead.
	const failed = [];
	let next = 0;

	async function worker() {
		while (next < testFiles.length) {
			const result = await runFile(testFiles[next++]);
			if (result.status !== 0) {
				// Print the whole file's output at once so parallel runs do not interleave.
				process.stdout.write(`${result.output}FAIL ${result.fileName}\n`);
				failed.push(result);
			} else {
				process.stdout.write(`PASS ${result.fileName}\n`);
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(concurrency, testFiles.length) }, worker));

	if (failed.length > 0) {
		failed.sort((a, b) => a.fileName.localeCompare(b.fileName));
		const list = failed.map((f) => `  ${f.fileName}`).join('\n');
		process.stderr.write(`\n${failed.length} of ${testFiles.length} test file(s) failed:\n${list}\n`);
		process.exit(failed[0].status);
	}
}

main().catch((error) => {
	process.stderr.write(`${error.stack ?? error}\n`);
	process.exit(1);
});
