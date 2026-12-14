/**
 * Verifies that the committed dist/index.js matches a fresh build from src/:
 * rebuilds into a temp file and byte-compares. Run via `npm run check` (locally,
 * and in CI on PRs that touch github-action/) so a stale or hand-edited bundle cannot
 * ship unnoticed. It uses esbuild.js's options, so any cwd gives the same answer.
 * On mismatch: run `npm run build` and commit the result.
 */
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actionRoot as root, buildOptions } from './build-options.js';

const tmp = mkdtempSync(join(tmpdir(), 'pr-ai-cost-dist-'));
try {
	const outfile = join(tmp, 'index.js');
	await build({ ...buildOptions(outfile), logLevel: 'silent' });
	const fresh = readFileSync(outfile);
	const committed = readFileSync(join(root, 'dist', 'index.js'));
	if (Buffer.compare(fresh, committed) !== 0) {
		console.error('dist/index.js is stale or hand-edited: it differs from a fresh build of src/.');
		console.error('Run `npm run build` and commit the regenerated dist/index.js.');
		process.exit(1);
	}
	console.log('dist/index.js matches a fresh build of src/.');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
