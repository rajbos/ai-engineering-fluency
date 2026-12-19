import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
    UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT,
    UNKNOWN_TOOLS_SECTION_ANCHOR,
    countUnknownToolNotificationLaunch,
    shouldRetainNotificationOnClose,
    shouldShowUnknownToolNotification,
    unknownToolNotificationMessage,
    type UnknownToolNotificationProgress,
} from '../unknownToolNotifications';
import { usageTabMessage } from '../insightCommands';

test('unknown-tool notification waits for the same launch warm-up as VS Code', () => {
    let progress: UnknownToolNotificationProgress = { openCount: 0 };
    for (let launch = 1; launch < UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT; launch++) {
        progress = countUnknownToolNotificationLaunch(progress, '1.0.0');
        assert.equal(shouldShowUnknownToolNotification(progress, '1.0.0', 2), false);
    }
    progress = countUnknownToolNotificationLaunch(progress, '1.0.0');
    assert.equal(progress.openCount, UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT);
    assert.equal(shouldShowUnknownToolNotification(progress, '1.0.0', 2), true);
});

test('retrying a notification check does not increment the launch counter', () => {
    const progress = countUnknownToolNotificationLaunch({ openCount: 7 }, '1.0.0');
    assert.equal(progress.openCount, 8);
    assert.equal(shouldShowUnknownToolNotification(progress, '1.0.0', 2), true);
    assert.equal(shouldShowUnknownToolNotification(progress, '1.0.0', 2), true);
    assert.equal(progress.openCount, 8);
});

test('no unknown tools does not show a notification but still counts the launch', () => {
    const progress = countUnknownToolNotificationLaunch({ openCount: 7 }, '1.0.0');
    assert.equal(progress.openCount, 8);
    assert.equal(shouldShowUnknownToolNotification(progress, '1.0.0', 0), false);
});

test('a dismissed version stays quiet without incrementing the counter', () => {
    const dismissed = { openCount: 8, dismissedVersion: '1.0.0' };
    assert.deepEqual(countUnknownToolNotificationLaunch(dismissed, '1.0.0'), dismissed);
    assert.equal(shouldShowUnknownToolNotification(dismissed, '1.0.0', 4), false);
    const nextVersion = countUnknownToolNotificationLaunch(dismissed, '1.1.0');
    assert.deepEqual(nextVersion, { openCount: 9, dismissedVersion: '1.0.0' });
    assert.equal(shouldShowUnknownToolNotification(nextVersion, '1.1.0', 4), true);
});

test('Windows timeout close retains the notification for Action Center activation', () => {
    assert.equal(shouldRetainNotificationOnClose('timedOut'), true);
    assert.equal(shouldRetainNotificationOnClose('userCanceled'), false);
    assert.equal(shouldRetainNotificationOnClose('applicationHidden'), false);
    assert.equal(shouldRetainNotificationOnClose(undefined), false);
});

test('notification message uses singular and plural tool wording', () => {
    assert.equal(unknownToolNotificationMessage(1), 'Found 1 tool without friendly names. Help improve the app by reporting them.');
    assert.equal(unknownToolNotificationMessage(3), 'Found 3 tools without friendly names. Help improve the app by reporting them.');
});

test('the notification deep link uses the existing Tools tab switch message', () => {
    assert.deepEqual(
        usageTabMessage({ kind: 'usageTab', tab: 'tools', anchor: UNKNOWN_TOOLS_SECTION_ANCHOR }),
        { command: 'switchTab', tab: 'tools', anchor: 'unknown-mcp-tools-section' },
    );
});
