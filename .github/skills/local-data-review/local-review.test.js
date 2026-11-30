'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { takeScreenshot } = require('./local-review');

/** A stand-in for a Playwright page whose full-page screenshot fails with `fullPageError`. */
function fakePage(fullPageError) {
	const calls = [];
	return {
		calls,
		async screenshot(options) {
			calls.push(options);
			if (options.fullPage && fullPageError) { throw fullPageError; }
		},
	};
}

function timeoutError() {
	const error = new Error('page.screenshot: Timeout 120000ms exceeded.');
	error.name = 'TimeoutError';
	return error;
}

test('a full-page screenshot gets a longer timeout than Playwright\'s 30 s default', async () => {
	const page = fakePage(null);
	const shot = await takeScreenshot(page, 'x.png');
	assert.equal(shot.viewportOnly, false);
	assert.equal(page.calls.length, 1);
	assert.equal(page.calls[0].fullPage, true);
	assert.ok(page.calls[0].timeout >= 120_000);
});

test('a full-page timeout falls back to a viewport screenshot instead of failing', async () => {
	const page = fakePage(timeoutError());
	const shot = await takeScreenshot(page, 'x.png', 50);
	assert.equal(shot.viewportOnly, true);
	assert.match(shot.note, /timed out/);
	assert.deepEqual(page.calls.map((c) => c.fullPage), [true, false]);
	assert.equal(page.calls[1].path, 'x.png');
});

test('any other screenshot error is not swallowed', async () => {
	await assert.rejects(takeScreenshot(fakePage(new Error('Target closed')), 'x.png'), /Target closed/);
});
