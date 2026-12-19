import { Notification } from 'electron';
import { shouldRetainNotificationOnClose, unknownToolNotificationMessage } from './unknownToolNotifications';

export interface UnknownToolNotifierHooks {
    iconPath: () => string;
    onOpen: () => void;
}

let currentNotification: Notification | undefined;
const retainedNotifications = new Set<Notification>();
const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Show the unknown-tool toast with the same two actions as the VS Code
 * notification. Clicking the toast body is a fallback for platforms where
 * action buttons are not available. The promise resolves from native delivery
 * events, not from the scheduling call to show().
 */
export function showUnknownToolNotification(count: number, hooks: UnknownToolNotifierHooks): Promise<boolean> {
    if (!Notification.isSupported()) { return Promise.resolve(false); }
    currentNotification?.close();
    const notification = new Notification({
        id: 'unknown-mcp-tools',
        groupId: 'unknown-mcp-tools',
        title: 'AI Engineering Fluency',
        body: unknownToolNotificationMessage(count),
        icon: hooks.iconPath(),
        actions: [
            { type: 'button', text: 'Open Usage Analysis' },
            { type: 'button', text: 'Dismiss' },
        ],
    });
    currentNotification = notification;
    // Windows can time out a toast while leaving it in Action Center. Keep the
    // object alive so a later activation can still reach these listeners.
    retainedNotifications.add(notification);
    let handled = false;
    let settled = false;
    let resolveDelivery!: (shown: boolean) => void;
    let deliveryTimeout: ReturnType<typeof setTimeout> | undefined;
    const delivery = new Promise<boolean>(resolve => { resolveDelivery = resolve; });
    const release = () => {
        retainedNotifications.delete(notification);
        if (currentNotification === notification) { currentNotification = undefined; }
    };
    const settle = (shown: boolean, retain = false) => {
        if (settled) { return; }
        settled = true;
        if (deliveryTimeout !== undefined) {
            clearTimeout(deliveryTimeout);
            deliveryTimeout = undefined;
        }
        if (!shown && !retain) { release(); }
        resolveDelivery(shown);
    };
    notification.on('click', () => {
        if (handled) { return; }
        handled = true;
        hooks.onOpen();
    });
    notification.on('action', (details) => {
        if (handled) { return; }
        handled = true;
        if (details.actionIndex === 0) {
            hooks.onOpen();
        } else if (details.actionIndex === 1) {
            release();
            notification.close();
        }
    });
    notification.on('close', (details) => {
        if (shouldRetainNotificationOnClose(details?.reason)) {
            settle(false, true);
            return;
        }
        settle(false);
        release();
    });
    notification.on('show', () => settle(true));
    notification.on('failed', () => settle(false));
    // A platform that emits neither event must not leave the launch check
    // permanently in flight. A timeout is a retryable non-delivery, not dismissal.
    deliveryTimeout = setTimeout(() => settle(false, true), DELIVERY_TIMEOUT_MS);
    try {
        notification.show();
    } catch {
        settle(false);
    }
    return delivery;
}
