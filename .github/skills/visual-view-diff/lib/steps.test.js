'use strict';

// How long a step waits for its control: the step's own `timeoutMs`, else the
// view's `stepTimeoutMs` (passed as `timeoutMs`), else the 2 s default. Wrapped
// relies on the view-level value: its first slide change builds a three.js scene
// in software WebGL and outlasts 2 s on a loaded CI runner.

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_STEP_TIMEOUT_MS, applyStep, applySteps, stepTimeout } = require('./steps');

/** A page stub that records the timeout each Playwright call was given. */
function fakePage() {
	const calls = [];
	const locator = (selector) => ({
		first: () => ({
			click: async (options) => { calls.push({ kind: 'click', selector, timeout: options.timeout }); },
			fill: async (_text, options) => { calls.push({ kind: 'fill', selector, timeout: options.timeout }); },
		}),
	});
	return {
		calls,
		locator,
		evaluate: async () => ({ value: 'b' }),
		selectOption: async (selector, _value, options) => { calls.push({ kind: 'select', selector, timeout: options.timeout }); },
		waitForTimeout: async () => {},
	};
}

test('a step waits the default 2 s when neither the step nor the view sets a timeout', async () => {
	const page = fakePage();
	assert.equal(await applyStep(page, { click: '#a' }), null);
	assert.equal(DEFAULT_STEP_TIMEOUT_MS, 2000);
	assert.deepEqual(page.calls, [{ kind: 'click', selector: '#a', timeout: 2000 }]);
});

test('the view timeout applies to every click, type and select step', async () => {
	const page = fakePage();
	const result = await applySteps(page, [
		{ click: '#a' },
		{ type: '#b', text: 'x' },
		{ select: '#c', value: 'b' },
	], { pauseMs: 0, timeoutMs: 15000 });
	assert.deepEqual(result, { ok: true });
	assert.deepEqual(page.calls.map((c) => c.timeout), [15000, 15000, 15000]);
});

test("a step's own timeoutMs wins over the view timeout", async () => {
	const page = fakePage();
	await applySteps(page, [{ click: '#a', timeoutMs: 30000 }, { click: '#b' }], { pauseMs: 0, timeoutMs: 15000 });
	assert.deepEqual(page.calls.map((c) => c.timeout), [30000, 15000]);
});

test('an unset view timeout falls back to the default rather than to undefined', async () => {
	const page = fakePage();
	await applySteps(page, [{ click: '#a' }], { pauseMs: 0, timeoutMs: undefined });
	assert.deepEqual(page.calls.map((c) => c.timeout), [2000]);
});

// interaction-smoke.js runs select steps itself and resolves their wait with this helper.
test('stepTimeout resolves step, then view, then default', () => {
	assert.equal(stepTimeout({ timeoutMs: 30000 }, 15000), 30000);
	assert.equal(stepTimeout({}, 15000), 15000);
	assert.equal(stepTimeout({}, undefined), DEFAULT_STEP_TIMEOUT_MS);
});
