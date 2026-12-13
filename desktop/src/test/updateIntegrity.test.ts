// DK-04: auto-update integrity. Guards the settings that decide where updates come
// from and which builds the updater accepts. See docs/SECURITY-TESTING.md (DK-04).
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { UPDATE_FEED_URL, hardenUpdater, publishConfigProblems } from '../updateIntegrity';
import packageJson from '../../package.json';

// The test bundle runs from desktop/.unit-test, so the desktop folder is one level up.
const desktopDir = path.resolve(__dirname, '..');
const updaterSource = fs.readFileSync(path.join(desktopDir, 'src', 'updater.ts'), 'utf8');
const publishWorkflow = fs.readFileSync(
    path.join(desktopDir, '..', '.github', 'workflows', 'desktop-publish.yml'),
    'utf8',
);

test('the feed baked into the installer is the HTTPS desktop-latest release of this repo', () => {
    assert.ok(UPDATE_FEED_URL.startsWith('https://github.com/rajbos/ai-engineering-fluency/releases/download/'));
    assert.deepEqual(publishConfigProblems(packageJson.build.publish), []);
});

test('a publish config that points anywhere else, or over plain HTTP, is rejected', () => {
    const http = { provider: 'generic', url: UPDATE_FEED_URL.replace('https://', 'http://') };
    assert.equal(publishConfigProblems(http).length, 1);
    assert.equal(publishConfigProblems({ provider: 'generic', url: 'https://example.invalid/feed/' }).length, 1);
    assert.equal(publishConfigProblems({ provider: 'github', url: UPDATE_FEED_URL }).length, 1);
    assert.equal(publishConfigProblems([{ provider: 'generic', url: UPDATE_FEED_URL }]).length, 1);
    assert.equal(publishConfigProblems(undefined).length, 1);
});

test('hardenUpdater refuses downgrades and prereleases whatever the defaults were', () => {
    const updater = { allowDowngrade: true, allowPrerelease: true };
    hardenUpdater(updater);
    assert.deepEqual(updater, { allowDowngrade: false, allowPrerelease: false });
});

test('the updater hardens autoUpdater before its first check', () => {
    assert.match(updaterSource, /hardenUpdater\(autoUpdater\)/);
    const harden = updaterSource.indexOf('hardenUpdater(autoUpdater)');
    const firstCheck = updaterSource.indexOf('autoUpdater.checkForUpdates(');
    const register = updaterSource.indexOf('registerListeners();');
    assert.ok(harden > 0 && firstCheck > 0 && register > 0);
    assert.ok(register < firstCheck, 'registerListeners() (which hardens) must run before the check');
});

test('the updater never overrides the feed, the channel or signature verification', () => {
    // Each of these would bypass the checks above: a runtime feed URL replaces the
    // baked-in HTTPS feed, setting `channel` silently re-enables downgrades, and a
    // custom verifyUpdateCodeSignature could accept any installer.
    const forbidden: [RegExp, string][] = [
        [/setFeedURL\s*\(/, 'setFeedURL()'],
        [/\.channel\s*=/, 'autoUpdater.channel ='],
        [/allowDowngrade\s*=\s*true/, 'allowDowngrade = true'],
        [/allowPrerelease\s*=\s*true/, 'allowPrerelease = true'],
        [/forceDevUpdateConfig/, 'forceDevUpdateConfig'],
        [/verifyUpdateCodeSignature/, 'verifyUpdateCodeSignature'],
        [/updateConfigPath/, 'updateConfigPath'],
        [/http:\/\//, 'a plain http:// URL'],
    ];
    for (const [pattern, label] of forbidden) {
        assert.doesNotMatch(updaterSource, pattern, `updater.ts must not use ${label}`);
    }
});

test('the publish workflow keeps the feed HTTPS-only, forward-only and the installer attested', () => {
    // Every url/path entry in the rewritten feed must be an absolute https:// URL.
    assert.ok(publishWorkflow.includes("(?:url|path):\\s*(?!https://)"), 'feed step must reject non-https entries');
    // The feed never moves to an older version than the one it already advertises.
    assert.match(publishWorkflow, /\$publishedVersion -gt \[System\.Management\.Automation\.SemanticVersion\]\$env:VERSION/);
    // A published installer is never replaced, so its sha512 in the feed stays true.
    assert.match(publishWorkflow, /Installer already published for \$tag/);
    // The installer gets a build-provenance attestation, verified against the release asset.
    assert.match(publishWorkflow, /\.github\/actions\/attest-files/);
    assert.match(publishWorkflow, /subject-path: dist\/AI-Engineering-Fluency-Setup-\$\{\{ needs\.build\.outputs\.version \}\}\.exe/);
    assert.match(publishWorkflow, /release-tag: .*desktop\/v\{0\}/);
});
