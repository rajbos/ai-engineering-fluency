import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Script } from 'node:vm';
import {
    ABOUT_REPOSITORY_URL,
    buildAboutPageHtml,
    createAboutSnapshot,
    getAboutUpdateView,
    type AboutUpdateView,
} from '../aboutPage';
import type { UpdateState } from '../updater';

const VERSION = '0.3.0';

function view(update: UpdateState, isPackaged = true): AboutUpdateView {
    return getAboutUpdateView(update, VERSION, isPackaged);
}

test('About presents checking, progress, ready, up-to-date, error and idle states', () => {
    assert.equal(view({ status: 'idle' }).action, 'check');
    assert.equal(view({ status: 'checking' }).tone, 'busy');
    assert.equal(view({ status: 'checking' }).action, null);

    const downloading = view({ status: 'downloading', version: '0.4.0', percent: 42.6 });
    assert.equal(downloading.progress, 43);
    assert.match(downloading.title, /0\.4\.0/);
    assert.equal(downloading.action, null);

    const downloaded = view({ status: 'downloaded', version: '0.4.0' });
    assert.equal(downloaded.action, 'install');
    assert.match(downloaded.actionLabel, /Restart/);

    const upToDate = view({ status: 'up-to-date' });
    assert.equal(upToDate.tone, 'success');
    assert.equal(upToDate.action, 'check');
    assert.match(upToDate.detail, new RegExp(VERSION.replaceAll('.', '\\.')));

    const failed = view({ status: 'error', error: 'Network unavailable' });
    assert.equal(failed.tone, 'error');
    assert.equal(failed.action, 'retry');
    assert.equal(failed.detail, 'Network unavailable');
});

test('About explains unpackaged development instead of spinning forever', () => {
    const unpackaged = view({ status: 'idle' }, false);
    assert.equal(unpackaged.action, null);
    assert.match(unpackaged.detail, /installed app/);
});

test('download progress is bounded and malformed errors remain readable', () => {
    assert.equal(view({ status: 'downloading', version: '0.4.0', percent: 140 }).progress, 100);
    assert.equal(view({ status: 'downloading', version: '0.4.0', percent: -4 }).progress, 0);
    assert.equal(view({ status: 'downloading', version: '0.4.0', percent: Number.NaN }).progress, 0);
    assert.equal(view({ status: 'error', error: '   ' }).detail, 'Could not reach GitHub Releases. Try again.');
    assert.ok(view({ status: 'error', error: 'x'.repeat(600) }).detail.length <= 500);
});

test('the About page contains branding, the fixed repository link, logo and update controls', () => {
    const snapshot = createAboutSnapshot({ status: 'downloading', version: '0.4.0', percent: 42 }, VERSION, true);
    const html = buildAboutPageHtml(snapshot, 'data:image/png;base64,AA==');
    assert.ok(html.includes('AI Engineering Fluency'));
    assert.ok(html.includes(`Version ${VERSION}`));
    assert.ok(html.includes(ABOUT_REPOSITORY_URL));
    assert.ok(html.includes('target="_blank"'));
    assert.ok(html.includes('rel="noopener noreferrer"'));
    assert.ok(html.includes('data:image/png;base64,AA=='));
    assert.ok(html.includes('Content-Security-Policy'));
    assert.ok(html.includes('window.about'));
    assert.ok(html.includes('api.check'));
    assert.ok(html.includes('api.install'));
    assert.ok(html.includes('api.onStateChange'));
});

test('version and updater error text cannot break out of HTML or the inline script', () => {
    const payload = '</script><script>globalThis.aboutXss = true</script>';
    const snapshot = createAboutSnapshot({ status: 'error', error: payload }, payload, true);
    const html = buildAboutPageHtml(snapshot, 'data:image/png;base64,AA==');
    assert.ok(!html.includes(payload));
    assert.ok(!html.includes('</script><script>'));
    assert.ok(html.includes('\\u003c'), 'script JSON escapes less-than signs');
    assert.ok(html.includes('&lt;'), 'HTML text escapes less-than signs');
});

test('the inline About script is syntactically valid without launching a browser', () => {
    const html = buildAboutPageHtml(createAboutSnapshot({ status: 'idle' }, VERSION, true));
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(script, 'the nonce-bearing inline script is present');
    assert.doesNotThrow(() => new Script(script[1]));
});

test('About busy indicator respects reduced motion', () => {
    const html = buildAboutPageHtml(createAboutSnapshot({ status: 'checking' }, VERSION, true));
    assert.match(html, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.status\[data-tone="busy"\] \.status-dot \{ animation: none; \}\s*\}/);
});

test('About live region excludes progress and avoids redundant title/detail writes', () => {
    const initial = createAboutSnapshot({ status: 'downloading', version: '0.4.0', percent: 10 }, VERSION, true);
    const html = buildAboutPageHtml(initial);
    const liveStart = html.indexOf('<div id="statusLive"');
    const progressStart = html.indexOf('<progress id="updateProgress"', liveStart);
    assert.ok(liveStart >= 0 && progressStart > liveStart);
    const liveRegion = html.slice(liveStart, progressStart);
    assert.match(liveRegion, /id="statusTitle"/);
    assert.match(liveRegion, /id="statusDetail"/);
    assert.doesNotMatch(liveRegion, /id="updateProgress"|id="progressText"|id="action"/);
    const sectionStart = html.indexOf('<section class="card status"');
    assert.doesNotMatch(html.slice(sectionStart, liveStart), /role="status"|aria-live/);

    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(script);
    class FakeElement {
        hidden = false;
        value = 0;
        disabled = false;
        dataset: Record<string, string> = {};
        writes = 0;
        private text = '';
        get textContent(): string { return this.text; }
        set textContent(value: string) { this.text = value; this.writes++; }
        addEventListener(): void { return; }
    }
    const elements = new Map<string, FakeElement>();
    for (const id of ['version', 'status', 'statusTitle', 'statusDetail', 'updateProgress', 'progressText', 'action']) {
        elements.set(id, new FakeElement());
    }
    const sandbox = {
        window: {
            about: {
                load: async () => undefined,
                check: async () => undefined,
                install: () => undefined,
                onStateChange: () => undefined,
            },
        },
        document: { getElementById: (id: string) => elements.get(id) },
    };
    new Script(`${script[1]}\nglobalThis.__aboutRender = render;`).runInNewContext(sandbox);
    const render = (sandbox as unknown as { __aboutRender: (next: typeof initial) => void }).__aboutRender;
    const next = createAboutSnapshot({ status: 'downloading', version: '0.4.0', percent: 20 }, VERSION, true);
    render(next);
    assert.equal(elements.get('statusTitle')?.writes, 1, 'unchanged title is not rewritten');
    assert.equal(elements.get('statusDetail')?.writes, 1, 'unchanged detail is not rewritten');
    assert.equal(elements.get('updateProgress')?.value, 20);
});

// The remaining assertions cover the Electron seam without opening a window.
const desktopDir = path.resolve(__dirname, '..');

test('the Help menu opens About and updater changes refresh both menus and About', () => {
    const source = fs.readFileSync(path.join(desktopDir, 'src', 'main.ts'), 'utf8');
    assert.match(source, /About AI Engineering Fluency…/);
    assert.match(source, /click: \(\) => showAboutWindow\(\)/);
    assert.match(source, /registerAboutIpc\(\(\) => aboutWindow\)/);
    assert.match(source, /pushAboutUpdateState\(aboutWindow\)/);
    assert.match(source, /void checkForUpdates\(true\)/);
});

test('the build includes the sandboxed About preload and packaged logo', () => {
    const source = fs.readFileSync(path.join(desktopDir, 'esbuild.js'), 'utf8');
    assert.match(source, /src\/aboutPreload\.ts/);
    assert.match(source, /dist\/aboutPreload\.js/);
    assert.match(source, /about-logo\.png/);
    const packageJson = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8')) as {
        build: { files: string[] };
    };
    assert.ok(packageJson.build.files.includes('dist/**/*'));
});
