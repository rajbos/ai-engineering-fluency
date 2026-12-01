'use strict';

/**
 * Bundles one of this skill's TypeScript entry points (build-payloads.ts,
 * compare-harnesses.ts) for plain Node with the settings
 * scripts/validate-desktop-render.js uses, so the skill runs the repo's own
 * shared code instead of a copy of it. Used by local-review.js and the tests.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** The esbuild the extension builds with; throws with the install hint when it is missing. */
function loadEsbuild() {
	try {
		return require(path.join(REPO_ROOT, 'vscode-extension', 'node_modules', 'esbuild'));
	} catch {
		throw new Error('esbuild not found. Run `pnpm install` in vscode-extension/ first.');
	}
}

/**
 * @param {string} entry   file name next to this script, e.g. 'compare-harnesses.ts'
 * @param {string} outfile where the CommonJS bundle is written
 * @returns {string} outfile
 */
function bundleEntry(entry, outfile) {
	fs.mkdirSync(path.dirname(outfile), { recursive: true });
	loadEsbuild().buildSync({
		entryPoints: [path.join(__dirname, entry)],
		outfile,
		bundle: true,
		format: 'cjs',
		platform: 'node',
		target: 'node22',
		nodePaths: ['desktop', 'cli', 'vscode-extension'].map((d) => path.join(REPO_ROOT, d, 'node_modules')),
		loader: { '.json': 'json', '.css': 'text' },
		banner: { js: 'var __importMetaUrl = require("url").pathToFileURL(__filename).href;' },
		define: { 'import.meta.url': '__importMetaUrl' },
		logLevel: 'error',
	});
	return outfile;
}

module.exports = { bundleEntry, REPO_ROOT };
