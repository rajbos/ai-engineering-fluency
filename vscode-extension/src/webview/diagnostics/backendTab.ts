/** The GitHub Auth and Backend Storage (Azure, team server) tabs. */
import { renderDataTable, type DataTableColumn } from "../shared/dataTable";
import { escapeHtml, getTimeSince } from "../shared/formatUtils";
import { localize } from "../shared/localization";
import { formatDate } from "./diagnosticsFormat";
import type { AzureStorageInfo, BackendStorageInfo, GitHubAuthStatus, TeamServerInfo } from "./diagnosticsTypes";

export function renderGitHubAuthPanel(githubAuth: GitHubAuthStatus | undefined): string {
  const authenticated = githubAuth?.authenticated || false;
  const username = githubAuth?.username || '';

  const statusColor = authenticated ? '#2d6a4f' : '#666';
  const statusIcon = authenticated ? '✅' : '⚪';
  const statusText = authenticated ? 'Authenticated' : 'Not Authenticated';

  return `
<div class="info-box">
  <div class="info-box-title">🔑 GitHub Authentication</div>
  <div>
    ${escapeHtml(localize('diagnostics.githubAuth.intro'))}
  </div>
</div>

<div class="summary-cards">
  <div class="summary-card" style="border-left: 4px solid ${statusColor};">
    <div class="summary-label">${statusIcon} Status</div>
    <div class="summary-value" style="font-size: 16px; color: ${statusColor};">${statusText}</div>
  </div>
  ${authenticated ? `
  <div class="summary-card">
    <div class="summary-label">👤 Logged in as</div>
    <div class="summary-value" style="font-size: 16px;">${escapeHtml(username)}</div>
  </div>
  ` : ''}
</div>

  <div style="margin-top: 24px;">
    <p style="color: #999; font-size: 12px; margin-bottom: 16px;">
      ${escapeHtml(localize(authenticated ? 'diagnostics.githubAuth.signedInLead' : 'diagnostics.githubAuth.signedOutLead'))}
    </p>
    <ul style="margin: 8px 0 16px 20px; color: #999; font-size: 12px;">
      <li>${escapeHtml(localize('diagnostics.githubAuth.featureRepoPrs'))}</li>
      <li>${escapeHtml(localize('diagnostics.githubAuth.featureCloudAgent'))}</li>
      <li>${escapeHtml(localize('diagnostics.githubAuth.featureBilling'))}</li>
      <li>${escapeHtml(localize('diagnostics.githubAuth.featureTeamServer'))}</li>
    </ul>
  </div>

<div class="button-group">
  ${authenticated ? `
    <button class="button secondary" id="btn-sign-out-github">
      <span>🔌</span>
      <span>Disconnect GitHub</span>
    </button>
  ` : `
    <button class="button" id="btn-authenticate-github">
      <span>🔑</span>
      <span>Authenticate with GitHub</span>
    </button>
  `}
</div>
  `;
}

function getBackendStatus(isConfigured: boolean, enabled: boolean): { color: string; icon: string; text: string } {
  return isConfigured
    ? { color: "#2d6a4f", icon: "✅", text: "Configured & Enabled" }
    : enabled
      ? { color: "#d97706", icon: "⚠️", text: "Enabled but Not Configured" }
      : { color: "#666", icon: "⚪", text: "Disabled" };
}

type KeyValueRow = { label: string; value: string };

const KEY_VALUE_COLUMNS: DataTableColumn<KeyValueRow>[] = [
  { id: "key", label: "", rowHeader: true, render: (row) => row.label },
  { id: "value", label: "", render: (row) => String(row.value ?? "") },
];

function renderKeyValueTable(tableId: string, ariaLabel: string, rows: KeyValueRow[]): string {
  return renderDataTable({ tableId, ariaLabel, rows, columns: KEY_VALUE_COLUMNS, pageSize: false, showHeader: false, className: "data-table--key-value" });
}

function renderAzureDetailsSection(azureInfo: AzureStorageInfo): string {
  if (!azureInfo.isConfigured) {
    return `<div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">🚀 Get Started with Azure Storage</h4><p style="color: #999; font-size: 12px; margin-bottom: 16px;">To enable cloud synchronization, configure an Azure Storage account via the Backend configuration panel.</p><ul style="margin: 8px 0 16px 20px; color: #999; font-size: 12px;"><li>Azure subscription with Storage Account access</li><li>Appropriate permissions (Storage Table Data Contributor or Storage Account Key)</li><li>VS Code signed in with your Azure account (for Entra ID auth)</li></ul></div>`;
  }
  return `<div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">📊 Configuration Details</h4>${renderKeyValueTable("diagnostics-azure-config", "Configuration Details", [{ label: "Storage Account", value: azureInfo.storageAccount }, { label: "Subscription ID", value: azureInfo.subscriptionId }, { label: "Resource Group", value: azureInfo.resourceGroup }, { label: "Aggregation Table", value: azureInfo.aggTable }, { label: "Events Table", value: azureInfo.eventsTable }])}</div><div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">📈 Local Session Statistics</h4><div class="summary-cards"><div class="summary-card"><div class="summary-label">💻 Unique Devices</div><div class="summary-value">${escapeHtml(String(azureInfo.deviceCount))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">Based on workspace IDs</div></div><div class="summary-card"><div class="summary-label">📁 Total Sessions</div><div class="summary-value">${escapeHtml(String(azureInfo.sessionCount))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">Local session files</div></div><div class="summary-card"><div class="summary-label">☁️ Cloud Records</div><div class="summary-value">${azureInfo.recordCount !== null ? escapeHtml(String(azureInfo.recordCount)) : "—"}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">Azure Storage records</div></div><div class="summary-card"><div class="summary-label">🔄 Sync Status</div><div class="summary-value" style="font-size: 14px;">${azureInfo.lastSyncTime ? formatDate(azureInfo.lastSyncTime) : "Never"}</div></div></div></div>`;
}

function renderAzureStoragePanel(azureInfo: AzureStorageInfo): string {
  const { color, icon, text } = getBackendStatus(azureInfo.isConfigured, azureInfo.enabled);
  return `<div class="info-box"><div class="info-box-title">☁️ Azure Storage Backend</div><div>Sync your token usage data to Azure Storage Tables for team-wide reporting and multi-device access.</div></div>
    <div class="summary-cards"><div class="summary-card" style="border-left: 4px solid ${color};"><div class="summary-label">${icon} Status</div><div class="summary-value" style="font-size: 16px; color: ${color};">${text}</div></div><div class="summary-card"><div class="summary-label">🔐 Auth Mode</div><div class="summary-value" style="font-size: 16px;">${azureInfo.authMode === "entraId" ? "Entra ID" : "Shared Key"}</div></div><div class="summary-card"><div class="summary-label">👥 Sharing Profile</div><div class="summary-value" style="font-size: 14px;">${escapeHtml(azureInfo.sharingProfile)}</div></div><div class="summary-card"><div class="summary-label">🕒 Last Sync</div><div class="summary-value" style="font-size: 14px;">${azureInfo.lastSyncTime ? getTimeSince(azureInfo.lastSyncTime) : "Never"}</div></div></div>
    ${renderAzureDetailsSection(azureInfo)}
    <div class="button-group"><button class="button" id="btn-configure-backend"><span>${azureInfo.isConfigured ? "⚙️" : "🔧"}</span><span>${azureInfo.isConfigured ? "Manage Backend" : "Configure Backend"}</span></button></div>`;
}

function renderTeamServerGithubAuthCard(githubAuth: GitHubAuthStatus | undefined, githubNotAuthenticated: boolean): string {
  const authColor = githubNotAuthenticated ? '#d97706' : githubAuth?.authenticated ? '#2d6a4f' : '#666';
  const authIcon = githubNotAuthenticated ? '⚠️' : githubAuth?.authenticated ? '✅' : '⚪';
  const authValue = githubNotAuthenticated ? 'Not Authenticated' : githubAuth?.authenticated ? escapeHtml(githubAuth.username || 'Authenticated') : 'Not Authenticated';
  return `<div class="summary-card" style="border-left: 4px solid ${authColor};"><div class="summary-label">${authIcon} GitHub Auth</div><div class="summary-value" style="font-size: 14px; color: ${authColor};">${authValue}</div></div>`;
}

function renderTeamServerDetailsSection(teamInfo: TeamServerInfo): string {
  if (!teamInfo.isConfigured) {
    return `<div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">🚀 ${escapeHtml(localize('diagnostics.teamServer.getStartedTitle'))}</h4><p style="color: #999; font-size: 12px; margin-bottom: 16px;">${escapeHtml(localize('diagnostics.teamServer.getStartedBody'))}</p><ul style="margin: 8px 0 16px 20px; color: #999; font-size: 12px;"><li>${escapeHtml(localize('diagnostics.teamServer.getStartedDeployStep'))}</li><li>${escapeHtml(localize('diagnostics.teamServer.getStartedUrlStep'))}</li><li>${escapeHtml(localize('diagnostics.teamServer.getStartedSyncStep'))}</li></ul></div>`;
  }
  return `<div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">📊 ${escapeHtml(localize('diagnostics.teamServer.configDetails'))}</h4>${renderKeyValueTable("diagnostics-team-server-config", localize('diagnostics.teamServer.configDetails'), [{ label: localize('diagnostics.teamServer.serverUrl'), value: teamInfo.endpointUrl }])}</div><div style="margin-top: 24px;"><h4 style="color: #fff; font-size: 14px; margin-bottom: 12px;">📈 ${escapeHtml(localize('diagnostics.teamServer.localSessionStats'))}</h4><div class="summary-cards"><div class="summary-card"><div class="summary-label">📁 ${escapeHtml(localize('diagnostics.teamServer.totalSessions'))}</div><div class="summary-value">${escapeHtml(String(teamInfo.sessionCount))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">${escapeHtml(localize('diagnostics.teamServer.localSessionFiles'))}</div></div><div class="summary-card"><div class="summary-label">🔄 ${escapeHtml(localize('diagnostics.teamServer.usageData'))}</div><div class="summary-value" style="font-size: 14px;">${teamInfo.lastSyncTime ? formatDate(teamInfo.lastSyncTime) : escapeHtml(localize('diagnostics.teamServer.never'))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">${escapeHtml(localize('diagnostics.teamServer.lastRollupUpload'))}</div></div><div class="summary-card"><div class="summary-label">🎯 ${escapeHtml(localize('diagnostics.teamServer.fluencyScore'))}</div><div class="summary-value" style="font-size: 14px;">${teamInfo.fluencyLastSyncTime ? formatDate(teamInfo.fluencyLastSyncTime) : escapeHtml(localize('diagnostics.teamServer.never'))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">${escapeHtml(localize('diagnostics.teamServer.uploadedSeparately'))}</div></div></div></div>`;
}

function renderTeamServerPanel(teamInfo: TeamServerInfo, githubAuth?: GitHubAuthStatus): string {
  const { color, icon, text } = getBackendStatus(teamInfo.isConfigured, teamInfo.enabled);
  const githubNotAuthenticated = teamInfo.isConfigured && !githubAuth?.authenticated;
  const authWarning = githubNotAuthenticated ? `<button id="btn-team-server-auth-warning" style="width: 100%; margin-bottom: 16px; padding: 12px 16px; background: rgba(217, 119, 6, 0.15); border: 1px solid #d97706; border-radius: 6px; display: flex; gap: 10px; align-items: center; cursor: pointer; text-align: left;" title="Click to sign in to GitHub"><span style="font-size: 18px; flex-shrink: 0;">⚠️</span><div style="flex: 1;"><div style="color: #fbbf24; font-weight: 600; font-size: 13px; margin-bottom: 4px;">GitHub Authentication Required</div><div style="color: #d4a017; font-size: 12px;">Team server sync will not run until you sign in to GitHub. <strong style="color: #fbbf24;">Click here to sign in.</strong></div></div><span style="color: #fbbf24; font-size: 18px; flex-shrink: 0;">→</span></button>` : '';
  return `<div class="info-box"><div class="info-box-title">🖥️ Team Server Backend</div><div>Sync your token usage data to a self-hosted team server for team-wide reporting.</div></div>
    ${authWarning}
    <div class="summary-cards"><div class="summary-card" style="border-left: 4px solid ${color};"><div class="summary-label">${icon} ${escapeHtml(localize('diagnostics.teamServer.status'))}</div><div class="summary-value" style="font-size: 16px; color: ${color};">${text}</div></div>${renderTeamServerGithubAuthCard(githubAuth, githubNotAuthenticated)}<div class="summary-card"><div class="summary-label">👥 ${escapeHtml(localize('diagnostics.teamServer.sharingProfile'))}</div><div class="summary-value" style="font-size: 14px;">${escapeHtml(teamInfo.sharingProfile)}</div></div><div class="summary-card"><div class="summary-label">🕒 ${escapeHtml(localize('diagnostics.teamServer.usageSync'))}</div><div class="summary-value" style="font-size: 14px;">${teamInfo.lastSyncTime ? getTimeSince(teamInfo.lastSyncTime) : escapeHtml(localize('diagnostics.teamServer.never'))}</div><div style="font-size: 11px; color: #999; margin-top: 4px;">${escapeHtml(localize('diagnostics.teamServer.rollupUploadOnly'))}</div></div></div>
    ${renderTeamServerDetailsSection(teamInfo)}
    <div class="button-group"><button class="button" id="btn-configure-backend-team"><span>${teamInfo.isConfigured ? "⚙️" : "🔧"}</span><span>${escapeHtml(localize(teamInfo.isConfigured ? 'diagnostics.teamServer.manageButton' : 'diagnostics.teamServer.configureButton'))}</span></button></div>`;
}

export function renderBackendStoragePanel(
  backendInfo: BackendStorageInfo | undefined,
  githubAuth?: GitHubAuthStatus,
): string {
  if (!backendInfo) {
    return `
      <div class="info-box">
        <div class="info-box-title">☁️ Backend Storage</div>
        <div>⏳ Loading backend storage status...</div>
      </div>
    `;
  }

  return `
    <div class="subtab-bar">
      <button class="subtab active" data-subtab="backend-azure">☁️ Azure Storage</button>
      <button class="subtab" data-subtab="backend-teamserver">🖥️ Team Server</button>
    </div>
    <div id="subtab-backend-azure" class="subtab-content active">
      ${renderAzureStoragePanel(backendInfo.azure)}
    </div>
    <div id="subtab-backend-teamserver" class="subtab-content">
      ${renderTeamServerPanel(backendInfo.teamServer, githubAuth)}
    </div>
  `;
}
