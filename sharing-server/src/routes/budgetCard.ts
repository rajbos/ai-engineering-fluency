import { escapeHtml as h } from './teamBreakdownPage.js';
import type { TeamBudgetStatus, TeamBudgetMemberProximity } from '../teamBudget.js';

/**
 * "Team budget" cards (issue #2804, team side). The member card shows the team aggregate
 * only and renders nothing when no budget is set (same rule as the local hosts); the
 * admin card additionally carries the named per-member proximity table and is rendered
 * only on /admin behind the server-side admin check (sharing-server/AGENTS.md).
 */

/** Compact amount: tokens get K/M/B suffixes, cost gets a $ prefix (mirrors src/budgets.ts formatBudgetAmount). */
function formatAmount(kind: 'tokens' | 'cost', value: number): string {
	if (kind === 'cost') {
		return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	}
	if (!Number.isFinite(value) || value < 0) { return '0'; }
	if (value >= 1_000_000_000) { return `${(value / 1_000_000_000).toFixed(1)}B`; }
	if (value >= 1_000_000) { return `${(value / 1_000_000).toFixed(1)}M`; }
	if (value >= 1_000) { return `${(value / 1_000).toFixed(1)}K`; }
	return value.toLocaleString('en-US');
}

function budgetStyles(nonce: string): string {
	const nonceAttr = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '');
	return `<style nonce="${nonceAttr}">
  .budget-state-ok { color: #3fb950; }
  .budget-state-warning { color: #e3b341; }
  .budget-state-exceeded { color: #f85149; }
  .budget-card meter { width: 100%; accent-color: #58a6ff; }
</style>`;
}

function adminBudgetStyles(nonce: string): string {
	const nonceAttr = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '');
	return `<style nonce="${nonceAttr}">
  #admin-budget-members td, #admin-budget-members th { font-variant-numeric: tabular-nums; }
  #admin-budget-members a { color: #58a6ff; text-decoration: none; }
</style>`;
}

/**
 * Member-safe card: team-aggregate spent vs limit for the month. Returns '' when no
 * budget is set, so hosts render nothing (same rule as the local budget status bar).
 */
export function renderBudgetCard(budget: TeamBudgetStatus | null, nonce: string): string {
	if (!budget) { return ''; }
	const spent = formatAmount(budget.kind, budget.spent);
	const limit = formatAmount(budget.kind, budget.limit);
	return `
${budgetStyles(nonce)}
<section class="card budget-card" id="team-budget-card" aria-labelledby="team-budget-heading">
  <div class="card-header"><h3 id="team-budget-heading">Team budget</h3><span class="pill budget-state-${budget.state}">${budget.state}</span></div>
  <div class="stat-grid">
    <div class="stat-card"><div class="label">Team spent in ${h(budget.monthKey)} (UTC)</div><div class="value team-value">${spent} / ${limit}</div></div>
    <div class="stat-card"><div class="label">Budget used</div><div class="value">${budget.pct.toFixed(1)}%</div></div>
  </div>
  <meter min="0" max="100" value="${Math.min(100, Math.max(0, budget.pct))}" aria-label="Team budget used: ${budget.pct.toFixed(1)} percent">${budget.pct.toFixed(1)}%</meter>
  <p class="team-muted">Advisory monthly team budget set by an admin (warning at ${budget.warningThresholdPct}%, exceeded at ${budget.exceededThresholdPct}%).
    Cost figures are the uploaders' own estimates. GitHub's native Copilot spend budgets remain the enforced ceiling; per-member proximity is visible to admins only.</p>
</section>`;
}

/**
 * Admin-only card on /admin: the team budget plus the named per-member proximity table.
 * Never rendered on member pages — the data-separation contract keeps named detail on
 * admin-only surfaces.
 */
export function renderAdminBudgetCard(
	monthKey: string,
	budget: TeamBudgetStatus | null,
	members: TeamBudgetMemberProximity[],
	nonce: string,
): string {
	if (!budget) {
		return `
<div class="card budget-card" id="admin-budget-card">
  <div class="card-header"><h3>Team budget</h3></div>
  <p class="team-muted">No team budget set for ${h(monthKey)} (UTC). An admin can set one with
    <code>PUT /api/team/budget</code> (<code>{ kind: "tokens"|"cost_usd", limit, warningPct?, exceededPct? }</code>)
    and clear it with <code>DELETE /api/team/budget?kind=…</code>. The budget is advisory only.</p>
</div>`;
	}
	const rows = members.map(m => `<tr>
  <th scope="row"><a href="https://github.com/${h(m.login)}" target="_blank" rel="noopener">${h(m.login)}</a></th>
  <td>${formatAmount(budget.kind, m.spent)}</td>
  <td>${m.pct.toFixed(1)}%</td>
</tr>`).join('');
	return `
${budgetStyles(nonce)}
${adminBudgetStyles(nonce)}
<div class="card budget-card" id="admin-budget-card">
  <div class="card-header"><h3>Team budget — ${h(monthKey)} (UTC)</h3><span class="pill budget-state-${budget.state}">${budget.state}</span></div>
  <div class="stat-grid">
    <div class="stat-card"><div class="label">Team spent</div><div class="value">${formatAmount(budget.kind, budget.spent)} / ${formatAmount(budget.kind, budget.limit)}</div></div>
    <div class="stat-card"><div class="label">Budget used</div><div class="value">${budget.pct.toFixed(1)}%</div></div>
  </div>
  <p class="team-muted">Advisory only — change with <code>PUT /api/team/budget</code>, clear with <code>DELETE /api/team/budget?kind=…</code>.
    Warning at ${budget.warningThresholdPct}%, exceeded at ${budget.exceededThresholdPct}%. Per-member proximity below is visible to admins only.</p>
  <div class="table-scroll"><table id="admin-budget-members" class="sticky-first">
    <caption>Member spend vs the active team budget for ${h(monthKey)}, sorted by percentage used. Administrators only.</caption>
    <thead><tr><th scope="col">Login</th><th scope="col">Spent</th><th scope="col">% of budget</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="3">No uploads this month.</td></tr>'}</tbody>
  </table></div>
</div>`;
}
