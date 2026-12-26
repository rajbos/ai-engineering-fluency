/** The Path Analyzer tab: its form and the results of a folder scan. */
import { renderDataTable, setDataTableState, type DataTableColumn } from "../shared/dataTable";
import { escapeHtml, formatFileSize } from "../shared/formatUtils";
import { formatDate, formatTokenCount, getFileName } from "./diagnosticsFormat";
import type { FolderFileResult } from "./diagnosticsTypes";

export function renderFolderAnalyzerTab(): string {
  return `
    <div class="info-box">
      <div class="info-box-title">🔬 Path Analyzer</div>
      <div>
        Analyze any folder to find session files and inspect their content.
        This helps troubleshoot why the extension isn't finding your AI tool's session files,
        or verify that files from another OS would be recognized.
      </div>
    </div>
    <div class="section">
      <div class="section-title"><span class="codicon codicon-folder-opened"></span><span>Folder Selection</span></div>
      <div class="folder-input-row">
        <input
          type="text"
          id="folder-path-input"
          class="folder-input"
          placeholder="Paste a folder path here, e.g. /Users/you/.claude/projects/abc123"
        />
        <button class="button secondary" id="btn-browse-folder">📂 Browse…</button>
      </div>
      <div style="margin-top: 14px;">
        <label style="font-size: 12px; color: var(--text-secondary); display: block; margin-bottom: 6px;">
          Tool type (determines which file types to scan):
        </label>
        <select id="tool-type-select" class="tool-type-select">
          <option value="auto">🔍 Auto-detect (all JSON / JSONL files)</option>
          <option value="antigravity">🚀 Antigravity (.jsonl only)</option>
          <option value="claude-code">🟣 Claude Code (.jsonl only)</option>
          <option value="claude-desktop">🖥️ Claude Desktop</option>
          <option value="continue">⚡ Continue</option>
          <option value="copilot-chat">💙 GitHub Copilot Chat (VS Code)</option>
          <option value="copilot-cli">🤖 GitHub Copilot CLI</option>
          <option value="gemini-cli">💎 Gemini CLI (.jsonl only)</option>
          <option value="mistral-vibe">🔥 Mistral Vibe</option>
          <option value="opencode">🟢 OpenCode (JSON format only — DB not supported)</option>
        </select>
      </div>
      <div style="margin-top: 16px;">
        <button class="button" id="btn-analyze-folder">🔍 Analyze</button>
      </div>
    </div>
    <div id="folder-analysis-results"></div>
  `;
}

const FOLDER_ANALYSIS_TABLE_ID = "diagnostics-folder-analysis";

function buildFolderFileColumns(folderPath: string): DataTableColumn<FolderFileResult>[] {
  return [
    { id: "index", label: "#", width: "40px", render: (_f, index) => String(index + 1) },
    {
      id: "file",
      label: "File",
      sortValue: (f) => f.file,
      render: (f) => {
        const rel = f.file.startsWith(folderPath)
          ? f.file.slice(folderPath.length).replace(/^[/\\]/, "")
          : getFileName(f.file);
        return { html: `<span class="diag-path-cell data-table-truncate" title="${escapeHtml(f.file)}" style="font-size: 11px; max-width: 420px;">${escapeHtml(rel)}</span>` };
      },
    },
    { id: "size", label: "Size", align: "right", sortValue: (f) => Number(f.size) || 0, render: (f) => String(formatFileSize(f.size)) },
    {
      id: "interactions",
      label: "Interactions",
      align: "right",
      sortValue: (f) => Number(f.interactions) || 0,
      render: (f) => {
        const safeInteractions = Number(f.interactions);
        return { html: safeInteractions > 0 ? `<strong>${escapeHtml(String(safeInteractions))}</strong>` : `<span style="color: var(--text-muted);">0</span>` };
      },
    },
    {
      id: "tokens",
      label: "Tokens",
      align: "right",
      sortValue: (f) => Number(f.tokens) || 0,
      render: (f) => {
        const safeTokens = Number(f.tokens);
        return {
          html: safeTokens > 0
            ? `<strong title="${escapeHtml(String(safeTokens.toLocaleString()))} tokens">${escapeHtml(String(formatTokenCount(safeTokens)))}</strong>`
            : `<span style="color: var(--text-muted);">0</span>`,
        };
      },
    },
    {
      id: "modified",
      label: "Last Modified",
      firstSortDirection: "desc",
      sortValue: (f) => { const time = new Date(f.modified).getTime(); return Number.isNaN(time) ? null : time; },
      render: (f) => ({ html: formatDate(f.modified) }),
    },
    // Default order: files with the most interactions first, then by tokens.
    { id: "score", label: "", hidden: true, sortValue: (f) => Number(f.interactions) * 1000 + Number(f.tokens) || 0, render: () => "" },
  ];
}

function renderFolderFileTable(files: FolderFileResult[], folderPath: string): string {
  // A new analysis starts on the first page; the chosen sort is kept.
  setDataTableState(FOLDER_ANALYSIS_TABLE_ID, { page: 1 });
  return renderDataTable({
    tableId: FOLDER_ANALYSIS_TABLE_ID,
    ariaLabel: "Analysis Results",
    rows: files,
    columns: buildFolderFileColumns(folderPath),
    initialSort: { columnId: "score", direction: "desc" },
    rowOptions: (f) => f.interactions > 0 || f.tokens > 0 ? undefined : { className: "folder-file-empty" },
  });
}

export function renderFolderAnalysisResults(
  files: FolderFileResult[],
  totalScanned: number,
  parseErrors: number,
  truncated: boolean,
  folderPath: string,
): string {
  const sessionFiles = files.filter(f => f.interactions > 0 || f.tokens > 0);
  const totalInteractions = files.reduce((sum, f) => sum + Number(f.interactions), 0);
  const totalTokens = files.reduce((sum, f) => sum + Number(f.tokens), 0);

  const truncatedWarning = truncated
    ? `<div class="info-box" style="margin-bottom: 12px; border-color: #d97706; background: rgba(217,119,6,0.08);">
        <div>⚠️ Scan limit reached (500 files). Results may be incomplete. Try a more specific subfolder.</div>
      </div>`
    : "";

  const emptyState = `
    <div style="padding: 32px; text-align: center; color: var(--text-muted);">
      <div style="font-size: 36px; margin-bottom: 12px;">📭</div>
      <div style="font-size: 14px;">No matching files found in this folder.</div>
      <div style="font-size: 12px; margin-top: 8px;">Try a different folder path or tool type.</div>
    </div>`;

  return `
    <div class="section" style="margin-top: 0;">
      <div class="section-title"><span class="codicon codicon-graph"></span><span>Analysis Results</span></div>
      ${truncatedWarning}
      <div class="summary-cards">
        <div class="summary-card">
          <div class="summary-label">📄 Files Scanned</div>
          <div class="summary-value">${escapeHtml(String(totalScanned))}${truncated ? "+" : ""}</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">✅ With Sessions</div>
          <div class="summary-value">${sessionFiles.length}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${files.length - sessionFiles.length} empty / unknown</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">💬 Interactions</div>
          <div class="summary-value">${escapeHtml(String(totalInteractions))}</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">🪙 Tokens</div>
          <div class="summary-value" title="${escapeHtml(String(totalTokens.toLocaleString()))} tokens">${escapeHtml(String(formatTokenCount(totalTokens)))}</div>
        </div>
        ${parseErrors > 0 ? `
        <div class="summary-card" style="border-left: 3px solid #d97706;">
          <div class="summary-label">⚠️ Unreadable</div>
          <div class="summary-value" style="color: #d97706;">${escapeHtml(String(parseErrors))}</div>
        </div>` : ""}
      </div>
      ${files.length === 0 ? emptyState : `
        <div style="margin-top: 12px;">${renderFolderFileTable(files, folderPath)}</div>`}
    </div>`;
}
