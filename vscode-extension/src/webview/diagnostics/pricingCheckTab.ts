/** The Pricing Check (model usage) tab: its editor picker and the per-model results. */
import { renderDataTable, setDataTableState, type DataTableColumn } from "../shared/dataTable";
import { escapeHtml, getEditorIcon } from "../shared/formatUtils";
import { localize, localizeFormat } from "../shared/localization";
import { formatTokenCount } from "./diagnosticsFormat";
import type { ModelUsageRow, SessionFileDetails } from "./diagnosticsTypes";
import { getEditorStats } from "./sessionFiles";

export function renderModelUsageEditorOptions(counts: Record<string, number>): string {
  const editorOptions = Object.keys(counts).sort()
    .map((editor) => `<option value="${escapeHtml(editor)}">${escapeHtml(getEditorIcon(editor))} ${escapeHtml(editor)} (${counts[editor]})</option>`)
    .join("");
  return `<option value="all">🌐 ${escapeHtml(localize("efficiency.scope.allEditors"))}</option>${editorOptions}`;
}

export function editorCountsFromFiles(detailedFiles: SessionFileDetails[]): Record<string, number> {
  return Object.fromEntries(Object.entries(getEditorStats(detailedFiles)).map(([editor, stats]) => [editor, stats.count]));
}

export function renderModelUsageTab(detailedFiles: SessionFileDetails[], isLoadingSessions: boolean = false): string {
  const statusText = isLoadingSessions ? "⏳ Loading sessions…" : "";
  return `
    <div class="info-box">
      <div class="info-box-title">${escapeHtml(localize('diagnostics.pricingCheck.title'))}</div>
      <div>${escapeHtml(localize('diagnostics.pricingCheck.body'))}</div>
      <div style="margin-top: 8px;">${escapeHtml(localize('diagnostics.pricingCheck.scope'))}</div>
    </div>
    <div class="section">
      <div class="section-title">🎯 Select Editor &amp; Time Range</div>
      <div class="folder-input-row">
        <select id="model-usage-editor-select" class="tool-type-select" ${isLoadingSessions ? "disabled" : ""}>
          ${renderModelUsageEditorOptions(editorCountsFromFiles(detailedFiles))}
        </select>
        <span id="model-usage-time-selector"></span>
        <span id="model-usage-status" class="loading-status" role="status" aria-live="polite">${escapeHtml(statusText)}</span>
      </div>
    </div>
    <div id="model-usage-results"></div>
  `;
}

const MODEL_USAGE_TABLE_ID = "diagnostics-model-usage";

function tokenCountColumn(id: string, label: string, value: (row: ModelUsageRow) => number): DataTableColumn<ModelUsageRow> {
  return {
    id,
    label,
    align: "right",
    sortValue: value,
    render: (row) => ({ html: `<span title="${escapeHtml(`${value(row).toLocaleString()} tokens`)}">${formatTokenCount(value(row))}</span>` }),
  };
}

/** Model ids that stand for "the log does not say which model"; a newer price list does not help there. */
const UNRECORDED_MODELS = new Set(["auto", "unknown"]);

function costCell(row: ModelUsageRow): string {
  if (row.hasKnownPrice !== false) { return `$${row.estimatedCost.toFixed(2)}`; }
  return localize(UNRECORDED_MODELS.has(row.model.toLowerCase())
    ? "diagnostics.pricingCheck.modelNotRecorded"
    : "diagnostics.pricingCheck.noKnownPrice");
}

/** The caption under the total: how many tokens it leaves out. Empty when every model has a price. */
function buildLeavesOutCaption(rows: ModelUsageRow[]): string {
  const leftOut = rows
    .filter((row) => row.hasKnownPrice === false)
    .reduce((sum, row) => sum + Math.max(0, row.inputTokens + row.outputTokens), 0);
  if (leftOut === 0) { return ""; }
  return `<div style="font-size: 11px; color: var(--text-muted);">${escapeHtml(localizeFormat("diagnostics.pricingCheck.leavesOut", formatTokenCount(leftOut)))}</div>`;
}

function buildModelUsageColumns(showCache1h: boolean): DataTableColumn<ModelUsageRow>[] {
  const columns: DataTableColumn<ModelUsageRow>[] = [
    { id: "model", label: "Model", sortValue: (row) => row.model, render: (row) => row.model },
    {
      id: "sessions",
      label: "Sessions",
      align: "right",
      sortValue: (row) => row.sessionCount,
      render: (row) => ({ html: `<span title="${escapeHtml(`${row.sessionCount} session(s)`)}">${row.sessionCount.toLocaleString()}</span>` }),
    },
    tokenCountColumn("input", "Input", (row) => row.inputTokens),
    tokenCountColumn("output", "Output", (row) => row.outputTokens),
    tokenCountColumn("cacheCreate", "Cache Create", (row) => row.cacheCreationTokens),
  ];
  if (showCache1h) {
    columns.push(tokenCountColumn("cacheCreate1h", "Cache Create (1h)", (row) => row.cacheCreation1hTokens));
  }
  columns.push(
    tokenCountColumn("cacheRead", "Cache Read", (row) => row.cachedReadTokens),
    { id: "cost", label: "Est. Cost", align: "right", sortValue: (row) => row.estimatedCost, render: costCell },
  );
  return columns;
}

function buildModelUsageExplanation(fileCount: number, filesWithUsage: number): string {
  const missing = fileCount - filesWithUsage;
  if (missing <= 0) { return ""; }
  return `
    <div class="info-box" style="margin-top: 12px;">
      <div class="info-box-title">ℹ️ ${missing} session(s) have no per-model data</div>
      <div>
        This is often expected, not a bug. Common causes: chat-only sessions stored in a
        database with no model/token columns (e.g. Copilot CLI's session-store.db), older
        or truncated session logs written before an editor started recording per-model
        attribution, or sessions that never made a model-backed request (e.g. empty/aborted
        chats).
      </div>
    </div>`;
}

const TIME_RANGE_LABELS: Record<string, string> = {
  all: "All Time",
  lastMonth: "Last Month",
  month: "Current Month",
  week: "This Week",
  today: "Today",
  yesterday: "Yesterday",
};

export function renderModelUsageResults(
  editor: string,
  fileCount: number,
  filesWithUsage: number,
  rows: ModelUsageRow[],
  totalCost: number,
  supportsCache1h: boolean = true,
  timeRange: string = "all",
): string {
  const editorLabel = editor === "all" ? "All Editors" : editor;
  const timeLabel = TIME_RANGE_LABELS[timeRange] || "All Time";
  const scopeLabel = timeRange === "all" ? editorLabel : `${editorLabel} — ${timeLabel}`;
  if (rows.length === 0) {
    return `
      <div class="section" style="margin-top: 0;">
        <div style="padding: 32px; text-align: center; color: var(--text-muted);">
          <div style="font-size: 36px; margin-bottom: 12px;">📭</div>
          <div style="font-size: 14px;">No per-model usage data found for ${escapeHtml(scopeLabel)}.</div>
          <div style="font-size: 12px; margin-top: 8px;">${fileCount} session file(s) matched, ${filesWithUsage} had model attribution data.</div>
        </div>
      </div>
      ${buildModelUsageExplanation(fileCount, filesWithUsage)}`;
  }
  setDataTableState(MODEL_USAGE_TABLE_ID, { page: 1 });
  const table = renderDataTable({
    tableId: MODEL_USAGE_TABLE_ID,
    ariaLabel: "Model Usage Breakdown",
    rows,
    columns: buildModelUsageColumns(supportsCache1h),
  });
  return `
    <div class="section" style="margin-top: 0;">
      <div class="section-title">📊 Results — ${escapeHtml(scopeLabel)}</div>
      <div class="summary-cards">
        <div class="summary-card">
          <div class="summary-label">📄 Session Files</div>
          <div class="summary-value">${fileCount}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${filesWithUsage} with model data</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">🧩 Models</div>
          <div class="summary-value">${rows.length}</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">💰 Est. Total Cost</div>
          <div class="summary-value">$${totalCost.toFixed(2)}</div>
          ${buildLeavesOutCaption(rows)}
        </div>
      </div>
      <div style="margin-top: 12px;">${table}</div>
      ${buildModelUsageExplanation(fileCount, filesWithUsage)}
    </div>`;
}
