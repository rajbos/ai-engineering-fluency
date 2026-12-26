import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { shouldNotifyUpdate, type UpdateNotice } from '../updateNotifications';

const NOTICES: UpdateNotice[] = ['up-to-date', 'failed', 'unavailable', 'ready'];

test('no update notification while the About window shows the state', () => {
    for (const notice of NOTICES) {
        for (const manual of [true, false]) {
            assert.equal(shouldNotifyUpdate(notice, { manual, statusVisible: true }), false, `${notice} manual=${manual}`);
        }
    }
});

test('a check from a menu is answered; a background check only announces a ready update', () => {
    for (const notice of NOTICES) {
        assert.equal(shouldNotifyUpdate(notice, { manual: true, statusVisible: false }), true, notice);
        assert.equal(shouldNotifyUpdate(notice, { manual: false, statusVisible: false }), notice === 'ready', notice);
    }
});

test('the About window opens without waiting for its page or the update check', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    const start = source.indexOf('function showAboutWindow()');
    const body = source.slice(start, source.indexOf('\n}', start));
    assert.ok(start >= 0);
    assert.doesNotMatch(body, /show: false|ready-to-show/, 'the window is shown on creation');
    assert.doesNotMatch(body, /checkForUpdates\(true\)/, 'About checks are not announced with a notification');
    // Only the reused window checks here; a new one is checked by its page through about:load.
    assert.ok(body.indexOf('checkForUpdates()') < body.indexOf('new BrowserWindow'));
    assert.equal(body.split('checkForUpdates()').length, 2);
    assert.match(source, /isStatusVisible: isAboutWindowVisible/);
});
