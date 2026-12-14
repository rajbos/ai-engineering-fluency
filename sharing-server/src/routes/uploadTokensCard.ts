/**
 * The "Upload tokens" card on a member's own /dashboard: create, list and revoke the
 * server-issued tokens that clients send as `Authorization: Bearer`. Owner-only content;
 * rendered only for the signed-in user's own tokens.
 *
 * Forms post to the cookie-authenticated routes in dashboard.ts and carry the per-session
 * CSRF token. A freshly created token is rendered once, in the response to its create
 * request, and is never stored or shown again.
 */
import type { UploadTokenSummary } from '../uploadTokens.js';
import { MAX_UPLOAD_TOKEN_LABEL_LENGTH, UPLOAD_TOKEN_EXPIRY_CHOICES_DAYS } from '../config.js';

export interface UploadTokensCardOptions {
	tokens: UploadTokenSummary[];
	csrfToken: string;
	nonce: string;
	/** The token just created, shown once. */
	newToken?: { token: string; label: string; expiresAt: string | null };
	/** A validation problem with the last create request. */
	error?: string;
	/** A short confirmation, e.g. after a revoke. */
	notice?: string;
	/** Set when the server cannot honour this user's tokens until they sign in again (org check). */
	reauthRequired?: boolean;
	/** Whether this server still accepts raw GitHub tokens (ALLOW_GITHUB_TOKEN_UPLOADS). */
	githubTokensAllowed: boolean;
}

function esc(value: unknown): string {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function day(value: string | null): string {
	return value ? esc(value.slice(0, 10)) : '—';
}

const CARD_CSS = `
  .ut-card form.ut-create { display: flex; gap: 8px; flex-wrap: wrap; align-items: flex-end; margin-top: 12px; }
  .ut-card label { display: flex; flex-direction: column; gap: 4px; color: #8b949e; font-size: 0.8rem; }
  .ut-card input[type=text], .ut-card select { background: #0d1117; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 6px 8px; font-size: 0.9rem; }
  .ut-card button { background: #21262d; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 0.85rem; }
  .ut-card button:hover { background: #30363d; }
  .ut-card button.ut-danger { color: #f85149; }
  .ut-card table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 0.85rem; }
  .ut-card th, .ut-card td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #21262d; }
  .ut-card th { color: #8b949e; font-weight: 500; }
  .ut-card .ut-new { background: #0f2d1a; border: 1px solid #2ea043; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
  .ut-card .ut-new code { display: block; word-break: break-all; font-size: 0.95rem; padding: 8px; background: #0d1117; border-radius: 6px; margin: 8px 0; user-select: all; }
  .ut-card .ut-error { color: #f85149; margin: 8px 0; }
  .ut-card .ut-muted { color: #8b949e; font-size: 0.85rem; }
`;

/** Renders the card. Every user-supplied value (labels) is escaped. */
export function renderUploadTokensCard(opts: UploadTokensCardOptions): string {
	const csrf = `<input type="hidden" name="csrf" value="${esc(opts.csrfToken)}">`;
	const newTokenHtml = opts.newToken ? `
  <div class="ut-new" role="status">
    <strong>Copy your new upload token "${esc(opts.newToken.label)}" now.</strong> It is shown only once.
    <code id="ut-new-token">${esc(opts.newToken.token)}</code>
    <span class="ut-muted">Paste it into your client: in VS Code run <em>AI Engineering Fluency: Set Team Server Upload Token</em>;
    in the desktop app use the team server settings; for the GitHub Action store it as a repository secret and pass it as
    <code style="display:inline;padding:0 4px">sharing-server-token</code>.${opts.newToken.expiresAt ? ` Expires ${day(opts.newToken.expiresAt)}.` : ''}</span>
  </div>` : '';
	const rows = opts.tokens.map((t) => `
      <tr>
        <td>${esc(t.label)}</td>
        <td><code>${esc(t.hint)}…</code></td>
        <td>${day(t.createdAt)}</td>
        <td>${day(t.lastUsedAt)}</td>
        <td>${t.expiresAt ? `${day(t.expiresAt)}${t.expired ? ' (expired)' : ''}` : 'Never'}</td>
        <td>
          <form method="post" action="/dashboard/upload-tokens/${t.id}/revoke">
            ${csrf}
            <button type="submit" class="ut-danger">Revoke</button>
          </form>
        </td>
      </tr>`).join('');
	const expiryOptions = [
		...UPLOAD_TOKEN_EXPIRY_CHOICES_DAYS.map((d) => `<option value="${d}"${d === 90 ? ' selected' : ''}>${d} days</option>`),
		'<option value="never">Never</option>',
	].join('');
	return `
<style nonce="${esc(opts.nonce)}">${CARD_CSS}</style>
<div class="card ut-card" id="upload-tokens">
  <div class="card-header"><h3>Upload tokens</h3></div>
  ${newTokenHtml}
  ${opts.notice ? `<p class="ut-muted" role="status">${esc(opts.notice)}</p>` : ''}
  ${opts.error ? `<p class="ut-error" role="alert">${esc(opts.error)}</p>` : ''}
  ${opts.reauthRequired ? `<p class="ut-error">Your organization membership needs to be confirmed again before your tokens work: <a href="/auth/logout">sign out</a> and sign in again.</p>` : ''}
  <p class="ut-muted">
    Clients upload with a token created here, not with your GitHub account. Create one per device or
    workflow, and revoke it when you no longer use it. Tokens can upload and read your own data and the
    team aggregate; they cannot use admin functions.
    ${opts.githubTokensAllowed ? 'This server still accepts GitHub sign-in tokens from older clients for now.' : ''}
  </p>
  <form class="ut-create" method="post" action="/dashboard/upload-tokens">
    ${csrf}
    <label>Name
      <input type="text" name="label" required maxlength="${MAX_UPLOAD_TOKEN_LABEL_LENGTH}" placeholder="work laptop">
    </label>
    <label>Expires
      <select name="expires">${expiryOptions}</select>
    </label>
    <button type="submit">Create token</button>
  </form>
  ${opts.tokens.length > 0 ? `
  <table>
    <thead><tr><th>Name</th><th>Token</th><th>Created</th><th>Last used</th><th>Expires</th><th></th></tr></thead>
    <tbody>${rows}
    </tbody>
  </table>` : '<p class="ut-muted">You have no upload tokens yet.</p>'}
</div>`;
}
