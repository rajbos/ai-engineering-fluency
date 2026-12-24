/** The Cache and Display tabs, including the API quota and monthly budget cards. */
import { accountBudgetsHtml } from "../shared/accountBudgets";
import { escapeHtml, getTimeSince } from "../shared/formatUtils";
import { localize, localizeFormat } from "../shared/localization";
import type { AccountBudgetView } from "../usage/billingStatsSanitizer";
import { formatDate } from "./diagnosticsFormat";
import type { DiagnosticsData, QuotaEntitlements } from "./diagnosticsTypes";

export function renderDiagCacheTabHtml(data: DiagnosticsData): string {
  return `
<div id="tab-cache" class="tab-content">
<div class="info-box">
<div class="info-box-title">💾 ${escapeHtml(localize('diagnostics.cache.infoTitle'))}</div>
<div>
${escapeHtml(localize('diagnostics.cache.infoBody'))}
</div>
</div>
<div class="cache-details">
<div class="summary-cards">
<div class="summary-card">
<div class="summary-label">📦 Cache Entries</div>
<div class="summary-value">${data.cacheInfo?.size || 0}</div>
</div>
<div class="summary-card">
<div class="summary-label">💾 Cache Size</div>
<div class="summary-value">${data.cacheInfo?.sizeInMB ? data.cacheInfo.sizeInMB.toFixed(2) + " MB" : "N/A"}</div>
</div>
<div class="summary-card">
<div class="summary-label">🕒 Last Updated</div>
<div class="summary-value" style="font-size: 14px;">${data.cacheInfo?.lastUpdated ? formatDate(data.cacheInfo.lastUpdated) : "Never"}</div>
</div>
<div class="summary-card">
<div class="summary-label">⏱️ Cache Age</div>
<div class="summary-value" style="font-size: 14px;">${data.cacheInfo?.lastUpdated ? getTimeSince(data.cacheInfo.lastUpdated) : "N/A"}</div>
</div>
</div>
<div class="cache-location">
<h4>Storage Location</h4>
<div class="location-box">
<code>${escapeHtml(data.cacheInfo?.location || "VS Code Global State")}</code>
${data.cacheInfo?.storagePath ? ` <a href="#" class="open-storage-link" data-path="${encodeURIComponent(data.cacheInfo.storagePath)}">Open storage location</a>` : ""}
</div>
<p style="color: #999; font-size: 12px; margin-top: 8px;">
${escapeHtml(localize('diagnostics.cache.storedIncludes'))}
<ul style="margin: 8px 0 0 20px;">
<li>Token counts per session file</li>
<li>Interaction counts</li>
<li>Model usage statistics</li>
<li>File modification timestamps for validation</li>
<li>Usage analysis data (tool calls, modes, context references)</li>
</ul>
</p>
</div>
<div class="cache-actions">
<h4>${escapeHtml(localize('diagnostics.cache.management'))}</h4>
<p style="color: #999; font-size: 12px; margin-bottom: 12px;">
Clearing the cache will force the extension to re-read and re-analyze all session files on the next update.
This can help resolve issues with stale or incorrect data.
</p>
<div class="button-group" style="margin-top: 8px;">
<button class="button secondary" id="btn-clear-cache-tab"><span>🗑️</span><span>${escapeHtml(localize('diagnostics.cache.clearButton'))}</span></button>
<button class="button secondary" id="btn-reset-insights-tab"><span>💡</span><span>Reset Insights Dismissals</span></button>
</div>
</div>
</div>
</div>`;
}

function sel(current: string, value: string): string {
  return current === value ? 'selected' : '';
}

/** Whether the quota card above already shows the budget a lone account would repeat. */
let quotaFigureShown = false;

export function renderAccountBudgetsHtml(accounts: AccountBudgetView[] | undefined): string {
  // Same rule as the other surfaces: skip only a lone account with a balance, which the quota figures above already show.
  return accountBudgetsHtml(accounts, quotaFigureShown);
}

/** The "API-driven budget" hint under the Monthly Budget input; empty without a premium quota. */
export function renderApiBudgetHintHtml(quota: QuotaEntitlements | undefined): string {
  if (!quota || !quota.premium_interactions) { return ""; }
  // The amount is bold, so it is substituted after escaping via a sentinel the translation cannot contain.
  const sentinel = "\u0000";
  const body = escapeHtml(localizeFormat("diagnostics.apiBudgetHint.body", sentinel))
    .replace(sentinel, `<strong>$${quota.premium_interactions.toFixed(2)}</strong>`);
  return `<p class="hint" style="color: #90ee90;"><strong>${escapeHtml(localize("diagnostics.apiBudgetHint.label"))}</strong> ${body}</p>`;
}

export function renderQuotaCardHtml(data: Pick<DiagnosticsData, 'quotaEntitlements' | 'accountBudgets'>): string {
  quotaFigureShown = !!data.quotaEntitlements?.premium_interactions;
  const quotaContent = data.quotaEntitlements
    ? `<p>
${
      data.quotaEntitlements.premium_interactions
        ? `<strong>Premium Interactions:</strong> $${data.quotaEntitlements.premium_interactions.toFixed(2)}/month<br/>`
        : ''
}${
      data.quotaEntitlements.completions
        ? `<strong>Completions:</strong> $${data.quotaEntitlements.completions.toFixed(2)}/month<br/>`
        : ''
}
    </p>`
    : `<p class="hint">No quota information available from the API yet. Sign out and back in to refresh.</p>`;
  return `<div class="backend-card" id="diag-quota-card">
<h4>📊 API Quota Information</h4>
${quotaContent}
<div id="diag-account-budgets">${renderAccountBudgetsHtml(data.accountBudgets)}</div>
</div>`;
}

function renderEditorDiscoveryCardHtml(): string {
  return `<div class="backend-card">
<h4>🆕 Editor Discovery Notifications</h4>
<p>
The extension remembers which editors it has already seen so each editor triggers a discovery notification only once.
Use this reset to clear that memory and start tracking from scratch.
</p>
<div class="button-group">
<button class="button secondary" id="btn-reset-discovered-editors">
<span>♻️</span>
<span>Reset Discovered Editors</span>
</button>
</div>
</div>`;
}

export function renderDiagDisplayTabHtml(data: DiagnosticsData): string {
  const showTokens = data.displaySettings?.showTokens ?? 'both';
  const showCost = data.displaySettings?.showCost ?? 'none';
  const monthlyBudget = Math.round((data.displaySettings?.monthlyBudget ?? 0) * 100) / 100;
  return `
<div id="tab-display" class="tab-content">
<div class="info-box">
<div class="info-box-title">⚙️ Display Settings</div>
<div>Configure what is shown in the status bar at the bottom of VS Code. Changes take effect immediately — no data refresh needed.</div>
</div>
<div class="backend-card">
<h4>📊 Status Bar Display</h4>
<p>
Choose what to show in the VS Code status bar toolbar. You can show token counts, estimated costs, both, or neither for each period.
</p>
<div style="display: grid; gap: 16px;">
<div style="display: flex; align-items: center; gap: 12px;">
  <label style="min-width: 175px; font-size: 13px;">🔢 Token counts:</label>
  <select id="select-show-tokens" class="settings-select" style="background: #2d2d2d; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px 8px; font-size: 13px;">
    <option value="none" ${sel(showTokens, 'none')}>None</option>
    <option value="today" ${sel(showTokens, 'today')}>Today only</option>
    <option value="last30days" ${sel(showTokens, 'last30days')}>Last 30 days only</option>
    <option value="currentMonth" ${sel(showTokens, 'currentMonth')}>Current calendar month only</option>
    <option value="both" ${sel(showTokens, 'both')}>Today + last 30 days (default)</option>
    <option value="todayAndCurrentMonth" ${sel(showTokens, 'todayAndCurrentMonth')}>Today + current calendar month</option>
  </select>
</div>
<div style="display: flex; align-items: center; gap: 12px;">
  <label style="min-width: 175px; font-size: 13px;">💰 Estimated cost (USD):</label>
  <select id="select-show-cost" class="settings-select" style="background: #2d2d2d; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px 8px; font-size: 13px;">
    <option value="none" ${sel(showCost, 'none')}>None (hidden)</option>
    <option value="today" ${sel(showCost, 'today')}>Today only</option>
    <option value="last30days" ${sel(showCost, 'last30days')}>Last 30 days only</option>
    <option value="currentMonth" ${sel(showCost, 'currentMonth')}>Current calendar month only</option>
    <option value="both" ${sel(showCost, 'both')}>Today + last 30 days</option>
    <option value="todayAndCurrentMonth" ${sel(showCost, 'todayAndCurrentMonth')}>Today + current calendar month</option>
  </select>
</div>
</div>
<p class="hint">Cost is estimated using GitHub Copilot AI-Credit rates (Usage Based Billing). Changes apply to the status bar immediately.</p>
</div>
<div class="backend-card">
<h4>💰 Monthly Budget</h4>
<p>
Set a monthly AI spend budget in USD to get visual alerts on the status bar. The bar turns yellow at 75%, orange at 90%, and red at 100% of your budget. Set to 0 to disable.
</p>
<div style="display: flex; align-items: center; gap: 12px;">
  <label style="min-width: 175px; font-size: 13px;">💵 Monthly budget (USD):</label>
  <input id="input-monthly-budget" type="number" min="0" max="99999" step="0.01" value="${monthlyBudget}" style="background: #2d2d2d; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px 8px; font-size: 13px; width: 100px;" />
</div>
<p class="hint">Budget coloring uses the current calendar month's estimated cost. Set to 0 to disable.</p>
<div id="diag-api-budget-hint">${renderApiBudgetHintHtml(data.quotaEntitlements)}</div>
</div>
${renderQuotaCardHtml(data)}
${renderEditorDiscoveryCardHtml()}
<div class="backend-card">
<h4>🔢 Number Formatting</h4>
<p>
Token counts can be shown in compact format using K/M suffixes (e.g. <strong>1.5K</strong>, <strong>1.2M</strong>)
for quick scanning, or as full numbers (e.g. <strong>1,500</strong>, <strong>1,200,000</strong>) for precision.
</p>
<div class="button-group">
<button class="button" id="btn-open-display-settings">
<span>⚙️</span>
<span>Open Display Settings</span>
</button>
</div>
</div>
</div>`;
}
