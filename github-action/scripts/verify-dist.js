/**
 * Verifies that the committed dist/index.js matches a fresh build from src/:
 * rebuilds into a temp file and byte-compares. Run via `npm run check` (locally
 * and in review) so a stale or hand-edited bundle cannot ship unnoticed.
 * On mismatch: run `npm run build` and commit the result.
 */
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const tmp = mkdtempSync(join(tmpdir(), 'pr-ai-cost-dist-'));
try {
	const outfile = join(tmp, 'index.js');
	await build({
		entryPoints: [join(root, 'src', 'index.js')],
		bundle: true,
		outfile,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		logLevel: 'silent',
	});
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
