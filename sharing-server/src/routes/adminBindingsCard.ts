import { escapeHtml as h } from './teamBreakdownPage.js';
import type { AdminBindingRow } from '../db.js';

/**
 * "Admin bindings" card: which numeric GitHub user ID claimed each ADMIN_GITHUB_LOGINS
 * entry (trust on first use) and when, plus any IDs pinned via ADMIN_GITHUB_IDS. Lets the
 * operator see who holds the admin role by immutable ID, not just by login. Rendered only
 * on /admin behind the server-side admin check (sharing-server/AGENTS.md).
 */
export function renderAdminBindingsCard(bindings: AdminBindingRow[], pinnedIds: number[]): string {
	const rows = bindings.length > 0
		? bindings.map(b => `
      <tr>
        <td>${h(b.login)}</td>
        <td>${h(String(b.github_id))}</td>
        <td>${h(b.bound_at)} UTC</td>
      </tr>`).join('')
		: '<tr><td colspan="3">No admin login is bound yet. A login listed in ADMIN_GITHUB_LOGINS is bound on its first sign-in.</td></tr>';
	const pinned = pinnedIds.length > 0
		? `<p>Pinned by ID (ADMIN_GITHUB_IDS): ${pinnedIds.map(id => h(String(id))).join(', ')}</p>`
		: '';
	return `
<div class="card" id="admin-bindings">
  <div class="card-header"><h3>Admin bindings</h3></div>
  <p>Each login in ADMIN_GITHUB_LOGINS grants admin only to the GitHub account (numeric user ID) that first signed in with it.</p>
  <div class="table-scroll">
  <table>
    <thead><tr><th>Login</th><th>Bound GitHub user ID</th><th>Bound at</th></tr></thead>
    <tbody>${rows}
    </tbody>
  </table>
  </div>
  ${pinned}
</div>`;
}
