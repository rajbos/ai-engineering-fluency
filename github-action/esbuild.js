/**
 * Bundles the action entry (src/index.js and its modules) into the single committed file
 * dist/index.js that action.yml runs on node20. Zero runtime dependencies: the source uses
 * Node's global fetch and child_process only, so the bundle is self-contained.
 * The options live in scripts/build-options.js, shared with the dist check.
 */
import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { actionRoot, buildOptions } from './scripts/build-options.js';

mkdirSync(join(actionRoot, 'dist'), { recursive: true });

await build({ ...buildOptions(join(actionRoot, 'dist', 'index.js')), logLevel: 'info' });

console.log('Action bundled to dist/index.js');
