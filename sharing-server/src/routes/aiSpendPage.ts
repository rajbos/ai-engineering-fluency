/**
 * The dashboard's "AI spend" panel: per-repository team aggregates reported by the GitHub
 * Action (POST /api/repos/:owner/:repo/ai-spend — docs/specs/pr-ai-cost-action.md), for one
 * UTC month.
 *
 * Projection follows sharing-server/AGENTS.md exactly like the Team Insights breakdowns:
 * repository labels appear only as team aggregates with a distinct-uploader count, plus the
 * authenticated viewer's own totals and share. No peer rows, logins, avatars or per-peer
 * series ever reach this renderer — the db query for the breakdown returns sums only.
 */
import type { RepoAiSpendBreakdownRow, RepoAiSpendRow } from '../db.js';
import { shiftPeriod } from '../validation/aiSpendSchema.js';

/** One table row: the team aggregate for a repo plus the viewer's own share of the cost. */
export interface AiSpendRow extends RepoAiSpendBreakdownRow {
	ownCostUsd: number;
	ownSharePercent: number | null;
}

export interface AiSpendPageData {
	period: string;
	prevPeriod: string;
	nextPeriod: string;
	rows: AiSpendRow[];
	totals: {
		repos: number;
		sessions: number;
		interactions: number;
		tokens: number;
		estimatedCostUsd: number;
		copilotCredits: number;
		corrections: number;
		workItems: number;
	};
}

/** Combine the team breakdown with the viewer's own rows into the page data. Pure. */
export function buildAiSpendPageData(breakdown: RepoAiSpendBreakdownRow[], ownRows: RepoAiSpendRow[], period: string): AiSpendPageData {
	const ownByRepo = new Map(ownRows.map(r => [`${r.owner}/${r.repo}`, r]));
	const rows: AiSpendRow[] = breakdown.map(row => {
		const key = `${row.owner}/${row.repo}`;
		const own = ownByRepo.get(key);
		const ownCostUsd = own?.estimated_cost_usd ?? 0;
		return {
			...row,
			ownCostUsd,
			ownSharePercent: row.estimatedCostUsd > 0 ? (ownCostUsd / row.estimatedCostUsd) * 100 : null,
		};
	});
	// Per-repo uploader counts cannot be summed into a cross-repo distinct count, so the
	// headline shows the repo count and each row keeps its own uploader count.
	const totals = {
		repos: breakdown.length,
		sessions: breakdown.reduce((sum, r) => sum + r.sessions, 0),
		interactions: breakdown.reduce((sum, r) => sum + r.interactions, 0),
		tokens: breakdown.reduce((sum, r) => sum + r.tokens, 0),
		estimatedCostUsd: breakdown.reduce((sum, r) => sum + r.estimatedCostUsd, 0),
		copilotCredits: breakdown.reduce((sum, r) => sum + r.copilotCredits, 0),
		corrections: breakdown.reduce((sum, r) => sum + r.corrections, 0),
		workItems: breakdown.reduce((sum, r) => sum + r.workItems, 0),
	};
	return {
		period,
		prevPeriod: shiftPeriod(period, -1),
		nextPeriod: shiftPeriod(period, 1),
		rows,
		totals,
	};
}

function h(text: unknown): string {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

const REPO_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

function exact(n: number): string {
	return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function usd(n: number): string {
	return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function percent(n: number | null): string {
	return n === null ? '—' : `${n.toFixed(1)}%`;
}

/** `nonce` is the request's CSP nonce for the inline style block. */
export function renderAiSpendPage(data: AiSpendPageData, nonce: string): string {
	const nonceAttr = nonce.replace(/[^A-Za-z0-9+/=_-]/g, '');
	const rows = data.rows.map(row => {
		const label = `${row.owner}/${row.repo}`;
		const safe = REPO_SLUG.test(row.owner) && REPO_SLUG.test(row.repo) && !row.repo.endsWith('.') && !row.repo.endsWith('-');
		const repoCell = safe
			? `<a href="https://github.com/${h(label)}" rel="noopener noreferrer">${h(label)}</a>`
			: h(label);
		return `<tr>
  <th scope="row">${repoCell}</th>
  <td>${row.sessions}</td>
  <td>${exact(row.interactions)}</td>
  <td>${exact(row.tokens)}</td>
  <td>${usd(row.estimatedCostUsd)}</td>
  <td>${exact(row.copilotCredits)}</td>
  <td>${row.corrections}</td>
  <td>${row.workItems}</td>
  <td>${row.uploaders}</td>
  <td>${percent(row.ownSharePercent)}</td>
</tr>`;
	}).join('\n');

	const table = data.rows.length === 0
		? `<p class="team-muted">No AI-spend reports for ${h(data.period)} yet. Reports arrive when a repository runs the
<a href="https://github.com/rajbos/ai-engineering-fluency/tree/main/github-action">PR AI cost action</a> in <code>report</code> or <code>both</code> mode.</p>`
		: `<div class="table-scroll"><table id="ai-spend-table">
<thead><tr>
  <th scope="col">Repository</th><th scope="col">Sessions</th><th scope="col">Interactions</th><th scope="col">Tokens</th>
  <th scope="col">Est. cost</th><th scope="col">AI credits</th><th scope="col">Corrections</th><th scope="col">Work items</th>
  <th scope="col">Uploaders</th><th scope="col">Your share</th>
</tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr>
  <th scope="row">Team total (${data.totals.repos} repo${data.totals.repos === 1 ? '' : 's'})</th>
  <td>${data.totals.sessions}</td>
  <td>${exact(data.totals.interactions)}</td>
  <td>${exact(data.totals.tokens)}</td>
  <td>${usd(data.totals.estimatedCostUsd)}</td>
  <td>${exact(data.totals.copilotCredits)}</td>
  <td>${data.totals.corrections}</td>
  <td>${data.totals.workItems}</td>
  <td>—</td><td>—</td>
</tr></tfoot>
</table></div>`;

	return `<div class="card ai-spend-page">
  <div class="card-header">
    <h2>AI spend by repository</h2>
    <nav class="period-nav" aria-label="Period">
      <a href="?period=${h(data.prevPeriod)}" aria-label="Previous month">‹ ${h(data.prevPeriod)}</a>
      <strong aria-current="page">${h(data.period)}</strong>
      <a href="?period=${h(data.nextPeriod)}" aria-label="Next month">${h(data.nextPeriod)} ›</a>
    </nav>
  </div>
  <div class="stat-grid">
    <div class="stat-card"><div class="label">Estimated cost (team)</div><div class="value">${usd(data.totals.estimatedCostUsd)}</div></div>
    <div class="stat-card"><div class="label">Copilot AI credits (team)</div><div class="value">${exact(data.totals.copilotCredits)}</div></div>
    <div class="stat-card"><div class="label">Tokens (team)</div><div class="value">${exact(data.totals.tokens)}</div></div>
    <div class="stat-card"><div class="label">Agent sessions (team)</div><div class="value">${data.totals.sessions}</div></div>
  </div>
  ${table}
  <p class="team-muted">Repo-level aggregates reported by the <a href="https://github.com/rajbos/ai-engineering-fluency/tree/main/github-action">PR AI cost GitHub Action</a>
  (<code>POST /api/repos/:owner/:repo/ai-spend</code>). Costs are estimates from the bundled public price list; AI credits include exact Copilot
  billing and, when enabled, cloud-agent credits from the agents API. "Your share" is your own reported cost as a percentage of the repo's team total.
  Per-PR figures are available via <code>GET /api/repos/:owner/:repo/ai-spend?period=…&amp;pr=N</code>.</p>
</div>
<style nonce="${nonceAttr}">
  .ai-spend-page h2 { margin: 0; }
  .ai-spend-page .period-nav { display: flex; gap: 10px; align-items: center; font-size: 0.875rem; }
  .ai-spend-page .period-nav a { color: #58a6ff; text-decoration: none; }
  .ai-spend-page .period-nav [aria-current="page"] { color: #e6edf3; font-weight: 600; }
  .ai-spend-page table { width: 100%; border-collapse: collapse; font-size: 0.875rem; margin-top: 12px; min-width: 900px; }
  .ai-spend-page th, .ai-spend-page td { text-align: right; padding: 6px 10px; border-bottom: 1px solid #21262d; }
  .ai-spend-page th[scope="row"], .ai-spend-page th[scope="col"]:first-child { text-align: left; }
  .ai-spend-page tfoot th, .ai-spend-page tfoot td { border-bottom: none; border-top: 1px solid #30363d; font-weight: 600; }
  .ai-spend-page .table-scroll { overflow-x: auto; }
  .ai-spend-page .team-muted { color: #8b949e; font-size: 0.85rem; line-height: 1.5; margin: 12px 0 0; }
  .ai-spend-page .team-muted code { background: #21262d; padding: 1px 5px; border-radius: 4px; }
  .ai-spend-page .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-top: 16px; }
  .ai-spend-page .stat-card { background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 12px 14px; }
  .ai-spend-page .stat-card .label { color: #8b949e; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; }
  .ai-spend-page .stat-card .value { font-size: 1.3rem; margin-top: 4px; }
</style>`;
}
