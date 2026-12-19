/**
 * The About window's data and HTML. This module is deliberately free of Electron
 * imports: the main process supplies the current updater snapshot, and the unit
 * tests can exercise every update state without starting Electron.
 */

import { randomBytes } from 'crypto';
import type { UpdateState } from './updater';

export const ABOUT_APP_NAME = 'AI Engineering Fluency';
export const ABOUT_REPOSITORY_URL = 'https://github.com/rajbos/ai-engineering-fluency';

export type AboutAction = 'check' | 'retry' | 'install' | null;
export type AboutTone = 'neutral' | 'busy' | 'success' | 'error';

/** The renderer only needs this presentation model, not updater implementation details. */
export interface AboutUpdateView {
    tone: AboutTone;
    title: string;
    detail: string;
    /** A download percentage, or null when there is no progress bar. */
    progress: number | null;
    action: AboutAction;
    actionLabel: string;
}

export interface AboutSnapshot {
    version: string;
    isPackaged: boolean;
    update: UpdateState;
    view: AboutUpdateView;
}

function boundedError(message: string): string {
    const trimmed = message.trim();
    if (!trimmed) { return 'Could not reach GitHub Releases. Try again.'; }
    // A network error can contain a long URL or stack-like text. Keep the About
    // card readable without hiding the useful part of the error.
    return trimmed.length > 500 ? `${trimmed.slice(0, 499)}…` : trimmed;
}

function downloadPercent(percent: number): number {
    return Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
}

/**
 * Turn the updater's state into the exact text and action shown by About.
 * Keeping this decision here makes the tray and the About window share the same
 * updater state without duplicating update logic in the renderer.
 */
export function getAboutUpdateView(update: UpdateState, version: string, isPackaged: boolean): AboutUpdateView {
    // Unpackaged development runs cannot use electron-updater. Say so in the
    // window instead of leaving a perpetual "Checking…" state after the no-op.
    if (!isPackaged && update.status !== 'downloaded') {
        return {
            tone: 'neutral',
            title: 'Updates are available in the installed app',
            detail: 'Update checks are only available in the installed app.',
            progress: null,
            action: null,
            actionLabel: '',
        };
    }

    switch (update.status) {
        case 'checking':
            return {
                tone: 'busy', title: 'Checking for updates…',
                detail: 'Looking for a newer version on GitHub.', progress: null, action: null, actionLabel: '',
            };
        case 'downloading': {
            const percent = downloadPercent(update.percent);
            return {
                tone: 'busy', title: `Downloading ${update.version}…`,
                detail: 'The update is downloading in the background. You can keep using the app.',
                progress: percent, action: null, actionLabel: '',
            };
        }
        case 'downloaded':
            return {
                tone: 'success', title: `${update.version} is ready to install`,
                detail: 'Restart AI Engineering Fluency to finish installing the update.',
                progress: null, action: 'install', actionLabel: 'Restart & install',
            };
        case 'up-to-date':
            return {
                tone: 'success', title: 'You’re up to date',
                detail: `Version ${version} is the latest release.`,
                progress: null, action: 'check', actionLabel: 'Check again',
            };
        case 'error':
            return {
                tone: 'error', title: 'Update check failed',
                detail: boundedError(update.error),
                progress: null, action: 'retry', actionLabel: 'Try again',
            };
        case 'idle':
        default:
            return {
                tone: 'neutral', title: 'Check for updates',
                detail: `Version ${version} is installed.`,
                progress: null, action: 'check', actionLabel: 'Check for updates',
            };
    }
}

export function createAboutSnapshot(update: UpdateState, version: string, isPackaged: boolean): AboutSnapshot {
    return { version, isPackaged, update, view: getAboutUpdateView(update, version, isPackaged) };
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** JSON for an inline script must not be able to close that script element. */
function serializeForScript(value: unknown): string {
    const serialized = JSON.stringify(value) ?? 'null';
    return serialized
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Build a self-contained, CSP-restricted About page. The initial snapshot is
 * embedded only as JSON and rendered with textContent; no updater text is ever
 * interpolated as HTML.
 */
export function buildAboutPageHtml(snapshot: AboutSnapshot, logoDataUri?: string): string {
    const nonce = randomBytes(16).toString('base64');
    const initial = serializeForScript(snapshot);
    const logo = logoDataUri
        ? `<img class="logo" src="${escapeHtml(logoDataUri)}" alt="AI Engineering Fluency logo" width="72" height="72" />`
        : '<div class="logo logo-fallback" aria-hidden="true">AI</div>';

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none';">
<title>About AI Engineering Fluency</title>
<style>
  :root { color-scheme: light dark; --bg: #f4f7fb; --panel: #ffffff; --fg: #172033; --muted: #647087;
          --border: #dce3ee; --accent: #2563eb; --accent-fg: #ffffff; --success: #18794e; --error: #c2413b; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111722; --panel: #1b2433; --fg: #edf2f9; --muted: #a7b3c5;
          --border: #344258; --accent: #79a8ff; --accent-fg: #102039; --success: #7ee2b8; --error: #ff9b94; } }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--fg);
         font: 14px/1.5 system-ui, "Segoe UI", sans-serif; }
  main { width: min(100%, 460px); margin: 0 auto; padding: 34px 28px 28px; }
  .header { text-align: center; }
  .logo { display: block; width: 72px; height: 72px; margin: 0 auto 16px; object-fit: contain;
          border-radius: 16px; box-shadow: 0 8px 24px #0002; }
  .logo-fallback { display: grid; place-items: center; background: var(--accent); color: var(--accent-fg);
                   font-size: 25px; font-weight: 700; }
  h1 { margin: 0; font-size: 25px; line-height: 1.2; letter-spacing: -.02em; }
  .subtitle { margin: 7px 0 0; color: var(--muted); }
  .version { display: inline-block; margin-top: 12px; padding: 3px 10px; border: 1px solid var(--border);
             border-radius: 999px; color: var(--muted); font-size: 12px; }
  .repository { display: inline-block; margin-top: 14px; color: var(--accent); text-decoration: none; }
  .repository:hover, .repository:focus { text-decoration: underline; }
  .card { margin-top: 28px; padding: 20px; background: var(--panel); border: 1px solid var(--border);
          border-radius: 12px; box-shadow: 0 8px 24px #0001; }
  .status-heading { display: flex; align-items: center; gap: 9px; }
  .status-dot { flex: 0 0 auto; width: 10px; height: 10px; border-radius: 50%; background: var(--muted); }
  .status[data-tone="busy"] .status-dot { background: var(--accent); animation: pulse 1.2s ease-in-out infinite; }
  .status[data-tone="success"] .status-dot { background: var(--success); }
  .status[data-tone="error"] .status-dot { background: var(--error); }
  h2 { margin: 0; font-size: 17px; line-height: 1.3; }
  #statusDetail { margin: 10px 0 0; color: var(--muted); overflow-wrap: anywhere; }
  .status[data-tone="error"] #statusDetail { color: var(--error); }
  progress { width: 100%; height: 8px; margin-top: 17px; accent-color: var(--accent); }
  .progress-text { margin-top: 5px; color: var(--muted); font-size: 12px; text-align: right; }
  button { width: 100%; margin-top: 18px; padding: 9px 14px; border: 1px solid var(--accent); border-radius: 7px;
           background: var(--accent); color: var(--accent-fg); font: 600 14px/1.4 system-ui, "Segoe UI", sans-serif;
           cursor: pointer; }
  button:hover:not(:disabled) { filter: brightness(1.08); }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  button:disabled { cursor: default; opacity: .6; }
  .footer { margin: 18px 0 0; color: var(--muted); font-size: 12px; text-align: center; }
  @keyframes pulse { 50% { opacity: .35; transform: scale(.75); } }
  @media (prefers-reduced-motion: reduce) {
    .status[data-tone="busy"] .status-dot { animation: none; }
  }
</style></head>
<body><main>
  <header class="header">
    ${logo}
    <h1>AI Engineering Fluency</h1>
    <p class="subtitle">Windows desktop app</p>
    <div class="version" id="version">Version ${escapeHtml(snapshot.version)}</div>
    <div><a class="repository" href="${escapeHtml(ABOUT_REPOSITORY_URL)}" target="_blank" rel="noopener noreferrer">View project on GitHub ↗</a></div>
  </header>
  <section class="card status" id="status" data-tone="neutral">
    <div id="statusLive" role="status" aria-live="polite" aria-atomic="true">
      <div class="status-heading"><span class="status-dot" aria-hidden="true"></span><h2 id="statusTitle"></h2></div>
      <p id="statusDetail"></p>
    </div>
    <progress id="updateProgress" max="100" value="0" aria-label="Update download progress" hidden></progress>
    <div class="progress-text" id="progressText" hidden></div>
    <button type="button" id="action" hidden></button>
  </section>
  <p class="footer">AI Engineering Fluency for Windows</p>
  <noscript><p class="footer">JavaScript is required to check for updates.</p></noscript>
</main>
<script nonce="${nonce}">
const api = window.about;
const $ = (id) => document.getElementById(id);
let snapshot = ${initial};
let pending = false;

function setTextIfChanged(id, value) {
  const element = $(id);
  if (element.textContent !== value) {
    element.textContent = value;
  }
}

function render(next) {
  if (!next || !next.view) { return; }
  snapshot = next;
  const view = next.view;
  $('version').textContent = 'Version ' + next.version;
  $('status').dataset.tone = view.tone;
  setTextIfChanged('statusTitle', view.title);
  setTextIfChanged('statusDetail', view.detail);
  const hasProgress = typeof view.progress === 'number';
  $('updateProgress').hidden = !hasProgress;
  $('progressText').hidden = !hasProgress;
  if (hasProgress) {
    $('updateProgress').value = view.progress;
    $('progressText').textContent = view.progress + '% downloaded';
  }
  const action = $('action');
  action.hidden = !view.action;
  action.textContent = view.actionLabel || '';
  action.dataset.action = view.action || '';
  action.disabled = pending || !view.action;
}

function localError(action) {
  const install = action === 'install';
  render({
    ...snapshot,
    view: {
      ...snapshot.view,
      tone: 'error',
      title: install ? 'Could not install the update' : 'Update check failed',
      detail: install ? 'The install request could not be completed. Try again.' : 'The update request could not be completed. Try again.',
      progress: null,
      action: install ? 'install' : 'retry',
      actionLabel: install ? 'Try install again' : 'Try again',
    },
  });
}

async function runAction() {
  const action = snapshot.view.action;
  if (!action || pending) { return; }
  pending = true;
  render(snapshot);
  try {
    const result = action === 'install' ? await api.install() : await api.check();
    if (result) { render(result); }
  } catch (_) {
    localError(action);
  } finally {
    pending = false;
    render(snapshot);
  }
}

$('action').addEventListener('click', () => { void runAction(); });
api.onStateChange((next) => { render(next); });
render(snapshot);
// The main process starts the check when the window opens. Load once more so a
// state change between HTML creation and preload startup is not missed.
void api.load().then((next) => { if (next) { render(next); } }).catch(() => {});
</script></body></html>`;
}
