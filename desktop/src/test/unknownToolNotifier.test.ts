import test from 'node:test';
import * as assert from 'node:assert/strict';
import type { Notification as ElectronNotification } from 'electron';
import {
    UNKNOWN_TOOL_NOTIFICATION_DELIVERY_TIMEOUT_MS,
    createUnknownToolNotifier,
    type UnknownToolNotificationFactory,
    type UnknownToolNotifierHooks,
} from '../unknownToolNotifier';

type Listener = (...args: unknown[]) => void;

class FakeNotification {
    private readonly listeners = new Map<string, Listener[]>();
    showCalls = 0;
    closeCalls = 0;
    showError: Error | undefined;

    on(event: string, listener: Listener): this {
        const listeners = this.listeners.get(event) ?? [];
        listeners.push(listener);
        this.listeners.set(event, listeners);
        return this;
    }

    emit(event: string, ...args: unknown[]): void {
        for (const listener of this.listeners.get(event) ?? []) { listener(...args); }
    }

    show(): void {
        this.showCalls++;
        if (this.showError) { throw this.showError; }
    }

    close(): void {
        this.closeCalls++;
    }

    asElectron(): ElectronNotification {
        return this as unknown as ElectronNotification;
    }
}

interface HarnessOptions {
    supported?: boolean;
    onCreate?: (notification: FakeNotification) => void;
}

function createHarness(options: HarnessOptions = {}) {
    const notifications: FakeNotification[] = [];
    const factory: UnknownToolNotificationFactory = {
        isSupported: () => options.supported ?? true,
        create: () => {
            const notification = new FakeNotification();
            options.onCreate?.(notification);
            notifications.push(notification);
            return notification.asElectron();
        },
    };
    return { show: createUnknownToolNotifier(factory), notifications };
}

function hooks(onOpen: () => void): UnknownToolNotifierHooks {
    return { iconPath: () => 'icon.png', onOpen };
}

test('delivery resolves true on show and ignores later failed events', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    const result = harness.show(2, hooks(() => { /* no open */ }));
    const notification = harness.notifications[0];
    notification.emit('show', {});
    assert.equal(await result, true);
    notification.emit('failed', {}, 'late failure');
    assert.equal(await result, true);
    assert.equal(notification.showCalls, 1);
});

test('a failed delivery can be retried with a new notification', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    const firstResult = harness.show(2, hooks(() => { /* no open */ }));
    harness.notifications[0].emit('failed', {}, 'native failure');
    assert.equal(await firstResult, false);
    const secondResult = harness.show(2, hooks(() => { /* no open */ }));
    harness.notifications[1].emit('show', {});
    assert.equal(await secondResult, true);
    assert.equal(harness.notifications.length, 2);
});

test('a synchronous show failure resolves false', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness({ onCreate: notification => { notification.showError = new Error('show failed'); } });
    assert.equal(await harness.show(1, hooks(() => { /* no open */ })), false);
    assert.equal(harness.notifications[0].showCalls, 1);
});

test('the delivery timeout is deterministic and leaves activation usable', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    let opens = 0;
    const result = harness.show(1, hooks(() => { opens++; }));
    const notification = harness.notifications[0];
    let settled = false;
    void result.then(() => { settled = true; });
    t.mock.timers.tick(UNKNOWN_TOOL_NOTIFICATION_DELIVERY_TIMEOUT_MS - 1);
    await Promise.resolve();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assert.equal(await result, false);
    notification.emit('click', {});
    notification.emit('click', {});
    assert.equal(opens, 1);
});

test('a Windows timeout close retains the activation listener', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    let opens = 0;
    const result = harness.show(1, hooks(() => { opens++; }));
    const notification = harness.notifications[0];
    notification.emit('show', {});
    assert.equal(await result, true);
    notification.emit('close', { reason: 'timedOut' });
    notification.emit('click', {});
    assert.equal(opens, 1);
});

test('click and action callbacks are deduplicated in either order', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    let opens = 0;
    const firstResult = harness.show(1, hooks(() => { opens++; }));
    const first = harness.notifications[0];
    first.emit('show', {});
    assert.equal(await firstResult, true);
    first.emit('click', {});
    first.emit('action', { actionIndex: 0 });
    first.emit('click', {});
    assert.equal(opens, 1);
    const secondResult = harness.show(1, hooks(() => { opens++; }));
    const second = harness.notifications[1];
    second.emit('show', {});
    assert.equal(await secondResult, true);
    second.emit('action', { actionIndex: 0 });
    second.emit('click', {});
    second.emit('action', { actionIndex: 0 });
    assert.equal(opens, 2);
});

test('Dismiss closes the notification and prevents a later open', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness();
    let opens = 0;
    const result = harness.show(1, hooks(() => { opens++; }));
    const notification = harness.notifications[0];
    notification.emit('show', {});
    assert.equal(await result, true);
    notification.emit('action', { actionIndex: 1 });
    assert.equal(notification.closeCalls, 1);
    notification.emit('click', {});
    assert.equal(opens, 0);
});

test('unsupported notifications resolve false without creating one', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const harness = createHarness({ supported: false });
    assert.equal(await harness.show(1, hooks(() => { /* no open */ })), false);
    assert.equal(harness.notifications.length, 0);
});
