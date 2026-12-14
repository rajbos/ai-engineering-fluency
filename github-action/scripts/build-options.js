/**
 * The one set of esbuild options for dist/index.js, shared by esbuild.js (build) and
 * scripts/verify-dist.js (CI check) so the check rebuilds exactly what the build writes.
 * absWorkingDir pins esbuild's `// src/...` path comments to this folder, so the bundle
 * is byte-identical whichever directory the build or check is run from.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const actionRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export function buildOptions(outfile) {
	return {
		absWorkingDir: actionRoot,
		entryPoints: [join(actionRoot, 'src', 'index.js')],
		bundle: true,
		outfile,
		format: 'esm',
		platform: 'node',
		target: 'node20',
	};
}
