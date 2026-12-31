// Diagnostics Report webview with tabbed interface
import { navButtonsHtml } from "../shared/buttonConfig";
import { wireNavButtons } from "../shared/navButtons";
import { isHiddenByHost, setHtml } from "../shared/domUtils";
import { renderDataTable, setDataTableState, type DataTableColumn, type DataTableSortValue } from "../shared/dataTable";
import { wireExtensionPointButtons } from "../shared/extensionPoints";
import { escapeHtml, formatFileSize } from "../shared/formatUtils";
import { createPeriodSelector, type Period } from "../shared/periodSelector";
import { createViewStateManager } from "../shared/viewState";
// CSS imported as text via esbuild
import themeStyles from "../shared/theme.css";
import dataTableStyles from "../shared/dataTable.css";
import styles from "./styles.css";
import editorLogoStyles from "../shared/editorLogos.css";
import { editorLogoHtml, syncLogoTheme } from "../shared/editorLogos";
import { getWindowData } from "../../../../src/webview/shared/dataLoader";
import { registerMessageHandler } from "../shared/messageHandler";
import { watchHostConnection } from "../shared/hostConnection";
import { localize, localizeFormat } from "../shared/localization";
import type { AccountBudgetView } from "../usage/billingStatsSanitizer";
import type { SyncedUsageView } from "../../syncedUsageView";
import { applyWebviewLocale } from "../shared/webviewLocale";
import { installSurfaceNavigation } from "../shared/surfaceNavigation";
import {
  ABOUT_TABS, aboutGroupButtonHtml, aboutLeafTabsHtml, aboutStyles, aboutTabPanelsHtml, hasAboutGroup, mountAboutGroup,
} from "./about/aboutGroup";
import { renderBackendStoragePanel, renderGitHubAuthPanel } from "./backendTab";
import { formatDate, formatTokenCount, getEditorBadgeClass, getRepoDisplayName, safeText, sanitizeNumber } from "./diagnosticsFormat";
import type {
  BackendStorageInfo, CopilotCliOtelComparison, DiagnosticsData, DiagnosticsViewState, GitHubAuthStatus, GlobalStateCounters,
  ModelUsageRow, OtelDeltaPeriod, QuotaEntitlements, SessionFileDetails, SessionFolder, SkippedSessionFileRow,
} from "./diagnosticsTypes";
import { ENVIRONMENTS_ACCESS_BUTTON, ENVIRONMENTS_CHECK_BUTTON, ENVIRONMENTS_SETUP_BUTTON, ENVIRONMENTS_TOTALS_OFF_BUTTON, ENVIRONMENTS_TOTALS_ON_BUTTON, ENVIRONMENTS_UPLOAD_OFF_BUTTON, ENVIRONMENTS_UPLOAD_ON_BUTTON, renderEnvironmentsTab } from "./environmentsTab";
import { renderFolderAnalysisResults, renderFolderAnalyzerTab } from "./pathAnalyzerTab";
import { editorCountsFromFiles, renderModelUsageEditorOptions, renderModelUsageResults, renderModelUsageTab } from "./pricingCheckTab";
import {
  buildCandidatePathsElement, buildDiagReportTabHtml, buildSessionFoldersElement, groupSessionFolders, skippedSessionFilesHtml,
  skippedSessionFilesSlotHtml,
} from "./reportTab";
import { getEditorStats, sanitizeDetailedSessionFiles } from "./sessionFiles";
import {
  renderAccountBudgetsHtml, renderApiBudgetHintHtml, renderDiagCacheTabHtml, renderDiagDisplayTabHtml, renderQuotaCardHtml,
} from "./settingsTabs";
import { OTEL_DELTA_TABLE_ID, renderOtelDeltaTab } from "./usageSourcesTab";

// Constants
const LOADING_PLACEHOLDER = "Loading...";
const SESSION_FILES_SECTION_REGEX =
  /Session File Locations \(first 20\):[\s\S]*?(?=\n\s*\n|={70})/g;
/**
 * Live-updating loading state for the Report tab, shown while `data.report` is still the
 * LOADING_PLACEHOLDER. `#report-loading-subtext` is updated in place by
 * handleSessionFilesLoadProgress() as the background scan streams processed/total counts —
 * unlike the old plain-text LOADING_MESSAGE, this always reflects real progress instead of
 * sitting static until the whole report is ready. handleDiagnosticReport() wipes this out
 * (via .textContent =) the moment the real report arrives, so there's nothing to clean up.
 */
const LOADING_MESSAGE = `<div class="analyzer-loading" style="flex-direction:column;align-items:flex-start;gap:6px;">
<div style="display:flex;align-items:center;gap:10px;">
<span class="spinner" style="width:18px;height:18px;border:2px solid var(--link-color);border-top-color:transparent;border-radius:50%;display:inline-block;animation:spin 0.7s linear infinite;"></span>
<span>⏳ Loading diagnostic data…</span>
</div>
<div id="report-loading-subtext" style="font-size:12px;color:var(--text-muted);">Scanning session files…</div>
</div>`;

import {
  ContextReferenceUsage,
  getContextRefsSummary,
  getTotalContextRefs,
} from "../shared/contextRefUtils";

declare function acquireVsCodeApi<TState = DiagnosticsViewState>(): {
  postMessage: (message: unknown) => void;
  setState: (newState: TState) => void;
  getState: () => TState | undefined;
};

const vscode = acquireVsCodeApi<DiagnosticsViewState>();
installSurfaceNavigation(vscode, 'diagnostics');
const initialData = getWindowData<DiagnosticsData & { localization?: Record<string, string> }>('__INITIAL_DIAGNOSTICS__');

// Initialize localization for webview
applyWebviewLocale(initialData);

const diagState = createViewStateManager<DiagnosticsViewState>(vscode, {
  activeTab: undefined,
  activeSubtab: undefined,
  otelDeltaPeriod: "all",
});

let currentOtelComparison: CopilotCliOtelComparison | null | undefined;
let currentOtelDeltaPeriod: OtelDeltaPeriod = diagState.restore().otelDeltaPeriod ?? "all";

// Session table filtering state (sorting and paging live in the shared data table)
let currentEditorFilter: string | null = null; // null = show all
let currentContextRefFilter: keyof ContextReferenceUsage | null = null; // null = show all
let hideEmptySessions = true; // hide sessions with 0 interactions by default
let showOnlyUnattributed = false; // filter to only sessions with unattributed tokens

// Render state (promoted to module level so all setup functions can be top-level)
let storedDetailedFiles: SessionFileDetails[] = [];
let isLoading = true;
let currentBackendInfo: BackendStorageInfo | undefined;
let currentGithubAuth: GitHubAuthStatus | undefined;
// A `switchTab` request (e.g. the What's New "Take me there" action) that arrived before
// renderLayout() built the tab bar — the message listener is registered before renderLayout()
// runs (see resolveEarlyBackendState's comment for the same race with backendStorageInfoLoaded),
// so activateTab() below can silently no-op on first arrival. Applied once renderLayout() runs.
let pendingSwitchTabTo: string | undefined;
let currentModelUsageTimeRange = "all";
let currentSyncedUsage: SyncedUsageView | undefined;
/** The Environments tab was opened, so its numbers are kept current. */
let syncedUsageRequested = false;

function removeSessionFilesSection(reportText: string): string {
  return reportText.replace(SESSION_FILES_SECTION_REGEX, "");
}

const SESSION_TABLE_ID = "diagnostics-sessions";

type SessionTableRows = {
  rows: SessionFileDetails[];
  /** Child session -> the parent row it is listed under; children sort with their parent. */
  anchors: Map<SessionFileDetails, SessionFileDetails>;
};

function lastInteractionTime(sf: SessionFileDetails): number | null {
  if (!sf.lastInteraction) { return null; }
  const time = new Date(sf.lastInteraction).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * Orders the sessions newest first and moves every child listed in a parent's `childInfo` to
 * directly after that parent. Each moved child is anchored to its parent, so the table sorts it by
 * the parent's value and the stable sort keeps the family together in any sort order.
 */
function groupChildrenAfterParents(files: SessionFileDetails[]): SessionTableRows {
  const newestFirst = [...files].sort((a, b) => {
    const aTime = lastInteractionTime(a);
    const bTime = lastInteractionTime(b);
    if (aTime === null || bTime === null) { return aTime === bTime ? 0 : aTime === null ? 1 : -1; }
    return bTime - aTime;
  });
  const byFile = new Map<string, SessionFileDetails>();
  for (const f of newestFirst) {
    if (!byFile.has(f.file)) { byFile.set(f.file, f); }
  }
  const placed = new Set<SessionFileDetails>();
  const rows: SessionFileDetails[] = [];
  const anchors = new Map<SessionFileDetails, SessionFileDetails>();
  for (const f of newestFirst) {
    if (placed.has(f)) { continue; }
    rows.push(f);
    placed.add(f);
    for (const childRef of f.childInfo ?? []) {
      if (!childRef.sessionFile) { continue; }
      const child = byFile.get(childRef.sessionFile);
      if (child && !placed.has(child)) {
        rows.push(child);
        placed.add(child);
        anchors.set(child, f);
      }
    }
  }
  return { rows, anchors };
}

type ContextRefCounts = { file: number; symbol: number; selection: number; implicitSelection: number; codebase: number; workspace: number; terminal: number; vscode: number; copilotInstructions: number; agentsMd: number };
type FilteredSessionResult = { filteredFiles: SessionFileDetails[]; zeroInteractionCount: number };

/** Returns the number of tokens not attributed to any model (i.e. missing from modelUsage). */
function getUnattributedTokens(sf: SessionFileDetails): number {
  const tokens = sf.tokens || 0;
  if (tokens === 0 || !sf.modelUsage) { return 0; }
  const attributed = Object.values(sf.modelUsage).reduce((s, m) => s + m.inputTokens + m.outputTokens, 0);
  return attributed > 0 ? Math.max(0, tokens - attributed) : 0;
}

function applySessionFilters(detailedFiles: SessionFileDetails[]): FilteredSessionResult {
  let filteredFiles = currentEditorFilter ? detailedFiles.filter((sf) => (sf.editorName || sf.editorSource) === currentEditorFilter) : detailedFiles;
  if (currentContextRefFilter) {
    filteredFiles = filteredFiles.filter((sf) => { const value = sf.contextReferences[currentContextRefFilter!]; return typeof value === "number" && value > 0; });
  }
  if (showOnlyUnattributed) { filteredFiles = filteredFiles.filter(sf => getUnattributedTokens(sf) > 1000); }
  const zeroInteractionCount = filteredFiles.filter(sf => sf.interactions === 0).length;
  if (hideEmptySessions && zeroInteractionCount === filteredFiles.length && filteredFiles.length > 0) { hideEmptySessions = false; }
  if (hideEmptySessions) { filteredFiles = filteredFiles.filter(sf => sf.interactions > 0); }
  return { filteredFiles, zeroInteractionCount };
}

function aggregateContextRefs(filteredFiles: SessionFileDetails[]): ContextRefCounts {
  return filteredFiles.reduce((agg, sf) => {
    const r = sf.contextReferences;
    agg.file += r.file; agg.symbol += r.symbol; agg.selection += r.selection; agg.implicitSelection += r.implicitSelection;
    agg.codebase += r.codebase; agg.workspace += r.workspace; agg.terminal += r.terminal; agg.vscode += r.vscode;
    agg.copilotInstructions += r.copilotInstructions; agg.agentsMd += r.agentsMd;
    return agg;
  }, { file: 0, symbol: 0, selection: 0, implicitSelection: 0, codebase: 0, workspace: 0, terminal: 0, vscode: 0, copilotInstructions: 0, agentsMd: 0 });
}

function buildEditorPanelsHtml(detailedFiles: SessionFileDetails[], editorStats: Record<string, { count: number; interactions: number }>, editors: string[]): string {
  return `<div class="editor-filter-panels">
    <div class="editor-panel ${currentEditorFilter === null ? "active" : ""}" data-editor=""><div class="editor-panel-icon">🌐</div><div class="editor-panel-name">All Editors</div><div class="editor-panel-stats">${detailedFiles.length} sessions</div></div>
    ${editors.map((editor) => `<div class="editor-panel ${currentEditorFilter === editor ? "active" : ""}" data-editor="${escapeHtml(editor)}"><div class="editor-panel-icon">${editorLogoHtml(editor)}</div><div class="editor-panel-name">${escapeHtml(editor)}</div><div class="editor-panel-stats">${escapeHtml(localizeFormat("diagnostics.sessionFiles.editorPanelStats", editorStats[editor].count, editorStats[editor].interactions))}</div></div>`).join("")}
  </div>`;
}

function buildSessionSummaryCardsHtml(filteredFiles: SessionFileDetails[], allFiles: SessionFileDetails[], totalInteractions: number, totalTokens: number, totalContextRefs: number, agg: ContextRefCounts, zeroInteractionCount: number): string {
  const mkRef = (key: keyof ContextRefCounts, icon: string, label: string) => agg[key] > 0 ? `<div class="context-ref-filter ${currentContextRefFilter === key ? "active" : ""}" data-ref-type="${key}">${icon} ${label} ${agg[key]}</div>` : "";
  const unattributedCount = allFiles.filter(sf => getUnattributedTokens(sf) > 1000).length;
  const unattributedCheckbox = unattributedCount > 0
    ? `<label class="empty-sessions-toggle" title="Sessions where some debug-log tokens cannot be assigned to a specific model — may indicate incomplete model attribution in the debug log"><input type="checkbox" id="show-only-unattributed" ${showOnlyUnattributed ? 'checked' : ''}>⚠️ Show only sessions with unattributed tokens<span class="hidden-count">(${unattributedCount} session${unattributedCount === 1 ? '' : 's'})</span></label>`
    : '';
  return `<div class="summary-cards">
    <div class="summary-card"><div class="summary-label">📁 ${currentEditorFilter ? "Filtered" : "Total"} Sessions</div><div class="summary-value">${filteredFiles.length}</div></div>
    <div class="summary-card"><div class="summary-label">💬 Interactions</div><div class="summary-value">${totalInteractions}</div></div>
    <div class="summary-card"><div class="summary-label">🪙 Tokens</div><div class="summary-value" title="${totalTokens.toLocaleString()} tokens">${formatTokenCount(totalTokens)}</div></div>
    <div class="summary-card"><div class="summary-label">🔗 Context References</div><div class="summary-value">${safeText(totalContextRefs)}</div><div class="summary-sub">${totalContextRefs === 0 ? "None" : ""}${mkRef("file","","#file")}${mkRef("symbol","","#sym")}${mkRef("implicitSelection","","implicit")}${mkRef("copilotInstructions","📋","instructions")}${mkRef("agentsMd","🤖","agents")}${mkRef("workspace","","@workspace")}${mkRef("vscode","","@vscode")}</div></div>
    <div class="summary-card"><div class="summary-label">📅 Time Range</div><div class="summary-value">Last 14 days</div></div>
  </div>
  <div class="filter-options"><label class="empty-sessions-toggle"><input type="checkbox" id="hide-empty-sessions" ${hideEmptySessions ? 'checked' : ''}>Hide sessions with 0 interactions${zeroInteractionCount > 0 ? `<span class="hidden-count">(${zeroInteractionCount} hidden)</span>` : ''}</label>${unattributedCheckbox}</div>`;
}

/** Badge for sessions with detected sub-agent tool calls. */
function buildSubAgentBadgeHtml(sf: SessionFileDetails): string {
  if (!sf.subAgentCalls || sf.subAgentCalls <= 0) { return ''; }
  const label = sf.subAgentCalls === 1 ? '1 sub-agent tool call' : `${sf.subAgentCalls} sub-agent tool calls`;
  return `<span class="session-hierarchy-badge" title="${label} detected in this session">🤖 ${sf.subAgentCalls} Sub-Agent${sf.subAgentCalls === 1 ? '' : 's'}</span>`;
}

function buildHierarchyBadgesHtml(sf: SessionFileDetails): string {
  let html = '';
  if (sf.parentInfo) {
    const parentTitle = escapeHtml(sf.parentInfo.name.length > 30 ? sf.parentInfo.name.substring(0, 30) + '…' : sf.parentInfo.name);
    const linkAttr = sf.parentInfo.sessionFile
      ? ` href="#" class="session-hierarchy-badge hierarchy-parent session-file-link" data-file="${encodeURIComponent(sf.parentInfo.sessionFile)}"`
      : ` class="session-hierarchy-badge hierarchy-parent"`;
    html += `<a${linkAttr} title="Parent session: ${escapeHtml(sf.parentInfo.name)}">↑ Parent: ${parentTitle}</a>`;
  }
  if (sf.totalChildCount && sf.totalChildCount > 0) {
    const count = sf.totalChildCount;
    const label = count === 1 ? '1 child session' : `${count} child sessions`;
    html += `<span class="session-hierarchy-badge hierarchy-children" title="${label}">↓ ${count} ${count === 1 ? 'Child' : 'Children'}</span>`;
  }
  html += buildSubAgentBadgeHtml(sf);
  return html ? `<div class="session-hierarchy-badges">${html}</div>` : '';
}

/** Returns a warning badge HTML string when the session has significant unattributed tokens. */
function buildUnattributedBadge(sf: SessionFileDetails): string {
  const unattributed = getUnattributedTokens(sf);
  if (unattributed <= 1000) { return ''; }
  const pct = Math.round(unattributed / (sf.tokens || 1) * 100);
  return ` <span title="⚠️ ${unattributed.toLocaleString()} tokens (~${pct}%) not attributed to any model — debug log events without a model field" style="color:#f59e0b; cursor:help; font-size:0.9em;">⚠️</span>`;
}

function renderSessionTitleCell(sf: SessionFileDetails): string {
  const rawTitleHtml = sf.title ? `<a href="#" class="session-file-link" data-file="${encodeURIComponent(sf.file)}" title="${escapeHtml(sf.title)}">${escapeHtml(sf.title.length > 40 ? sf.title.substring(0, 40) + "..." : sf.title)}</a>` : `<a href="#" class="session-file-link empty-session-link" data-file="${encodeURIComponent(sf.file)}" title="Empty session">(Empty session)</a>`;
  const titleHtml = sf.parentInfo ? `<span class="child-title-indent">${rawTitleHtml}</span>` : rawTitleHtml;
  return `${buildHierarchyBadgesHtml(sf)}${titleHtml}`;
}

function renderSessionRepositoryCell(sf: SessionFileDetails): string {
  const repoLabel = sf.repository ? escapeHtml(getRepoDisplayName(sf.repository)) : (sf.file.includes('session-store.db') ? '<span style="color: #888; font-style: italic;">No workspace</span>' : '<span style="color: #666;">—</span>');
  const repoTitle = sf.repository ? escapeHtml(sf.repository) : (sf.file.includes('session-store.db') ? 'Chat session — no workspace connected' : 'No repository detected');
  return `<span title="${repoTitle}">${repoLabel}</span>`;
}

function renderSessionActionsCell(sf: SessionFileDetails): string {
  const isUnknownEditor = (sf.editorName || sf.editorSource || "Unknown") === "Unknown";
  return `<a href="#" class="view-formatted-link" data-file="${encodeURIComponent(sf.file)}" title="View formatted JSONL file">📄 View</a>${isUnknownEditor ? ` <a href="#" class="report-editor-link" data-path="${encodeURIComponent(sf.file)}" title="Report this unknown path so we can add editor support">📢 Report</a>` : ""}`;
}

function buildSessionColumns(anchors: Map<SessionFileDetails, SessionFileDetails>): DataTableColumn<SessionFileDetails>[] {
  const byFamily = (value: (sf: SessionFileDetails) => DataTableSortValue) => (sf: SessionFileDetails) => value(anchors.get(sf) ?? sf);
  return [
    { id: "index", label: "#", width: "40px", render: (_sf, index) => String(index + 1) },
    {
      id: "editor",
      label: "Editor",
      sortValue: byFamily((sf) => sf.editorName || sf.editorSource),
      render: (sf) => {
        const editorLabel = sf.editorName || sf.editorSource;
        return { html: `<span class="${getEditorBadgeClass(editorLabel)}" title="${escapeHtml(sf.editorSource)}">${editorLogoHtml(editorLabel)} ${escapeHtml(editorLabel)}</span>` };
      },
    },
    { id: "title", label: "Title", sortValue: byFamily((sf) => sf.title || null), cellClassName: () => "session-title", render: (sf) => ({ html: renderSessionTitleCell(sf) }) },
    {
      id: "repository",
      label: "Repository",
      sortValue: byFamily((sf) => sf.repository ? getRepoDisplayName(sf.repository) : null),
      cellClassName: () => "repository-cell",
      render: (sf) => ({ html: renderSessionRepositoryCell(sf) }),
    },
    { id: "size", label: "Size", align: "right", sortValue: byFamily((sf) => sf.size || 0), render: (sf) => formatFileSize(sf.size) },
    {
      id: "tokens",
      label: "Tokens",
      align: "right",
      sortValue: byFamily((sf) => sf.tokens || 0),
      render: (sf) => ({ html: `<span title="${Number(sf.tokens || 0).toLocaleString()} tokens">${formatTokenCount(sf.tokens)}</span>${buildUnattributedBadge(sf)}` }),
    },
    { id: "interactions", label: "Interactions", align: "right", sortValue: byFamily((sf) => sf.interactions || 0), render: (sf) => sanitizeNumber(sf.interactions) },
    {
      id: "contextRefs",
      label: "Context Refs",
      align: "right",
      sortValue: byFamily((sf) => getTotalContextRefs(sf.contextReferences)),
      render: (sf) => ({ html: `<span title="${escapeHtml(getContextRefsSummary(sf.contextReferences))}">${sanitizeNumber(getTotalContextRefs(sf.contextReferences))}</span>` }),
    },
    {
      id: "lastInteraction",
      label: "Last Interaction",
      firstSortDirection: "desc",
      sortValue: byFamily(lastInteractionTime),
      render: (sf) => ({ html: formatDate(sf.lastInteraction) }),
    },
    { id: "actions", label: "Actions", render: (sf) => ({ html: renderSessionActionsCell(sf) }) },
  ];
}

function buildSessionTableHtml(filteredFiles: SessionFileDetails[]): string {
  const { rows, anchors } = groupChildrenAfterParents(filteredFiles);
  return renderDataTable({
    tableId: SESSION_TABLE_ID,
    ariaLabel: "Session File Analysis",
    rows,
    columns: buildSessionColumns(anchors),
    initialSort: { columnId: "lastInteraction", direction: "desc" },
    rowOptions: (sf) => sf.parentInfo ? { className: "child-session-row" } : undefined,
  });
}

function renderSessionTable(
  detailedFiles: SessionFileDetails[],
  isLoading: boolean = false,
): string {
  if (isLoading) { return `<div class="loading-state"><div class="loading-spinner">⏳</div><div class="loading-text">Loading session files...</div><div class="loading-subtext" id="session-loading-subtext">Analyzing up to 500 files from the last 14 days</div></div>`; }
  if (detailedFiles.length === 0) { return '<p style="color: #999;">No session files with activity in the last 14 days.</p>'; }
  const editorStats = getEditorStats(detailedFiles);
  const editors = Object.keys(editorStats).sort();
  const { filteredFiles, zeroInteractionCount } = applySessionFilters(detailedFiles);
  const totalInteractions = filteredFiles.reduce((sum, sf) => sum + Number(sf.interactions || 0), 0);
  const totalTokens = filteredFiles.reduce((sum, sf) => sum + Number(sf.tokens || 0), 0);
  const totalContextRefs = filteredFiles.reduce((sum, sf) => sum + getTotalContextRefs(sf.contextReferences), 0);
  const agg = aggregateContextRefs(filteredFiles);
  return `${buildEditorPanelsHtml(detailedFiles, editorStats, editors)}${buildSessionSummaryCardsHtml(filteredFiles, detailedFiles, totalInteractions, totalTokens, totalContextRefs, agg, zeroInteractionCount)}${buildSessionTableHtml(filteredFiles)}`;
}

type DebugStateRow =
  | { kind: "counter"; key: string; label: string; value: number }
  | { kind: "flag"; key: string; label: string; value: boolean }
  | { kind: "string"; key: string; label: string; value: string };

function renderDebugStateValueCell(row: DebugStateRow): string {
  if (row.kind === "counter") {
    return `<input type="number" class="debug-counter-input" data-key="${escapeHtml(row.key)}" value="${row.value}" min="0" step="1"
          style="width:70px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 2px 6px; font-family: var(--vscode-editor-font-family, monospace);" />`;
  }
  if (row.kind === "flag") {
    return `<input type="checkbox" class="debug-flag-input" data-key="${escapeHtml(row.key)}" ${row.value ? 'checked' : ''} />
        <span style="margin-left:6px; font-family: var(--vscode-editor-font-family, monospace);">${row.value ? '✅ true' : '❌ false'}</span>`;
  }
  const display = row.value ? `✅ ${escapeHtml(row.value)}` : '❌ (not set)';
  return `<span style="font-family: var(--vscode-editor-font-family, monospace);">${display}</span>`;
}

function renderDebugStateActionCell(row: DebugStateRow): string {
  if (row.kind === "string") { return ""; }
  const buttonClass = row.kind === "counter" ? "debug-counter-set" : "debug-flag-set";
  return `<button class="button secondary ${buttonClass}" data-key="${escapeHtml(row.key)}" style="padding: 2px 10px; font-size: 12px;">Set</button>`;
}

const DEBUG_STATE_COLUMNS: DataTableColumn<DebugStateRow>[] = [
  { id: "key", label: "", rowHeader: true, render: (row) => row.label },
  { id: "value", label: "", render: (row) => ({ html: renderDebugStateValueCell(row) }) },
  { id: "action", label: "", render: (row) => ({ html: renderDebugStateActionCell(row) }) },
];

function renderDebugStateTable(tableId: string, ariaLabel: string, rows: DebugStateRow[]): string {
  return renderDataTable({
    tableId,
    ariaLabel,
    rows,
    columns: DEBUG_STATE_COLUMNS,
    pageSize: false,
    showHeader: false,
    className: "data-table--key-value data-table--compact",
  });
}

function renderDebugTab(counters: GlobalStateCounters | undefined): string {
  const c = counters ?? { openCount: 0, unknownMcpOpenCount: 0, fluencyBannerDismissed: false, unknownMcpDismissedVersion: '', efficiencyTabBannerDismissed: false };
  return `
    <div id="tab-debug" class="tab-content">
      <div class="info-box">
        <div class="info-box-title">🐛 Debug — Global State Counters</div>
        <div>Visible only when a debugger is attached. Edit counters and dismissed flags stored in VS Code global state, then click Set to apply. Changes take effect immediately.</div>
      </div>
      <div class="cache-details">
        <h4>Notification Counters</h4>
        ${renderDebugStateTable("diagnostics-debug-counters", "Notification Counters", [
          { kind: "counter", key: 'extension.openCount', label: 'extension.openCount (fluency banner threshold: 5)', value: c.openCount },
          { kind: "counter", key: 'extension.unknownMcpOpenCount', label: 'extension.unknownMcpOpenCount (unknown MCP threshold: 8)', value: c.unknownMcpOpenCount },
        ])}
        <h4 style="margin-top:16px;">Dismissed Flags</h4>
        ${renderDebugStateTable("diagnostics-debug-flags", "Dismissed Flags", [
          { kind: "flag", key: 'news.fluencyScoreBanner.v1.dismissed', label: 'news.fluencyScoreBanner.v1.dismissed', value: c.fluencyBannerDismissed },
          { kind: "string", key: 'news.unknownMcpTools.dismissedVersion', label: 'news.unknownMcpTools.dismissedVersion', value: c.unknownMcpDismissedVersion },
          { kind: "flag", key: 'news.efficiencyTab.v1.dismissed', label: 'news.efficiencyTab.v1.dismissed', value: c.efficiencyTabBannerDismissed },
        ])}
        <div style="margin-top: 16px;">
          <button class="button secondary" id="btn-reset-debug-counters"><span>🔄</span><span>Reset All Counters &amp; Dismissed Flags</span></button>
        </div>
      </div>
    </div>`;
}

const MODEL_USAGE_PERIOD_ORDER: Period[] = ["allTime", "lastMonth", "currentMonth", "thisWeek", "today"];
const MODEL_USAGE_PERIOD_TO_TIME_RANGE: Record<string, string> = {
  today: "today",
  thisWeek: "week",
  currentMonth: "month",
  lastMonth: "lastMonth",
  allTime: "all",
  yesterday: "yesterday",
};
const MODEL_USAGE_TIME_RANGE_TO_PERIOD: Record<string, string> = {
  today: "today",
  week: "thisWeek",
  month: "currentMonth",
  lastMonth: "lastMonth",
  all: "allTime",
  yesterday: "yesterday",
};

function renderModelUsageTimeSelector(disabled: boolean = false): void {
  const wrapper = document.getElementById("model-usage-time-selector");
  if (!wrapper) { return; }
  wrapper.replaceChildren();
  const selectedPeriod = MODEL_USAGE_TIME_RANGE_TO_PERIOD[currentModelUsageTimeRange] ?? "allTime";
  const { select } = createPeriodSelector({
    id: "model-usage-time-select",
    selected: selectedPeriod,
    periods: MODEL_USAGE_PERIOD_ORDER,
    extraOptions: [{ value: "yesterday", label: "Yesterday" }],
    label: "",
    onChange: (value) => {
      const timeRange = MODEL_USAGE_PERIOD_TO_TIME_RANGE[value];
      if (!timeRange) { return; }
      currentModelUsageTimeRange = timeRange;
      triggerModelUsageAnalysis();
    },
  });
  select.disabled = disabled;
  wrapper.append(select);
}

function setupStorageLinkHandlers(): void {
  document.querySelectorAll(".open-storage-link").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const path = decodeURIComponent(
        (link as HTMLElement).getAttribute("data-path") || "",
      );
      if (path) {
        vscode.postMessage({ command: "revealPath", path });
      }
    });
  });
}

function setupGitHubAuthHandlers(): void {
  document.getElementById('btn-authenticate-github')?.addEventListener('click', () => {
    vscode.postMessage({ command: 'authenticateGitHub' });
  });

  document.getElementById('btn-sign-out-github')?.addEventListener('click', () => {
    vscode.postMessage({ command: 'signOutGitHub' });
  });
}

function activateSubtab(subtabId: string): boolean {
  const subtabEl = document.querySelector(`.subtab[data-subtab="${subtabId}"]`);
  const contentEl = document.getElementById(`subtab-${subtabId}`);
  if (subtabEl && contentEl) {
    const subtabBar = subtabEl.closest(".subtab-bar");
    if (subtabBar) {
      subtabBar.querySelectorAll(".subtab").forEach((s) => s.classList.remove("active"));
    }
    document.querySelectorAll(".subtab-content").forEach((c) => c.classList.remove("active"));
    subtabEl.classList.add("active");
    contentEl.classList.add("active");
    return true;
  }
  return false;
}

function activateTab(tabId: string): boolean {
  const tabButton = document.querySelector(`.tab[data-tab="${tabId}"]`);
  const tabContent = document.getElementById(`tab-${tabId}`);

  // A tab the host hides (the desktop app hides Model Usage) cannot be opened: a saved or
  // requested tab id would otherwise deactivate every panel and leave the view blank.
  if (tabButton && tabContent && !isHiddenByHost(tabButton)) {
    document
      .querySelectorAll(".tab")
      .forEach((t) => t.classList.remove("active"));
    document
      .querySelectorAll(".tab-content")
      .forEach((c) => c.classList.remove("active"));

    tabButton.classList.add("active");
    tabContent.classList.add("active");
    // Let the host record the subview so the what's-new announcer can skip tabs
    // the user already found for themselves. Fire-and-forget.
    vscode.postMessage({ command: "viewTabOpened", view: "diagnostics", tab: tabId });
    if (tabId === "model-usage") {
      const resultsDiv = document.getElementById("model-usage-results");
      if (resultsDiv && !resultsDiv.innerHTML.trim()) { triggerModelUsageAnalysis(); }
    }
    if (tabId === "environments" && initialData?.syncedUsageTab === "usage" && !syncedUsageRequested) { requestSyncedUsage(); }
    return true;
  }
  return false;
}

/** Which group tab (Diagnostics / Settings / About) each leaf tab lives under. */
const TAB_GROUPS: Record<string, string[]> = {
  // Keep in step with the leaf-tab bars in renderTabBars: a tab rendered in a bar but missing
  // here can never be picked by firstAvailableTabInGroup, and groupOfTab only resolves it by
  // falling through to the "diagnostics" default rather than by actually knowing its group.
  diagnostics: ["report", "sessions", "environments", "cache", "path-analyzer", "model-usage", "otel-delta"],
  settings: ["display", "backend", "github", "debug"],
  about: [...ABOUT_TABS],
};

function groupOfTab(tabId: string): string {
  for (const [group, tabs] of Object.entries(TAB_GROUPS)) {
    if (tabs.includes(tabId)) { return group; }
  }
  return "diagnostics";
}

function isKnownDiagnosticsTab(tabId: string): boolean {
  return Object.values(TAB_GROUPS).some((tabs) => tabs.includes(tabId));
}

/**
 * Requested by the extension host (e.g. the What's New "Take me there" action) to land on a
 * specific tab, including switching its group's leaf bar into view — a plain tab-button click
 * only ever needs activateTab() since the user is already looking at that group's leaf bar. If
 * the tab bar doesn't exist yet (renderLayout() hasn't run — see pendingSwitchTabTo's comment),
 * stash the request instead of silently dropping it.
 */
function handleSwitchTab(message: DiagMessage): void {
  const tab = String(message.tab ?? "");
  if (!isKnownDiagnosticsTab(tab)) { return; }
  if (activateTab(tab)) {
    activateGroup(groupOfTab(tab));
    diagState.patch({ activeTab: tab });
    return;
  }
  pendingSwitchTabTo = tab;
}

/** The first leaf tab in a group that actually has a rendered button (handles the conditional Debug tab). */
function firstAvailableTabInGroup(groupId: string): string | undefined {
  return TAB_GROUPS[groupId]?.find((id) => {
    const tabButton = document.querySelector(`.tab[data-tab="${id}"]`);
    return !!tabButton && !isHiddenByHost(tabButton);
  });
}

/** Shows the leaf tab bar for the given group and hides the others; does not change which leaf tab is active. */
function activateGroup(groupId: string): boolean {
  const groupButton = document.querySelector(`.group-tab[data-group="${groupId}"]`);
  const leafBar = document.querySelector(`.leaf-tabs[data-group="${groupId}"]`);
  if (!groupButton || !leafBar) { return false; }

  document.querySelectorAll(".group-tab").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll<HTMLElement>(".leaf-tabs").forEach((b) => { b.style.display = "none"; });

  groupButton.classList.add("active");
  (leafBar as HTMLElement).style.display = "flex";
  return true;
}

function setupGroupHandlers(): void {
  document.querySelectorAll(".group-tab").forEach((button) => {
    button.addEventListener("click", () => {
      const groupId = (button as HTMLElement).getAttribute("data-group");
      if (!groupId || !activateGroup(groupId)) { return; }

      const activeTabInGroup = document.querySelector(`.leaf-tabs[data-group="${groupId}"] .tab.active`);
      if (!activeTabInGroup) {
        const nextTab = firstAvailableTabInGroup(groupId);
        if (nextTab && activateTab(nextTab)) {
          diagState.patch({ activeTab: nextTab });
        }
      }
    });
  });
}

/** Filters change which rows the session table shows, so go back to its first page. */
function applySessionFilterChange(): void {
  setDataTableState(SESSION_TABLE_ID, { page: 1 });
  reRenderTable();
}

function setupEditorFilterHandlers(): void {
  document.querySelectorAll(".editor-panel").forEach((panel) => {
    panel.addEventListener("click", () => {
      const editor = (panel as HTMLElement).getAttribute("data-editor");
      currentEditorFilter = editor === "" ? null : editor;
      applySessionFilterChange();
    });
  });
}

function setupContextRefFilterHandlers(): void {
  document.querySelectorAll(".context-ref-filter").forEach((filter) => {
    filter.addEventListener("click", () => {
      const refType = (filter as HTMLElement).getAttribute(
        "data-ref-type",
      ) as keyof ContextReferenceUsage | null;

      if (currentContextRefFilter === refType) {
        currentContextRefFilter = null;
      } else {
        currentContextRefFilter = refType;
      }
      applySessionFilterChange();
    });
  });
}

function setupUnattributedFilterHandler(): void {
  const checkbox = document.getElementById("show-only-unattributed") as HTMLInputElement | null;
  if (checkbox) {
    checkbox.addEventListener("change", () => {
      showOnlyUnattributed = checkbox.checked;
      applySessionFilterChange();
    });
  }
}

function setupZeroInteractionFilterHandler(): void {
  const checkbox = document.getElementById("hide-empty-sessions") as HTMLInputElement | null;
  if (checkbox) {
    checkbox.addEventListener("change", () => {
      hideEmptySessions = checkbox.checked;
      applySessionFilterChange();
    });
  }
}

function setupBackendButtonHandlers(): void {
  document
    .getElementById("btn-configure-backend")
    ?.addEventListener("click", () => {
      vscode.postMessage({ command: "configureBackend" });
    });

  document
    .getElementById("btn-configure-backend-team")
    ?.addEventListener("click", () => {
      diagState.patch({ activeTab: "backend", activeSubtab: "backend-teamserver" });
      vscode.postMessage({ command: "configureTeamServer" });
    });

  document
    .getElementById("btn-team-server-auth-warning")
    ?.addEventListener("click", () => {
      vscode.postMessage({ command: "authenticateGitHub" });
    });

  document
    .getElementById("btn-open-display-settings")
    ?.addEventListener("click", () => {
      vscode.postMessage({ command: "openDisplaySettings" });
    });
}

function setupDisplaySettingHandlers(): void {
  document
    .getElementById("select-show-tokens")
    ?.addEventListener("change", (e) => {
      const value = (e.target as HTMLSelectElement).value;
      vscode.postMessage({ command: "updateDisplaySetting", key: "display.statusBar.showTokens", value });
    });

  document
    .getElementById("select-show-cost")
    ?.addEventListener("change", (e) => {
      const value = (e.target as HTMLSelectElement).value;
      vscode.postMessage({ command: "updateDisplaySetting", key: "display.statusBar.showCost", value });
    });

  document
    .getElementById("input-monthly-budget")
    ?.addEventListener("change", (e) => {
      const input = e.target as HTMLInputElement;
      const raw = parseFloat(input.value);
      const value = isNaN(raw) ? 0 : Math.min(99999, Math.max(0, Math.round(raw * 100) / 100));
      input.value = value.toString();
      vscode.postMessage({ command: "updateDisplaySetting", key: "display.statusBar.monthlyBudget", value });
    });
}

function setupSubtabHandlers(): void {
  document.querySelectorAll(".subtab").forEach((subtab) => {
    subtab.addEventListener("click", () => {
      const subtabId = (subtab as HTMLElement).getAttribute("data-subtab");
      if (!subtabId) {
        return;
      }
      const subtabBar = subtab.closest(".subtab-bar");
      if (subtabBar) {
        subtabBar.querySelectorAll(".subtab").forEach((s) => s.classList.remove("active"));
      }
      document.querySelectorAll(".subtab-content").forEach((c) => c.classList.remove("active"));
      subtab.classList.add("active");
      document.getElementById(`subtab-${subtabId}`)?.classList.add("active");
      diagState.patch({ activeSubtab: subtabId });
    });
  });
}

function reRenderTable(): void {
  const container = document.getElementById("session-table-container");
  if (container) {
    setHtml(container, renderSessionTable(storedDetailedFiles, isLoading));
    if (!isLoading) {
      setupEditorFilterHandlers();
      setupContextRefFilterHandlers();
      setupZeroInteractionFilterHandler();
      setupUnattributedFilterHandler();
    }
  }
}

const FILE_LINK_SELECTOR = ".session-file-link, .view-formatted-link, .reveal-link, .report-editor-link";
let fileLinksDelegated = false;

/**
 * One delegated listener for the file/folder links in table cells, so links keep working after a
 * table re-renders itself on sort or page changes.
 */
function setupFileLinks(): void {
  if (fileLinksDelegated) { return; }
  fileLinksDelegated = true;
  document.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.(FILE_LINK_SELECTOR) as HTMLElement | null;
    if (!link) { return; }
    e.preventDefault();
    if (link.classList.contains("session-file-link")) {
      vscode.postMessage({ command: "openSessionFile", file: decodeURIComponent(link.getAttribute("data-file") || "") });
    } else if (link.classList.contains("view-formatted-link")) {
      vscode.postMessage({ command: "openFormattedJsonlFile", file: decodeURIComponent(link.getAttribute("data-file") || "") });
    } else if (link.classList.contains("reveal-link")) {
      vscode.postMessage({ command: "revealPath", path: decodeURIComponent(link.getAttribute("data-path") || "") });
    } else {
      vscode.postMessage({ command: "reportNewEditorPath", path: decodeURIComponent(link.getAttribute("data-path") || "") });
    }
  });
}

function updateCacheNumbers(): void {
  const cacheTabContent = document.getElementById("tab-cache");
  if (cacheTabContent) {
    const summaryCards = cacheTabContent.querySelectorAll(".summary-card");
    if (summaryCards.length >= 4) {
      const entriesValue = summaryCards[0]?.querySelector(".summary-value");
      if (entriesValue) {
        entriesValue.textContent = "0";
      }

      const sizeValue = summaryCards[1]?.querySelector(".summary-value");
      if (sizeValue) {
        sizeValue.textContent = "0 MB";
      }

      const lastUpdatedValue =
        summaryCards[2]?.querySelector(".summary-value");
      if (lastUpdatedValue) {
        lastUpdatedValue.textContent = "Never";
      }

      const ageValue = summaryCards[3]?.querySelector(".summary-value");
      if (ageValue) {
        ageValue.textContent = "N/A";
      }
    }
  }
}

function setupFolderAnalyzerHandlers(): void {
  document.getElementById("btn-browse-folder")?.addEventListener("click", () => {
    vscode.postMessage({ command: "pickFolder" });
  });

  document.getElementById("btn-analyze-folder")?.addEventListener("click", () => {
    const input = document.getElementById("folder-path-input") as HTMLInputElement | null;
    const select = document.getElementById("tool-type-select") as HTMLSelectElement | null;
    const folderPath = input?.value.trim() ?? "";

    if (!folderPath) {
      if (input) {
        input.style.borderColor = "#d97706";
        input.focus();
      }
      return;
    }
    if (input) {
      input.style.borderColor = "";
    }

    const btn = document.getElementById("btn-analyze-folder") as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      setHtml(btn, "<span>⏳</span><span>Analyzing…</span>");
    }

    const resultsDiv = document.getElementById("folder-analysis-results");
    if (resultsDiv) {
      setHtml(resultsDiv, `
          <div class="analyzer-loading">
            <span class="spinner" style="width:18px;height:18px;border:2px solid var(--link-color);border-top-color:transparent;border-radius:50%;display:inline-block;animation:spin 0.7s linear infinite;"></span>
            <span>Scanning files…</span>
          </div>`);
    }

    vscode.postMessage({
      command: "analyzeFolder",
      folderPath,
      toolType: select?.value ?? "auto",
    });
  });
}

function triggerModelUsageAnalysis(): void {
  const select = document.getElementById("model-usage-editor-select") as HTMLSelectElement | null;
  if (!select || select.disabled) { return; }
  const editor = select.value || "all";
  const timeRange = currentModelUsageTimeRange || "all";

  const resultsDiv = document.getElementById("model-usage-results");
  if (resultsDiv) {
    setHtml(resultsDiv, `
        <div class="analyzer-loading">
          <span class="spinner" style="width:18px;height:18px;border:2px solid var(--link-color);border-top-color:transparent;border-radius:50%;display:inline-block;animation:spin 0.7s linear infinite;"></span>
          <span>Aggregating model usage…</span>
        </div>`);
  }

  vscode.postMessage({ command: "analyzeModelUsage", editor, timeRange });
}

function setupModelUsageHandlers(): void {
  document.getElementById("model-usage-editor-select")?.addEventListener("change", () => {
    triggerModelUsageAnalysis();
  });
}

/** Replaces the picker's counts with those for the chosen range, keeping the user's selection. */
function refreshModelUsageEditorOptions(editorCounts: unknown): void {
  const select = document.getElementById("model-usage-editor-select") as HTMLSelectElement | null;
  if (!select || !editorCounts || typeof editorCounts !== "object") { return; }
  const selected = select.value;
  const counts: Record<string, number> = { ...(editorCounts as Record<string, number>) };
  if (selected !== "all" && !(selected in counts)) { counts[selected] = 0; }
  setHtml(select, renderModelUsageEditorOptions(counts));
  select.value = selected;
}

function buildModelUsageNotice(title: string, body: string): string {
  return `
    <div class="info-box" style="margin: 0 0 12px;">
      <div class="info-box-title">⚠️ ${escapeHtml(title)}</div>
      <div>${escapeHtml(body)}</div>
    </div>`;
}

function handleModelUsageScanProgress(message: DiagMessage): void {
  const status = document.getElementById("model-usage-status");
  if (status) { status.textContent = localizeFormat("diagnostics.pricingCheck.scanProgress", Number(message.processed || 0), Number(message.total || 0)); }
}

function handleModelUsageResult(message: DiagMessage): void {
  const resultsDiv = document.getElementById("model-usage-results");
  if (!resultsDiv) { return; }
  const status = document.getElementById("model-usage-status");
  if (status) { status.textContent = ""; }
  if (typeof message.timeRange === "string" && message.timeRange) {
    currentModelUsageTimeRange = message.timeRange;
    renderModelUsageTimeSelector(false);
  }
  if (message.stillLoading) {
    setHtml(resultsDiv, `
      <div class="info-box" style="margin-top: 12px;">
        <div class="info-box-title">⏳ Still loading session files</div>
        <div>Session files are still being scanned in the background. Wait a moment (watch the "Session Files" tab count) and try again.</div>
      </div>`);
    return;
  }
  if (message.scanFailed) {
    setHtml(resultsDiv, buildModelUsageNotice(localize("diagnostics.pricingCheck.scanFailed.title"), localize("diagnostics.pricingCheck.scanFailed.body")));
    return;
  }
  refreshModelUsageEditorOptions(message.editorCounts);
  const unreadableCount = Number(message.unreadableCount || 0);
  const unreadableNotice = unreadableCount > 0
    ? buildModelUsageNotice(localize("diagnostics.pricingCheck.unreadable.title"), localizeFormat("diagnostics.pricingCheck.unreadable.body", unreadableCount))
    : "";
  setHtml(resultsDiv, unreadableNotice + renderModelUsageResults(
    String(message.editor || "all"),
    Number(message.fileCount || 0),
    Number(message.filesWithUsage || 0),
    (message.rows || []) as ModelUsageRow[],
    Number(message.totalCost || 0),
    message.supportsCache1h !== false,
    String(message.timeRange || "all"),
  ));
}

function setupTabHandlers(): void {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const tabId = (tab as HTMLElement).getAttribute("data-tab");

      if (tabId && activateTab(tabId)) {
        diagState.patch({ activeTab: tabId });
      }
    });
  });
}

function handleClearCacheClick(target: HTMLElement): void {
  target.style.background = "#d97706";
  setHtml(target, "<span>⏳</span><span>Clearing...</span>");
  if (target instanceof HTMLButtonElement) {
    target.disabled = true;
  }
  updateCacheNumbers();
  vscode.postMessage({ command: "clearCache" });
}

function handleDebugCounterSetClick(target: HTMLElement): void {
  const key = target.getAttribute("data-key");
  const row = target.closest("tr");
  const input = row?.querySelector(".debug-counter-input") as HTMLInputElement | null;
  if (key && input) {
    const value = parseInt(input.value, 10);
    if (!isNaN(value)) {
      vscode.postMessage({ command: "setDebugCounter", key, value });
    }
  }
}

function handleDebugFlagSetClick(target: HTMLElement): void {
  const key = target.getAttribute("data-key");
  const row = target.closest("tr");
  const input = row?.querySelector(".debug-flag-input") as HTMLInputElement | null;
  if (key && input) {
    vscode.postMessage({ command: "setDebugFlag", key, value: input.checked });
  }
}

function handleEnvironmentsClick(buttonId: string): void {
  if (buttonId === ENVIRONMENTS_CHECK_BUTTON || buttonId === ENVIRONMENTS_ACCESS_BUTTON) {
    // Only the access button may bring up VS Code's sign-in prompt.
    requestSyncedUsage(buttonId === ENVIRONMENTS_ACCESS_BUTTON);
  }
  if (buttonId === ENVIRONMENTS_UPLOAD_ON_BUTTON || buttonId === ENVIRONMENTS_UPLOAD_OFF_BUTTON) {
    vscode.postMessage({ command: "setSyncedUsageUpload", enabled: buttonId === ENVIRONMENTS_UPLOAD_ON_BUTTON });
  }
  if (buttonId === ENVIRONMENTS_TOTALS_ON_BUTTON || buttonId === ENVIRONMENTS_TOTALS_OFF_BUTTON) {
    vscode.postMessage({ command: "setSyncedUsageTotals", enabled: buttonId === ENVIRONMENTS_TOTALS_ON_BUTTON });
  }
  if (buttonId === ENVIRONMENTS_SETUP_BUTTON) {
    vscode.postMessage({ command: "setUpSyncedUsage" });
  }
}

function handleGlobalClickEvent(event: MouseEvent): void {
  // Resolve to the button: these have <span> children, and a click usually lands on one of them.
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("button");
  if (!target) { return; }
  if (target.id === "btn-clear-cache" || target.id === "btn-clear-cache-tab") {
    handleClearCacheClick(target);
  }
  handleEnvironmentsClick(target.id);
  if (target.id === "btn-reset-insights-tab") {
    vscode.postMessage({ command: "resetInsightsState" });
  }
  if (target.id === "btn-reset-debug-counters") {
    vscode.postMessage({ command: "resetDebugCounters" });
  }
  if (target.id === "btn-reset-discovered-editors") {
    vscode.postMessage({ command: "resetDiscoveredEditors" });
  }
  if (target.classList.contains("debug-counter-set")) {
    handleDebugCounterSetClick(target);
  }
  if (target.classList.contains("debug-flag-set")) {
    handleDebugFlagSetClick(target);
  }
}

function setupButtonHandlers(): void {
  document.getElementById("btn-copy")?.addEventListener("click", () => {
    vscode.postMessage({ command: "copyReport" });
  });

  document.getElementById("btn-issue")?.addEventListener("click", () => {
    vscode.postMessage({ command: "openIssue" });
  });

  document.addEventListener("click", handleGlobalClickEvent);

  wireNavButtons(vscode);
  wireExtensionPointButtons(vscode);
}

type DiagMessage = Record<string, any>;

function handleDiagnosticReport(message: DiagMessage): void {
  if (Array.isArray(message.skippedSessionFiles)) {
    const html = skippedSessionFilesHtml(message.skippedSessionFiles as SkippedSessionFileRow[]);
    document.querySelectorAll(".skipped-files-slot").forEach(slot => setHtml(slot as HTMLElement, html));
  }
  if (!message.report) { return; }
  const reportTabContent = document.getElementById("tab-report");
  if (!reportTabContent) { return; }
  const processedReport = removeSessionFilesSection(message.report);
  const reportPre = reportTabContent.querySelector(".report-content");
  if (reportPre) { reportPre.textContent = processedReport; }
}

function handleBackendStorageSection(message: DiagMessage): void {
  if (!message.backendStorageInfo) {
    console.warn("diagnosticDataLoaded received but backendStorageInfo is missing or undefined");
    return;
  }
  currentBackendInfo = message.backendStorageInfo;
  if (message.githubAuth !== undefined) { currentGithubAuth = message.githubAuth; }
  const backendTabContent = document.getElementById("tab-backend");
  if (!backendTabContent) { return; }
  const activeSubtabEl = backendTabContent.querySelector(".subtab.active") as HTMLElement | null;
  const previousSubtab = activeSubtabEl?.getAttribute("data-subtab") ?? diagState.restore().activeSubtab;
  setHtml(backendTabContent, renderBackendStoragePanel(currentBackendInfo, currentGithubAuth));
  setupBackendButtonHandlers();
  setupSubtabHandlers();
  if (previousSubtab) {
    activateSubtab(previousSubtab);
    diagState.patch({ activeSubtab: previousSubtab });
  }
  // The early message carries the auth status too: render it now rather than leaving the GitHub
  // Auth tab on its placeholder until diagnosticDataLoaded, which waits on the full stats scan.
  if (message.githubAuth !== undefined) { handleGithubAuthSection(message); }
}

function handleSessionFoldersSection(message: DiagMessage): void {
  if (!message.sessionFolders || message.sessionFolders.length === 0) { return; }
  const reportTabContent = document.getElementById("tab-report");
  if (!reportTabContent) { return; }
  const grouped = groupSessionFolders(message.sessionFolders as SessionFolder[]);
  const foldersEl = buildSessionFoldersElement(grouped);
  const existing = reportTabContent.querySelector(".session-folders-table");
  if (existing) {
    existing.replaceWith(foldersEl);
  } else {
    const reportContent = reportTabContent.querySelector(".report-content");
    if (reportContent) { reportContent.insertAdjacentElement("afterend", foldersEl); }
    else { reportTabContent.appendChild(foldersEl); }
  }
  setupStorageLinkHandlers();
}

function handleCandidatePathsSection(message: DiagMessage): void {
  if (!message.candidatePaths || message.candidatePaths.length === 0) { return; }
  const reportTabContent = document.getElementById("tab-report");
  if (!reportTabContent) { return; }
  reportTabContent.querySelector(".candidate-paths-table")?.remove();
  const candidateEl = buildCandidatePathsElement(message.candidatePaths);
  const foldersTable = reportTabContent.querySelector(".session-folders-table");
  if (foldersTable) {
    foldersTable.insertAdjacentElement("afterend", candidateEl);
  } else {
    const reportContent = reportTabContent.querySelector(".report-content");
    if (reportContent) { reportContent.insertAdjacentElement("afterend", candidateEl); }
    else { reportTabContent.appendChild(candidateEl); }
  }
}

/**
 * Replaces a tab's content element with freshly rendered HTML, preserving its active state.
 * Security contract: `newContent` is built entirely by this view's own render*() functions
 * from structured (non-HTML) data sent by the extension host over postMessage — every
 * interpolated string field is passed through escapeHtml(), and every numeric field through
 * an explicit Number() cast, before being placed into a template literal. Never pass raw
 * message field values into this function directly.
 */
function replaceTabContent(tabId: string, newContent: string, onReplaced?: () => void): void {
  const tabContent = document.getElementById(`tab-${tabId}`);
  if (!tabContent) { return; }
  const wasActive = tabContent.classList.contains("active");
  const temp = document.createElement('div');
  setHtml(temp, newContent);
  const newTab = temp.firstElementChild as HTMLElement | null;
  if (!newTab) { return; }
  if (wasActive) { newTab.classList.add("active"); }
  tabContent.replaceWith(newTab);
  onReplaced?.();
}

function handleGithubAuthSection(message: DiagMessage): void {
  if (message.githubAuth === undefined) { return; }
  const githubTabContent = document.getElementById("tab-github");
  if (githubTabContent) {
    setHtml(githubTabContent, renderGitHubAuthPanel(message.githubAuth));
    setupGitHubAuthHandlers();
  }
}

/** Re-renders the Usage Sources tab body from currentOtelComparison + currentOtelDeltaPeriod, preserving active/tab state. */
function rerenderOtelDeltaTab(): void {
  replaceTabContent("otel-delta", renderOtelDeltaTab(currentOtelComparison, currentOtelDeltaPeriod), setupOtelDeltaPeriodHandler);
}

function setupOtelDeltaPeriodHandler(): void {
  const select = document.getElementById("otel-delta-period") as HTMLSelectElement | null;
  if (!select) { return; }
  select.addEventListener("change", () => {
    currentOtelDeltaPeriod = select.value as OtelDeltaPeriod;
    diagState.patch({ otelDeltaPeriod: currentOtelDeltaPeriod });
    setDataTableState(OTEL_DELTA_TABLE_ID, { page: 1 });
    rerenderOtelDeltaTab();
  });
}

function handleOtelComparisonSection(message: DiagMessage): void {
  if (message.otelComparison === undefined) { return; }
  currentOtelComparison = message.otelComparison as DiagnosticsData['otelComparison'];
  rerenderOtelDeltaTab();
}

/** The host answers with `syncedUsage`: first what it already has, then the result of asking GitHub. */
function requestSyncedUsage(signIn = false): void {
  syncedUsageRequested = true;
  vscode.postMessage({ command: "loadSyncedUsage", signIn });
}

function handleSyncedUsage(message: DiagMessage): void {
  currentSyncedUsage = message.view as SyncedUsageView;
  const focusedId = document.activeElement?.id;
  replaceTabContent("environments", renderEnvironmentsTab("usage", currentSyncedUsage), () => {
    // The buttons are replaced too; the one just pressed keeps the keyboard focus.
    if (focusedId?.startsWith("btn-environments-")) {
      // An on button is replaced by its off button and the other way round.
      const swapped = focusedId.endsWith("-on") ? focusedId.replace(/-on$/, "-off") : focusedId.replace(/-off$/, "-on");
      const replacement = document.getElementById(focusedId) ?? document.getElementById(swapped);
      (replacement ?? document.getElementById(ENVIRONMENTS_CHECK_BUTTON))?.focus();
    }
  });
}

function handleDiagnosticDataLoaded(message: DiagMessage): void {
  if (message.accountBudgets !== undefined) { handleAccountBudgetsUpdated(message); }
  handleDiagnosticReport(message);
  handleBackendStorageSection(message);
  handleSessionFoldersSection(message);
  handleCandidatePathsSection(message);
  handleGithubAuthSection(message);
  handleOtelComparisonSection(message);
  if (syncedUsageRequested && currentSyncedUsage && !currentSyncedUsage.refreshing) { requestSyncedUsage(); }
}

function handleAccountBudgetsUpdated(message: DiagMessage): void {
  const card = document.getElementById("diag-quota-card");
  if (card && Object.prototype.hasOwnProperty.call(message, "quotaEntitlements")) {
    // Re-render the whole card: sign-out or a removed account clears the quota figures, not just the list.
    const rendered = document.createElement("div");
    setHtml(rendered, renderQuotaCardHtml({
      quotaEntitlements: message.quotaEntitlements as QuotaEntitlements | undefined,
      accountBudgets: message.accountBudgets as AccountBudgetView[] | undefined,
    }));
    const fresh = rendered.firstElementChild;
    if (fresh) { card.replaceWith(fresh); }
    // The Monthly Budget card's hint reads the same quota, so it must follow the card (sign-out / account switch).
    const hint = document.getElementById("diag-api-budget-hint");
    if (hint) { setHtml(hint, renderApiBudgetHintHtml(message.quotaEntitlements as QuotaEntitlements | undefined)); }
    return;
  }
  const container = document.getElementById("diag-account-budgets");
  if (container) { setHtml(container, renderAccountBudgetsHtml(message.accountBudgets as AccountBudgetView[] | undefined)); }
}

function handleGithubAuthUpdated(message: DiagMessage): void {
  currentGithubAuth = message.githubAuth;
  const githubTabContent = document.getElementById("tab-github");
  if (githubTabContent) {
    setHtml(githubTabContent, renderGitHubAuthPanel(currentGithubAuth));
    setupGitHubAuthHandlers();
  }
  const backendTabContent = document.getElementById("tab-backend");
  if (backendTabContent && currentBackendInfo) {
    const activeSubtabEl = backendTabContent.querySelector(".subtab.active") as HTMLElement | null;
    const previousSubtab = activeSubtabEl?.getAttribute("data-subtab");
    setHtml(backendTabContent, renderBackendStoragePanel(currentBackendInfo, currentGithubAuth));
    setupBackendButtonHandlers();
    setupSubtabHandlers();
    if (previousSubtab) {
      activateSubtab(previousSubtab);
    }
  }
}

function handleDiagnosticDataError(message: DiagMessage): void {
  console.error("Error loading diagnostic data:", message.error);
  const rootEl = document.getElementById("root");
  if (rootEl) {
    const errorDiv = document.createElement("div");
    errorDiv.style.cssText =
      "color: #ff6b6b; padding: 20px; text-align: center;";
    setHtml(errorDiv, `
<h3><span class="codicon codicon-warning"></span> Error Loading Diagnostic Data</h3>
<p>${escapeHtml(message.error || "Unknown error")}</p>
`);
    rootEl.insertBefore(errorDiv, rootEl.firstChild);
  }
}

function handleSessionFilesLoadProgress(message: DiagMessage): void {
  const processed = Number(message.processed || 0);
  const total = Number(message.total || 0);
  const progressText = total > 0 ? `Analyzing files… (${processed} / ${total})` : "Analyzing files…";

  const sessionSubtext = document.getElementById("session-loading-subtext");
  if (sessionSubtext) { sessionSubtext.textContent = progressText; }

  const reportSubtext = document.getElementById("report-loading-subtext");
  if (reportSubtext) { reportSubtext.textContent = progressText; }

  const modelUsageStatus = document.getElementById("model-usage-status");
  if (modelUsageStatus) {
    modelUsageStatus.textContent = total > 0 ? `⏳ Loading sessions… (${processed}/${total})` : "⏳ Loading sessions…";
  }
}

function handleSessionFilesLoaded(message: DiagMessage): void {
  storedDetailedFiles = sanitizeDetailedSessionFiles(message.detailedSessionFiles);
  isLoading = false;

  const sessionsTab = document.querySelector('.tab[data-tab="sessions"]');
  if (sessionsTab) {
    sessionsTab.textContent = `📁 Session Files (${storedDetailedFiles.length})`;
  }

  const modelUsageSelect = document.getElementById("model-usage-editor-select") as HTMLSelectElement | null;
  if (modelUsageSelect) {
    setHtml(modelUsageSelect, renderModelUsageEditorOptions(editorCountsFromFiles(storedDetailedFiles)));
    modelUsageSelect.disabled = false;
  }
  renderModelUsageTimeSelector(false);
  const modelUsageStatus = document.getElementById("model-usage-status");
  if (modelUsageStatus) { modelUsageStatus.textContent = ""; }

  // Each analysis scans every session file, so wait until the tab is being looked at. Results
  // already on screen are refreshed, since the load that just finished may follow a cache clear.
  const modelUsageResults = document.getElementById("model-usage-results");
  const modelUsageTabOpen = document.getElementById("tab-model-usage")?.classList.contains("active");
  if (modelUsageTabOpen || modelUsageResults?.innerHTML.trim()) { triggerModelUsageAnalysis(); }

  reRenderTable();
}

function handleCacheCleared(): void {
  const btnReport = document.getElementById(
    "btn-clear-cache",
  ) as HTMLButtonElement | null;
  const btnTab = document.getElementById(
    "btn-clear-cache-tab",
  ) as HTMLButtonElement | null;
  if (btnReport) {
    btnReport.style.background = "#2d6a4f";
    setHtml(btnReport, `<span>✅</span><span>${escapeHtml(localize('diagnostics.cache.clearedButton'))}</span>`);
    btnReport.disabled = false;
  }
  if (btnTab) {
    btnTab.style.background = "#2d6a4f";
    setHtml(btnTab, `<span>✅</span><span>${escapeHtml(localize('diagnostics.cache.clearedButton'))}</span>`);
    btnTab.disabled = false;
  }

  setTimeout(() => {
    if (btnReport) {
      btnReport.style.background = "";
      setHtml(btnReport, `<span>🗑️</span><span>${escapeHtml(localize('diagnostics.cache.clearButton'))}</span>`);
    }
    if (btnTab) {
      btnTab.style.background = "";
      setHtml(btnTab, `<span>🗑️</span><span>${escapeHtml(localize('diagnostics.cache.clearButton'))}</span>`);
    }
  }, 2000);
}

function updateCacheSummaryCards(cacheInfo: any, summaryCards: NodeListOf<Element>): void {
  if (summaryCards.length < 4) { return; }
  const entriesValue = summaryCards[0]?.querySelector(".summary-value");
  if (entriesValue) { entriesValue.textContent = String(cacheInfo.size); }
  const sizeValue = summaryCards[1]?.querySelector(".summary-value");
  if (sizeValue) { sizeValue.textContent = `${cacheInfo.sizeInMB.toFixed(2)} MB`; }
  const lastUpdatedValue = summaryCards[2]?.querySelector(".summary-value");
  if (lastUpdatedValue) { lastUpdatedValue.textContent = new Date(cacheInfo.lastUpdated).toLocaleString(); }
  const ageValue = summaryCards[3]?.querySelector(".summary-value");
  if (ageValue) { ageValue.textContent = "0 seconds ago"; }
}

function handleCacheRefreshed(message: DiagMessage): void {
  if (!message.cacheInfo) { return; }
  const cacheTabContent = document.getElementById("tab-cache");
  if (!cacheTabContent) { return; }
  updateCacheSummaryCards(message.cacheInfo, cacheTabContent.querySelectorAll(".summary-card"));
}

function handleFolderPicked(message: DiagMessage): void {
  const input = document.getElementById("folder-path-input") as HTMLInputElement | null;
  if (input && message.folderPath) {
    input.value = message.folderPath;
    input.style.borderColor = "";
  }
}

function handleFolderAnalysisResult(message: DiagMessage): void {
  const btn = document.getElementById("btn-analyze-folder") as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = false;
    setHtml(btn, "<span>🔍</span><span>Analyze</span>");
  }
  const resultsDiv = document.getElementById("folder-analysis-results");
  if (resultsDiv) {
    if (message.error) {
      setHtml(resultsDiv, `
        <div class="info-box" style="border-color: #d97706; background: rgba(217,119,6,0.08); margin-top: 12px;">
          <div class="info-box-title">⚠️ Analysis Error</div>
          <div>${escapeHtml(message.error)}</div>
        </div>`);
    } else {
      setHtml(resultsDiv, renderFolderAnalysisResults(
        message.files || [],
        message.totalScanned || 0,
        message.parseErrors || 0,
        message.truncated || false,
        escapeHtml(String(message.folderPath || "")),
      ));
    }
  }
}

const DIAG_MESSAGE_HANDLERS: Record<string, (message: DiagMessage) => void> = {
  diagnosticDataLoaded: handleDiagnosticDataLoaded,
  backendStorageInfoLoaded: handleBackendStorageSection,
  githubAuthUpdated: handleGithubAuthUpdated,
  accountBudgetsUpdated: handleAccountBudgetsUpdated,
  diagnosticDataError: handleDiagnosticDataError,
  sessionFilesLoadProgress: handleSessionFilesLoadProgress,
  cacheCleared: handleCacheCleared,
  cacheRefreshed: handleCacheRefreshed,
  folderPicked: handleFolderPicked,
  folderAnalysisResult: handleFolderAnalysisResult,
  modelUsageResult: handleModelUsageResult,
  modelUsageScanProgress: handleModelUsageScanProgress,
  switchTab: handleSwitchTab,
  syncedUsage: handleSyncedUsage,
};

function setupMessageHandlers(): void {
  watchHostConnection();
  registerMessageHandler((message: DiagMessage) => {
    // Only one command carries a payload-shaped guard beyond its name, so it stays a special case
    // rather than forcing every entry in the table above to encode its own dispatch condition.
    if (message.command === "sessionFilesLoaded") {
      if (message.detailedSessionFiles) { handleSessionFilesLoaded(message); }
      return;
    }
    DIAG_MESSAGE_HANDLERS[message.command]?.(message);
  });
}

/** The group-tab bars (Diagnostics / Settings / About) atop the diagnostics panel. */
function renderTabBars(data: DiagnosticsData, detailedFiles: SessionFileDetails[]): string {
  return `
<div class="tabs group-tabs">
<button class="group-tab active" data-group="diagnostics">🩺 Diagnostics</button>
<button class="group-tab" data-group="settings">⚙️ Settings</button>
${hasAboutGroup(data) ? aboutGroupButtonHtml() : ''}
</div>

<div class="tabs leaf-tabs" data-group="diagnostics" style="display: flex;">
<button class="tab active" data-tab="report">📋 Report</button>
<button class="tab" data-tab="sessions">📁 Session Files (${detailedFiles.length})</button>
${data.syncedUsageTab ? `<button class="tab" data-tab="environments">🖥️ ${escapeHtml(localize('diagnostics.environments.tab'))}</button>` : ''}
<button class="tab" data-tab="cache">💾 ${escapeHtml(localize('diagnostics.cache.tab'))}</button>
<button class="tab" data-tab="path-analyzer">🔬 Path Analyzer</button>
<button class="tab" data-tab="model-usage">🧮 ${escapeHtml(localize('diagnostics.pricingCheck.tab'))}</button>
<button class="tab" data-tab="otel-delta">📡 ${escapeHtml(localize('diagnostics.usageSources.tab'))}</button>
</div>

<div class="tabs leaf-tabs" data-group="settings" style="display: none;">
<button class="tab" data-tab="display">⚙️ Display</button>
<button class="tab" data-tab="backend">☁️ Backend Storage</button>
<button class="tab" data-tab="github">🔑 GitHub Auth</button>
${data.isDebugMode ? '<button class="tab" data-tab="debug">🐛 Debug</button>' : ''}
</div>
${hasAboutGroup(data) ? aboutLeafTabsHtml() : ''}`;
}

function buildDiagRootHtml(
  data: DiagnosticsData,
  detailedFiles: SessionFileDetails[],
  escapedReport: string,
): string {
  return `
<style>${themeStyles}</style><style>${dataTableStyles}</style>
<style>${editorLogoStyles}</style><style>${styles}</style><style>${aboutStyles}</style>
<div class="container">
<div class="header">
<div class="header-left">
<span class="header-icon">🔍</span>
<span class="header-title">Diagnostic Report</span>
</div>
<div class="button-row">
${navButtonsHtml("btn-diagnostics", !!data?.backendConfigured)}
</div>
</div>

${renderTabBars(data, detailedFiles)}

${buildDiagReportTabHtml(escapedReport, data.skippedSessionFiles)}

<div id="tab-sessions" class="tab-content">
<div class="info-box"><div class="info-box-title">📁 Session File Analysis</div><div>
This tab shows session files with activity in the last 14 days from all detected editors. </br>
Click on an editor panel to filter, click column headers to sort, and click a file name to open it.
</div></div>
${skippedSessionFilesSlotHtml(data.skippedSessionFiles)}
<div id="session-table-container">${renderSessionTable(detailedFiles, detailedFiles.length === 0)}</div>
</div>

${data.syncedUsageTab ? renderEnvironmentsTab(data.syncedUsageTab, currentSyncedUsage) : ''}
${renderDiagCacheTabHtml(data)}
<div id="tab-backend" class="tab-content">
${renderBackendStoragePanel(data.backendStorageInfo, data.githubAuth)}
</div>

<div id="tab-github" class="tab-content">
${renderGitHubAuthPanel(data.githubAuth)}
</div>
${renderDiagDisplayTabHtml(data)}
${data.isDebugMode ? renderDebugTab(data.globalStateCounters) : ''}
<div id="tab-path-analyzer" class="tab-content">
${renderFolderAnalyzerTab()}
</div>
<div id="tab-model-usage" class="tab-content">
${renderModelUsageTab(detailedFiles, isLoading)}
</div>
${renderOtelDeltaTab(data.otelComparison, currentOtelDeltaPeriod)}
${hasAboutGroup(data) ? aboutTabPanelsHtml() : ''}
</div>
`;
}

/**
 * `backendStorageInfoLoaded` is sent by the host *before* diagnosticDataLoaded (see
 * sendBackendStorageInfoEarly in extension.ts) so the Backend Storage tab can populate before
 * the rest of diagnostics finishes loading. Since the message listener is registered before
 * renderLayout() runs (see setupMessageHandlers() call site), that early message can legitimately
 * arrive first and already have set currentBackendInfo/currentGithubAuth. Prefer that over the
 * (possibly stale/placeholder) value baked into the initial bootstrap payload, so the first paint
 * doesn't silently discard already-received state, and persist the resolved values back to the
 * module-level state so later handlers keep seeing the same data.
 */
function resolveEarlyBackendState(data: DiagnosticsData): Pick<DiagnosticsData, "backendStorageInfo" | "githubAuth"> {
  currentBackendInfo = currentBackendInfo ?? data.backendStorageInfo;
  currentGithubAuth = currentGithubAuth ?? data.githubAuth;
  return { backendStorageInfo: currentBackendInfo, githubAuth: currentGithubAuth };
}

function renderLayout(data: DiagnosticsData): void {
  const root = document.getElementById("root");
  if (!root) {
    return;
  }

  // Initialise module-level render state
  const detailedFiles = data.detailedSessionFiles || [];
  storedDetailedFiles = detailedFiles;
  isLoading = detailedFiles.length === 0;
  const earlyBackendState = resolveEarlyBackendState(data);
  currentOtelComparison = data.otelComparison;

  const reportIsLoading = data.report === LOADING_PLACEHOLDER;
  const escapedReport = reportIsLoading
    ? LOADING_MESSAGE.trim()
    : removeSessionFilesSection(escapeHtml(data.report));

  syncLogoTheme();
  setHtml(root, buildDiagRootHtml({ ...data, ...earlyBackendState }, detailedFiles, escapedReport));

  // Render session folders via DOM API (XSS-safe, no innerHTML)
  const sessionFolders = groupSessionFolders(data.sessionFolders || []);
  if (sessionFolders.length > 0) {
    const reportTab = document.getElementById("tab-report");
    const reportContent = reportTab?.querySelector(".report-content");
    if (reportContent) {
      reportContent.insertAdjacentElement("afterend", buildSessionFoldersElement(sessionFolders));
    }
  }

  if (hasAboutGroup(data)) {
    mountAboutGroup(
      data,
      (message) => vscode.postMessage(message),
      diagState.restore().viewIndex ?? { query: "", toggled: {} },
      (viewIndex) => diagState.patch({ viewIndex }),
    );
  }
  setupTabHandlers();
  setupGroupHandlers();
  setupEditorFilterHandlers();
  setupContextRefFilterHandlers();
  setupZeroInteractionFilterHandler();
  setupUnattributedFilterHandler();
  setupBackendButtonHandlers();
  setupSubtabHandlers();
  setupFileLinks();
  setupStorageLinkHandlers();
  setupGitHubAuthHandlers();
  setupFolderAnalyzerHandlers();
  setupModelUsageHandlers();
  renderModelUsageTimeSelector(isLoading);
  setupButtonHandlers();
  setupDisplaySettingHandlers();
  setupOtelDeltaPeriodHandler();

  restoreActiveTabAndSubtab();
}

/**
 * Applies whichever tab should be active on first render: a `switchTab` request that arrived
 * before renderLayout() ran (see pendingSwitchTabTo's comment) takes priority over whatever tab
 * was last open — it's an explicit, just-now navigation request, not stale persisted state.
 */
function restoreActiveTabAndSubtab(): void {
  const savedState = diagState.restore();
  const requestedTab = pendingSwitchTabTo;
  pendingSwitchTabTo = undefined;
  let restoredTab = "report";
  if (requestedTab && activateTab(requestedTab)) {
    restoredTab = requestedTab;
    diagState.patch({ activeTab: requestedTab });
  } else if (savedState?.activeTab && activateTab(savedState.activeTab)) {
    restoredTab = savedState.activeTab;
  } else {
    activateTab("report");
  }
  activateGroup(groupOfTab(restoredTab));

  if (savedState?.activeSubtab) {
    activateSubtab(savedState.activeSubtab);
  }
}
async function bootstrap(): Promise<void> {
  await import('@vscode-elements/elements/dist/vscode-button/index.js');

  if (!initialData) {
    const root = document.getElementById("root");
    if (root) {
      root.textContent = "No data available.";
    }
    return;
  }
  renderLayout(initialData);
}

// Registered synchronously at module load — NOT inside renderLayout() — so the listener is
// live before bootstrap()'s dynamic import resolves. The host sends `backendStorageInfoLoaded`
// as early as possible (see sendBackendStorageInfoEarly in extension.ts) specifically to beat
// the slower `diagnosticDataLoaded` message; if that early message arrived before the listener
// existed it would be silently dropped (individual handlers are already defensive about a
// missing container/tab, so registering early adds no risk).
setupMessageHandlers();

void bootstrap();
