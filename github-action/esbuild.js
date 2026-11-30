/**
 * Bundles the action entry (src/index.js and its modules) into the single committed file
 * dist/index.js that action.yml runs on node20. Zero runtime dependencies: the source uses
 * Node's global fetch and child_process only, so the bundle is self-contained.
 */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, 'dist'), { recursive: true });

await build({
  entryPoints: [join(here, 'src', 'index.js')],
  bundle: true,
  outfile: join(here, 'dist', 'index.js'),
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'info',
});

console.log('Action bundled to dist/index.js');
