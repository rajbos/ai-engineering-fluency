import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
    UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT,
    UNKNOWN_TOOLS_SECTION_ANCHOR,
    advanceUnknownToolNotification,
    unknownToolNotificationMessage,
} from '../unknownToolNotifications';
import { usageTabMessage } from '../insightCommands';

test('unknown-tool notification waits for the same launch warm-up as VS Code', () => {
    let openCount = 0;
    for (let launch = 1; launch < UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT; launch++) {
        const step = advanceUnknownToolNotification({ openCount }, '1.0.0', 2);
        assert.equal(step.shouldShow, false);
        openCount = step.openCount;
    }
    const step = advanceUnknownToolNotification({ openCount }, '1.0.0', 2);
    assert.equal(step.openCount, UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT);
    assert.equal(step.shouldShow, true);
});

test('no unknown tools does not show a notification but still advances the counter', () => {
    const step = advanceUnknownToolNotification({ openCount: 7 }, '1.0.0', 0);
    assert.deepEqual(step, { openCount: 8, shouldShow: false });
});

test('a dismissed version stays quiet without incrementing the counter', () => {
    const step = advanceUnknownToolNotification({ openCount: 8, dismissedVersion: '1.0.0' }, '1.0.0', 4);
    assert.deepEqual(step, { openCount: 8, shouldShow: false });
    const nextVersion = advanceUnknownToolNotification({ openCount: 8, dismissedVersion: '1.0.0' }, '1.1.0', 4);
    assert.deepEqual(nextVersion, { openCount: 9, shouldShow: true });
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
