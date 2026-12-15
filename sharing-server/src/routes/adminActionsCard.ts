import { escapeHtml as h } from './teamBreakdownPage.js';
import type { TeamBudgetStatus } from '../teamBudget.js';

/**
 * Admin action forms on /admin: set and clear the advisory team budget, send the weekly
 * digest now. These replace the former bearer-token admin API (PUT/DELETE /api/team/budget,
 * POST /api/admin/digest/send): admin actions are taken only from a signed-in browser
 * session, so no API token (GitHub or server-issued) can ever reach them.
 *
 * Every form posts same-origin with the session's CSRF token (csrfTokenForSession); the
 * routes in dashboard.ts re-check the session, the request's origin, the token and the
 * admin role server-side before acting.
 */

export interface AdminActionsCardOptions {
	csrfToken: string;
	nonce: string;
	/** UTC month (YYYY-MM) the forms default to. */
	monthKey: string;
	/** The active budget for `monthKey`, to pre-fill the form; null when none is set. */
	budget: TeamBudgetStatus | null;
	/** Whether DIGEST_WEBHOOK_URL is configured (the send button is disabled otherwise). */
	digestConfigured: boolean;
	/** Result of the action just taken, shown at the top of the card. */
	notice?: string;
	error?: string;
}

function styles(nonce: string): string {
	const nonceAttr = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '');
	return `<style nonce="${nonceAttr}">
  #admin-actions-card form { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: flex-end; margin: 8px 0 16px; }
  #admin-actions-card label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: #8b949e; }
  #admin-actions-card input, #admin-actions-card select { background: #0d1117; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 5px 8px; font: inherit; }
  #admin-actions-card button { background: #21262d; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; }
  #admin-actions-card button.primary { background: #238636; border-color: #238636; color: #fff; }
  #admin-actions-card button:disabled { opacity: .5; cursor: default; }
  #admin-actions-card .admin-action-notice { color: #3fb950; }
  #admin-actions-card .admin-action-error { color: #f85149; }
  #admin-actions-card h4 { margin: 12px 0 0; }
</style>`;
}

/** The admin actions card. All values are escaped; the CSRF token is the only secret-ish value and is per-session. */
export function renderAdminActionsCard(o: AdminActionsCardOptions): string {
	const csrf = `<input type="hidden" name="csrf" value="${h(o.csrfToken)}">`;
	const kind = o.budget?.kind === 'cost' ? 'cost_usd' : 'tokens';
	const option = (value: string, label: string) => `<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`;
	const kindSelect = (id: string) => `<select name="kind" id="${id}">${option('tokens', 'Tokens')}${option('cost_usd', 'Estimated cost (USD)')}</select>`;
	const status = o.error
		? `<p class="admin-action-error" role="alert">${h(o.error)}</p>`
		: o.notice ? `<p class="admin-action-notice" role="status">${h(o.notice)}</p>` : '';
	return `
${styles(o.nonce)}
<div class="card" id="admin-actions-card">
  <div class="card-header"><h3>Admin actions</h3></div>
  ${status}
  <h4>Set the team budget</h4>
  <form method="post" action="/admin/team-budget">
    ${csrf}
    <label for="budget-month">Month (UTC)<input type="month" id="budget-month" name="monthKey" value="${h(o.monthKey)}" required></label>
    <label for="budget-kind">Kind${kindSelect('budget-kind')}</label>
    <label for="budget-limit">Limit<input type="number" id="budget-limit" name="limit" min="0" step="any" required${o.budget ? ` value="${o.budget.limit}"` : ''}></label>
    <label for="budget-warning">Warning at %<input type="number" id="budget-warning" name="warningPct" min="1" max="100" step="any" placeholder="default"${o.budget ? ` value="${o.budget.warningThresholdPct}"` : ''}></label>
    <label for="budget-exceeded">Exceeded at %<input type="number" id="budget-exceeded" name="exceededPct" min="1" max="100" step="any" placeholder="default"${o.budget ? ` value="${o.budget.exceededThresholdPct}"` : ''}></label>
    <button type="submit" class="primary">Save budget</button>
  </form>
  <h4>Clear the team budget</h4>
  <form method="post" action="/admin/team-budget/clear">
    ${csrf}
    <label for="clear-month">Month (UTC)<input type="month" id="clear-month" name="monthKey" value="${h(o.monthKey)}" required></label>
    <label for="clear-kind">Kind${kindSelect('clear-kind')}</label>
    <button type="submit">Clear budget</button>
  </form>
  <h4>Weekly digest</h4>
  <form method="post" action="/admin/digest/send">
    ${csrf}
    <button type="submit"${o.digestConfigured ? '' : ' disabled'}>Send the weekly digest now</button>
  </form>
  <p class="team-muted">${o.digestConfigured
		? 'Sends the team-aggregate digest to the configured webhook now.'
		: 'Set <code>DIGEST_WEBHOOK_URL</code> on the server to enable the digest.'}
    The budget is advisory only. Admin actions are available only here, from a signed-in session; API tokens cannot perform them.</p>
</div>`;
}
