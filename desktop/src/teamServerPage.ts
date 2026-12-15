/**
 * HTML for the Team Server settings window. Static markup plus an inline script that talks to
 * the main process only through the `window.teamServer` bridge (teamServerPreload.ts).
 */

import { randomBytes } from 'crypto';

const PROFILE_OPTIONS: Array<{ value: string; label: string }> = [
    { value: 'teamAnonymized', label: 'Team, anonymized: hashed workspace/machine IDs, no names' },
    { value: 'teamPseudonymous', label: 'Team, pseudonymous: hashed IDs, names only if allowed below' },
    { value: 'teamIdentified', label: 'Team, identified: hashed IDs, names only if allowed below' },
    { value: 'soloFull', label: 'Personal server: raw IDs and names' },
];

export function buildTeamServerPageHtml(dark: boolean): string {
    // The inline script runs only with this per-page nonce, like every other panel (WV-03).
    const nonce = randomBytes(16).toString('base64');
    const options = PROFILE_OPTIONS.map(o => `<option value="${o.value}">${o.label}</option>`).join('');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Team Server</title>
<style>
  :root { color-scheme: ${dark ? 'dark' : 'light'}; --bg: ${dark ? '#1f1f1f' : '#ffffff'}; --fg: ${dark ? '#cccccc' : '#1f1f1f'};
          --muted: ${dark ? '#9d9d9d' : '#616161'}; --border: ${dark ? '#3c3c3c' : '#d0d0d0'}; --accent: #0078d4;
          --ok: ${dark ? '#89d185' : '#2e7d32'}; --err: ${dark ? '#f48771' : '#c62828'}; }
  body { font: 13px/1.45 system-ui, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); margin: 0; padding: 20px 24px; }
  h1 { font-size: 18px; margin: 0 0 4px; } p.lead { color: var(--muted); margin: 0 0 16px; }
  fieldset { border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; margin: 0 0 14px; }
  legend { padding: 0 6px; font-weight: 600; }
  label { display: block; margin: 8px 0 3px; } label.inline { display: flex; gap: 8px; align-items: center; }
  input[type=text], input[type=url], input[type=number], input[type=password], select { width: 100%; box-sizing: border-box; padding: 5px 7px;
          background: var(--bg); color: var(--fg); border: 1px solid var(--border); border-radius: 4px; font: inherit; }
  .hint { color: var(--muted); font-size: 12px; margin-top: 3px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
  button { font: inherit; padding: 5px 12px; border-radius: 4px; border: 1px solid var(--border); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
  .code { font: 600 20px/1 ui-monospace, Consolas, monospace; letter-spacing: 2px; user-select: all; -webkit-user-select: all; cursor: text; }
  #copyMsg { color: var(--ok); }
  #status.ok, #saveMsg.ok, #uploadTokenMsg.ok { color: var(--ok); } #status.error, #saveMsg.error, #uploadTokenMsg.error { color: var(--err); }
  dl.result { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 8px 0 0; }
  dl.result dt { color: var(--muted); } dl.result dd { margin: 0; overflow-wrap: anywhere; }
</style></head>
<body>
<h1>Team Server</h1>
<p class="lead">Upload this machine's daily usage rollups to a self-hosted AI Engineering Fluency sharing server,
the same data the VS Code extension's Team Server sync sends. Session content is never uploaded.</p>

<fieldset><legend>Server</legend>
  <label class="inline"><input type="checkbox" id="enabled"> Upload to a team server</label>
  <label for="endpointUrl">Server URL</label>
  <input type="url" id="endpointUrl" placeholder="https://fluency.example.com" spellcheck="false">
  <label for="sharingProfile">Sharing profile</label>
  <select id="sharingProfile">${options}</select>
  <label class="inline"><input type="checkbox" id="shareWorkspaceMachineNames"> Include workspace and machine names (pseudonymous/identified profiles only)</label>
  <label for="datasetId">Dataset ID</label>
  <input type="text" id="datasetId" spellcheck="false">
  <div class="hint">Keep this the same as the extension's <code>backend.datasetId</code> if both upload to one server.</div>
  <label for="lookbackDays">Lookback (days)</label>
  <input type="number" id="lookbackDays" min="1" max="90">
  <div class="row"><button class="primary" id="save">Save</button><span id="saveMsg"></span></div>
</fieldset>

<fieldset><legend>Upload token</legend>
  <div id="uploadTokenState">No upload token set.</div>
  <label for="uploadToken">Paste an upload token</label>
  <input type="password" id="uploadToken" autocomplete="off" spellcheck="false" placeholder="aef_…">
  <div class="hint">Create one on your team server's dashboard under <b>Upload tokens</b>. It is stored encrypted with the
  operating system's credential store and is sent instead of your GitHub sign-in, which many servers no longer accept.</div>
  <div class="row"><button class="primary" id="saveUploadToken">Save token</button><button id="clearUploadToken" hidden>Remove token</button><span id="uploadTokenMsg" role="status" aria-live="polite"></span></div>
</fieldset>

<fieldset><legend>GitHub account (older servers)</legend>
  <div id="account">Not signed in.</div>
  <div id="device" hidden><p>Enter this code on the GitHub page that just opened:</p><div class="row"><div class="code" id="userCode"></div><button id="copyCode" aria-label="Copy the GitHub device code">Copy</button><span id="copyMsg" role="status" aria-live="polite"></span></div></div>
  <div class="row"><button id="signIn">Sign in with GitHub</button><button id="signOut" hidden>Sign out</button></div>
  <div class="hint" id="signInHint"></div>
</fieldset>

<fieldset><legend>Sync</legend>
  <div id="status">—</div>
  <dl class="result">
    <dt>Last attempt</dt><dd id="lastAttempt">Never</dd>
    <dt>Last successful upload</dt><dd id="lastSuccess">Never</dd>
    <dt>Result</dt><dd id="lastMessage">—</dd>
  </dl>
  <div class="row"><button id="syncNow">Upload now</button></div>
</fieldset>

<script nonce="${nonce}">
const api = window.teamServer;
const $ = (id) => document.getElementById(id);
function fmtTime(ms) { return ms ? new Date(ms).toLocaleString() : ''; }
function renderStatus(s) {
  const el = $('status');
  const labels = { disabled: 'Upload is off.', 'signed-out': 'Paste an upload token or sign in with GitHub to upload.', idle: 'Waiting for the first upload.', syncing: 'Uploading…', ok: 'Last upload succeeded.', error: 'Last upload failed.' };
  el.className = s.state === 'ok' ? 'ok' : s.state === 'error' ? 'error' : '';
  el.textContent = labels[s.state] || s.state;
  $('lastAttempt').textContent = fmtTime(s.lastAttemptAt) || 'Never';
  $('lastSuccess').textContent = fmtTime(s.lastSyncAt) || 'Never';
  $('lastMessage').style.color = s.state === 'error' ? 'var(--err)' : '';
  $('lastMessage').textContent = s.message || '—';
  $('syncNow').disabled = s.state === 'disabled' || s.state === 'signed-out' || s.state === 'syncing';
}
function renderAccount(data) {
  const login = data.status.githubLogin;
  $('account').textContent = data.signedIn ? (login ? 'Signed in as ' + login + '.' : 'Signed in.') : 'Not signed in.';
  if (data.signedIn) { $('device').hidden = true; }
  $('signIn').hidden = data.signedIn; $('signOut').hidden = !data.signedIn;
  $('signIn').disabled = !data.signInConfigured;
  $('signInHint').textContent = data.signInConfigured ? '' : 'GitHub sign-in is not configured in this build (no OAuth client ID).';
}
// The form is filled from the stored settings only when the window opens and after a save.
// Status pushes (sign-in finished, an upload ran) must never repaint it: that used to wipe
// what the user had typed but not yet saved, so the next Save stored the empty defaults.
function renderSettings(st) {
  $('enabled').checked = st.enabled; $('endpointUrl').value = st.endpointUrl; $('sharingProfile').value = st.sharingProfile;
  $('shareWorkspaceMachineNames').checked = st.shareWorkspaceMachineNames; $('datasetId').value = st.datasetId; $('lookbackDays').value = st.lookbackDays;
}
function renderUploadToken(data) {
  $('uploadTokenState').textContent = data.uploadTokenSet ? 'An upload token is set; uploads use it.' : 'No upload token set.';
  $('clearUploadToken').hidden = !data.uploadTokenSet;
}
function renderLive(data) { renderUploadToken(data); renderAccount(data); renderStatus(data.status); }
async function refreshLive() { renderLive(await api.load()); }
async function loadAll() { const data = await api.load(); renderSettings(data.settings); renderLive(data); }
// An edit after a save makes the old "Saved." confirmation stale.
document.querySelectorAll('fieldset input:not(#uploadToken), fieldset select').forEach((el) => el.addEventListener('input', () => { $('saveMsg').textContent = ''; }));
$('save').onclick = async () => {
  $('save').disabled = true;
  try {
    const result = await api.save({
      enabled: $('enabled').checked, endpointUrl: $('endpointUrl').value, sharingProfile: $('sharingProfile').value,
      shareWorkspaceMachineNames: $('shareWorkspaceMachineNames').checked, datasetId: $('datasetId').value, lookbackDays: Number($('lookbackDays').value),
    });
    if (!result || result.error) {
      $('saveMsg').className = 'error';
      $('saveMsg').textContent = (result && result.error) || 'Could not save the settings.';
      return; // keep what the user typed so they can fix it
    }
    const data = await api.load();
    renderSettings(data.settings); renderLive(data);
    $('saveMsg').className = 'ok';
    $('saveMsg').textContent = data.settings.enabled
      ? 'Saved.'
      : 'Saved. Uploading is off until you tick “Upload to a team server”.';
  } catch (e) {
    $('saveMsg').className = 'error';
    $('saveMsg').textContent = 'Could not save the settings: ' + String(e && e.message || e);
  } finally {
    $('save').disabled = false;
  }
};
function showUploadTokenMsg(kind, text) { $('uploadTokenMsg').className = kind; $('uploadTokenMsg').textContent = text; }
$('uploadToken').addEventListener('input', () => showUploadTokenMsg('', ''));
$('saveUploadToken').onclick = async () => {
  const value = $('uploadToken').value;
  // Clear the field at once: the token stays in main's encrypted store, never in this page.
  $('uploadToken').value = '';
  $('saveUploadToken').disabled = true;
  try {
    const result = await api.setUploadToken(value);
    if (result && result.error) { showUploadTokenMsg('error', result.error); return; }
    showUploadTokenMsg('ok', (result && result.notice) || 'Saved.');
    await refreshLive();
  } catch (e) {
    showUploadTokenMsg('error', 'Could not save the token: ' + String(e && e.message || e));
  } finally {
    $('saveUploadToken').disabled = false;
  }
};
$('clearUploadToken').onclick = async () => { await api.clearUploadToken(); showUploadTokenMsg('ok', 'Removed.'); await refreshLive(); };
$('signIn').onclick = async () => {
  $('signIn').disabled = true;
  try {
    const prompt = await api.signIn();
    $('userCode').textContent = prompt.userCode; $('device').hidden = false;
    await copyCode();
  } catch (e) { $('signInHint').textContent = String(e && e.message || e); }
  finally { $('signIn').disabled = false; }
};
let copyMsgTimer;
async function copyCode() {
  const ok = await api.copyDeviceCode();
  $('copyMsg').textContent = ok ? 'Copied to clipboard.' : 'Could not copy; select the code instead.';
  clearTimeout(copyMsgTimer);
  copyMsgTimer = setTimeout(() => { $('copyMsg').textContent = ''; }, 4000);
}
$('copyCode').onclick = () => { void copyCode(); };
$('signOut').onclick = async () => { await api.signOut(); await refreshLive(); };
$('syncNow').onclick = async () => { await api.syncNow(); };
api.onStatus(() => { void refreshLive(); });
void loadAll();
</script>
</body></html>`;
}
