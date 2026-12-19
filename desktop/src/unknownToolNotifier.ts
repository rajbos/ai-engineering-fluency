import { Notification } from 'electron';
import { unknownToolNotificationMessage } from './unknownToolNotifications';

export interface UnknownToolNotifierHooks {
    iconPath: () => string;
    onOpen: () => void;
}

let currentNotification: Notification | undefined;

/**
 * Show the unknown-tool toast with the same two actions as the VS Code
 * notification. Clicking the toast body is a fallback for platforms where
 * action buttons are not available.
 */
export function showUnknownToolNotification(count: number, hooks: UnknownToolNotifierHooks): boolean {
    if (!Notification.isSupported()) { return false; }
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
    let handled = false;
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
            notification.close();
        }
    });
    notification.on('close', () => {
        if (currentNotification === notification) { currentNotification = undefined; }
    });
    try {
        notification.show();
        return true;
    } catch {
        if (currentNotification === notification) { currentNotification = undefined; }
        return false;
    }
}
