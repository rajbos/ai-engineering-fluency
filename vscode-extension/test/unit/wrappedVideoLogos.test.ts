/// <reference path="../../src/types/jsdom.d.ts" />
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import type { SessionFileCache } from '../../../src/types';
import { buildWrappedData } from '../../../src/wrappedBuilder';

/**
 * Regression test: the Wrapped video draws each slide as an SVG image of the slide's markup and
 * styles, outside the panel's document. When it got only the Wrapped stylesheet, the editor logos
 * on the Places and Spend slides had no size rule and rendered at their SVG's intrinsic size, which
 * covered the slide and pushed the editor's name out of the row.
 *
 * The *real* `SlidePicture` is bundled and run in jsdom with only the Wrapped stylesheet, exactly
 * as the panel hands it over; every logo in the frame it produces must get its size from the
 * frame's own styles.
 */

// Compiled tests live at <ext>/out/vscode-extension/test/unit, so four levels up is <ext>.
const EXT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const WRAPPED = path.join(EXT_ROOT, 'src', 'webview', 'wrapped');

const ENTRY = `
import { SlidePicture } from './videoFrame';
import { videoSlides } from './videoPlan';
import styles from './styles.css';
window.drawFrames = async (period, ids) => {
	const frames = {};
	for (const spec of videoSlides(period).filter(slide => ids.includes(slide.id))) {
		const image = await new SlidePicture(spec, styles).at(30);
		frames[spec.id] = decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1));
	}
	return frames;
};
`;

let bundlePromise: Promise<string> | undefined;

function bundleVideoFrame(): Promise<string> {
	bundlePromise ??= esbuild.build({
		stdin: { contents: ENTRY, resolveDir: WRAPPED, sourcefile: 'video-frame-entry.ts', loader: 'ts' },
		bundle: true,
		write: false,
		format: 'iife',
		platform: 'browser',
		target: 'es2020',
		nodePaths: [path.join(EXT_ROOT, 'node_modules')],
		loader: { '.css': 'text', '.svg': 'dataurl', '.png': 'dataurl' },
		logLevel: 'silent',
	}).then(result => result.outputFiles[0].text);
	return bundlePromise;
}

/** Rank names are at most 21px; a logo sized to its text stays within this. */
const TEXT_HEIGHT = 32;

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const PRICING = { 'claude-opus-4.5': { inputCostPerMillion: 5, outputCostPerMillion: 25 } } as any;

function session(tokens: number): SessionFileCache {
	const usage = { 'claude-opus-4.5': { inputTokens: tokens / 2, outputTokens: tokens / 2, sessions: 1 } };
	return {
		tokens, interactions: 2, modelUsage: usage, mtime: NOW.getTime(),
		dailyRollups: { '2026-03-02': { tokens, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage: usage } },
	};
}

/** Editors with large intrinsic SVG logos (Claude Code, VS Code) next to small ones (Copilot). */
function period() {
	const editors: Array<[string, number]> = [['Claude Code', 4500], ['Copilot CLI', 2400], ['VS Code', 1300]];
	return buildWrappedData(
		editors.map(([editor, tokens], index) => ({ editor, session: session(tokens), sessionFile: `/${index}` })),
		{ now: NOW, modelPricing: PRICING, toolNameMap: {} },
	).periods.year;
}

/** The frames the video draws for these slides, as the SVG documents its images show. */
async function drawFrames(ids: string[]): Promise<Record<string, string>> {
	const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'outside-only', pretendToBeVisual: true });
	const window = dom.window as any;
	// jsdom loads no images; the frame's SVG is in the image's src, which is all this test reads.
	window.HTMLImageElement.prototype.decode = () => Promise.resolve();
	window.eval(await bundleVideoFrame());
	return window.drawFrames(JSON.parse(JSON.stringify(period())), ids);
}

test('wrapped video: editor logos on the Places and Spend slides are sized by the frame\'s own styles', async () => {
	const frames = await drawFrames(['places', 'spend']);
	assert.deepEqual(Object.keys(frames).sort(), ['places', 'spend'], 'both slides that show editor logos are in the video');
	for (const [id, svg] of Object.entries(frames)) {
		// Lay the frame's markup out on its own, with only the styles the frame carries.
		const markup = svg.slice(svg.indexOf('<foreignObject'), svg.lastIndexOf('</foreignObject>'));
		const frame = new JSDOM(`<!DOCTYPE html><html><body>${markup.slice(markup.indexOf('>') + 1)}</body></html>`).window as any;
		const logos = Array.from(frame.document.querySelectorAll('.rank-name img.editor-logo')) as any[];
		assert.equal(logos.length, 3, `${id}: every editor row carries its logo`);
		for (const logo of logos) {
			const style = frame.getComputedStyle(logo);
			// Without a size rule the height is unset and the SVG's own size (hundreds of pixels) wins.
			for (const side of ['height', 'width'] as const) {
				assert.match(style[side], /^\d+(\.\d+)?px$/, `${id}: a logo's ${side} is set, not left to its SVG (${style[side] || 'unset'})`);
				assert.ok(Number.parseFloat(style[side]) <= TEXT_HEIGHT, `${id}: a logo is no bigger than its text (${side} ${style[side]})`);
			}
		}
	}
});
