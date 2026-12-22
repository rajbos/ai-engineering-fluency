#!/usr/bin/env node
'use strict';

/**
 * Reports the AI Credits Copilot code review and this repository's own AI workflows spent in a
 * month, per day and per week. See SKILL.md.
 *
 *   node .github/skills/ai-workflow-credits/ai-workflow-credits.js [--month YYYY-MM]
 *        [--repo owner/name] [--workflow file.yml ...] [--top N] [--no-code-review] [--json]
 *
 * Read-only. Uses the `gh` CLI's token (`gh auth token`). report.ts is bundled with the
 * extension's esbuild so it runs the shared reader in src/creditLedgerGithub.ts.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function usage(message) {
	if (message) { process.stderr.write(`${message}\n\n`); }
	process.stderr.write('Usage: node .github/skills/ai-workflow-credits/ai-workflow-credits.js [--month YYYY-MM] [--repo owner/name] [--workflow file.yml ...] [--top N] [--no-code-review] [--json]\n');
	process.exit(message ? 2 : 0);
}

function parseArgs(argv) {
	const now = new Date();
	const options = { month: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`, repo: null, workflows: [], top: 5, json: false, codeReview: true };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => { const v = argv[++i]; if (v === undefined) { usage(`${arg} needs a value`); } return v; };
		if (arg === '--month') { options.month = value(); }
		else if (arg === '--repo') { options.repo = value(); }
		else if (arg === '--workflow') { options.workflows.push(value()); }
		else if (arg === '--top') { options.top = Number(value()); }
		else if (arg === '--json') { options.json = true; }
		else if (arg === '--no-code-review') { options.codeReview = false; }
		else if (arg === '--help' || arg === '-h') { usage(); }
		else { usage(`Unknown argument: ${arg}`); }
	}
	if (!/^\d{4}-\d{2}$/.test(options.month)) { usage(`--month must be YYYY-MM, got "${options.month}"`); }
	if (options.repo !== null && !/^[\w.-]+\/[\w.-]+$/.test(options.repo)) { usage(`--repo must be owner/name, got "${options.repo}"`); }
	for (const w of options.workflows) {
		if (!/^[\w.-]+\.ya?ml$/.test(w)) { usage(`--workflow must be a workflow file name such as pr-risk-review.yml, got "${w}"`); }
	}
	if (!Number.isInteger(options.top) || options.top < 1) { usage('--top must be a positive whole number'); }
	return options;
}

/** Runs `gh` with fixed arguments and returns its trimmed stdout. */
function gh(args) {
	try {
		return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	} catch (error) {
		const detail = error && error.code === 'ENOENT' ? 'the gh CLI is not installed' : 'run `gh auth login` first';
		throw new Error(`gh ${args[0]} ${args[1] || ''} failed: ${detail}`);
	}
}

function loadEsbuild() {
	try {
		return require(path.join(REPO_ROOT, 'vscode-extension', 'node_modules', 'esbuild'));
	} catch {
		throw new Error('esbuild not found. Run `pnpm install` in vscode-extension/ first.');
	}
}

/** Bundles report.ts into a temporary CommonJS file and loads it. */
function loadReport(tempDir) {
	const outfile = path.join(tempDir, 'report.cjs');
	loadEsbuild().buildSync({
		entryPoints: [path.join(__dirname, 'report.ts')],
		outfile,
		bundle: true,
		format: 'cjs',
		platform: 'node',
		target: 'node22',
		loader: { '.json': 'json' },
		logLevel: 'error',
	});
	return require(outfile);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workflow-credits-'));
	try {
		const report = loadReport(tempDir);
		if (options.workflows.length === 0) { options.workflows = [...report.DEFAULT_WORKFLOWS]; }
		const repo = options.repo || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
		const token = gh(['auth', 'token']);
		const output = await report.run({ token }, { ...options, repo });
		process.stdout.write(`${output}\n`);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
}

main().catch((error) => {
	process.stderr.write(`ai-workflow-credits: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
