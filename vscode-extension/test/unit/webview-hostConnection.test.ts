/// <reference path="../../src/types/jsdom.d.ts" />
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { HOST_HEARTBEAT_INTERVAL_MS, HOST_SILENCE_LIMIT_MS, watchHostConnection } from '../../src/webview/shared/hostConnection';

function banner(dom: JSDOM): Element | null {
	return dom.window.document.getElementById('host-connection-lost');
}

test('warns once the host has been silent too long, and clears when it speaks again', () => {
	const dom = new JSDOM('<body></body>', { pretendToBeVisual: true });
	const win = dom.window as unknown as Window;
	let clock = 0;
	const callbacks: Array<() => void> = [];
	const fakeWin = new Proxy(win, {
		get: (target, prop) => {
			if (prop === 'setInterval') { return (cb: () => void) => { callbacks.push(cb); return 1; }; }
			if (prop === 'clearInterval') { return () => undefined; }
			const value = Reflect.get(target, prop);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	}) as Window;
	try {
		const stop = watchHostConnection(fakeWin, () => clock);
		const tick = (): void => { for (const cb of callbacks) { cb(); } };

		clock = HOST_SILENCE_LIMIT_MS - 1;
		tick();
		assert.equal(banner(dom), null, 'a host that is merely quiet for a while is not declared lost');

		clock = HOST_SILENCE_LIMIT_MS;
		tick();
		tick();
		assert.equal(dom.window.document.querySelectorAll('#host-connection-lost').length, 1, 'one banner, not one per tick');

		dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { command: 'hostHeartbeat' } }));
		assert.equal(banner(dom), null, 'any message from the host removes the banner');

		clock += HOST_HEARTBEAT_INTERVAL_MS;
		tick();
		assert.equal(banner(dom), null, 'the silence is counted from the last message');
		stop();
	} finally {
		dom.window.close();
	}
});
