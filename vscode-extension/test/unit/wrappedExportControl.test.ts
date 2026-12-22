/// <reference path="../../src/types/jsdom.d.ts" />
// The export status line and the save/cancel labels change while a video or PDF is made. A text
// without reserved room moves the buttons around it, and a click during that move misses.
// The layout itself is measured in a real browser by the `steady` scenario of check:interaction.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import { JSDOM } from 'jsdom';
import { buildWrappedData } from '../../../src/wrappedBuilder';
import { buildSlides } from '../../src/webview/wrapped/slides';
import chinese from '../../package.nls.zh-cn.json';

const EXT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

/** The real export control; only the renderer is replaced, by one the test drives through `window.render`. */
const bundle = esbuild.build({
	stdin: {
		contents: 'export { wireExportButtons } from "./exportControl"; export { initializeWebviewLocalization } from "../shared/localization";',
		resolveDir: path.join(EXT_ROOT, 'src', 'webview', 'wrapped'),
	},
	bundle: true, write: false, format: 'iife', globalName: 'control', logLevel: 'silent',
	plugins: [{
		name: 'stub-renderer',
		setup(build) {
			build.onResolve({ filter: /^\.\/video$/ }, () => ({ path: 'video', namespace: 'stub' }));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: 'export class ExportCancelled extends Error {} const run = (_, options) => window.render(options, ExportCancelled); export { run as renderVideo, run as renderPages };',
			}));
		},
	}],
}).then(result => result.outputFiles[0].text);

const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });

async function summarySlide(localization: Record<string, string>) {
	const period = buildWrappedData([], { now: new Date(2026, 11, 9), modelPricing: {}, toolNameMap: {} }).periods.year;
	const { window } = new JSDOM(`<!DOCTYPE html><body>${buildSlides(period).at(-1)?.html}</body>`, { runScripts: 'outside-only' });
	window.console.error = () => { /* the failed export below is logged on purpose */ };
	window.eval(`${await bundle}; window.control = control;`);
	window.control.initializeWebviewLocalization(localization);
	const saved: string[] = [];
	window.control.wireExportButtons(period, {
		styles: '', onBusy: () => { /* no scene here */ },
		saveVideo: () => { saved.push('video'); }, savePdf: () => { saved.push('pdf'); },
	});
	return { window, saved };
}

/** Fails when an element shows a text that its cell keeps no room for. */
function assertReserved(window: any, when: string): void {
	const shown = [...window.document.querySelectorAll('.steady > :not(.steady-reserve)')];
	assert.equal(shown.length, 3, 'the status line and the two labels');
	for (const element of shown) {
		const room = [...element.parentElement.querySelectorAll('.steady-reserve')].map((reserve: any) => reserve.dataset.text);
		// 100% is the widest progress text, so it stands in for every other percentage.
		const text = element.textContent.replace(/\d+%/, '100%');
		assert.ok(text === '' || room.includes(text), `${when}: no room for "${text}", only for ${JSON.stringify(room)}`);
	}
}

for (const [language, localization] of [['English', {}], ['Chinese', chinese]] as const) {
	for (const buttonId of ['wrapped-save-video', 'wrapped-save-pdf']) {
		test(`wrapped export: ${buttonId} keeps room for every text it shows (${language})`, async () => {
			const { window, saved } = await summarySlide(localization);
			const button = window.document.getElementById(buttonId);
			const status = window.document.getElementById('wrapped-export-status');
			assertReserved(window, 'at rest');
			const idleLabel = button.textContent;

			let options: any;
			let finish: { resolve: (value: unknown) => void; reject: (reason: unknown) => void } | undefined;
			let Cancelled: any;
			window.render = (given: unknown, cancelledClass: unknown) => {
				options = given;
				Cancelled = cancelledClass;
				return new Promise((resolve, reject) => { finish = { resolve, reject }; });
			};

			button.click();
			options.onProgress(0.42);
			assert.match(status.textContent, /42%/);
			assert.notEqual(button.textContent, idleLabel, 'the label turns into cancel');
			assertReserved(window, 'during');

			button.click();
			assert.equal(options.isCancelled(), true);
			finish?.reject(new Cancelled());
			await settle();
			assert.equal(status.textContent, '');
			assert.equal(button.textContent, idleLabel);
			assertReserved(window, 'cancelled');

			button.click();
			finish?.reject(new Error('no encoder'));
			await settle();
			assert.notEqual(status.textContent, '', 'a failure is reported');
			assertReserved(window, 'failed');
			assert.deepEqual(saved, []);
		});
	}
}
