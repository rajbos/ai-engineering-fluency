/** The Report tab: the report itself, skipped files, session folders and scanned paths. */
import { renderDataTable, type DataTableColumn } from "../shared/dataTable";
import { setHtml } from "../shared/domUtils";
import { editorLogoHtml } from "../shared/editorLogos";
import { escapeHtml, formatFileSize } from "../shared/formatUtils";
import { localize, localizeFormat } from "../shared/localization";
import { getEditorBadgeClass } from "./diagnosticsFormat";
import type { SessionFolder, SkippedSessionFileRow } from "./diagnosticsTypes";

/**
 * Build a DOM element showing all candidate paths the extension considers,
 * with their existence status. Helps users understand why data may be missing.
 */
type CandidatePath = { path: string; exists: boolean; source: string };

type CandidatePathRow = { source: string; exists: boolean; paths: CandidatePath[] };

const CANDIDATE_PATHS_TABLE_ID = "diagnostics-candidate-paths";

/** Existing paths first, then by source; every Crush location collapses into one trailing row. */
function buildCandidatePathRows(candidatePaths: CandidatePath[]): CandidatePathRow[] {
  const sorted = [...candidatePaths].sort((a, b) => a.exists !== b.exists ? (a.exists ? -1 : 1) : a.source.localeCompare(b.source));
  const crushEntries = sorted.filter((cp) => cp.source.toLowerCase().includes("crush"));
  const rows: CandidatePathRow[] = sorted
    .filter((cp) => !cp.source.toLowerCase().includes("crush"))
    .map((cp) => ({ source: cp.source, exists: cp.exists, paths: [cp] }));
  if (crushEntries.length > 0) {
    rows.push({ source: "Crush", exists: crushEntries.some((cp) => cp.exists), paths: crushEntries });
  }
  return rows;
}

function renderCandidatePathCell(row: CandidatePathRow): string {
  if (row.paths.length === 1) {
    const cp = row.paths[0];
    return `<span title="${escapeHtml(cp.path)}">${escapeHtml(cp.path)}</span>`;
  }
  return row.paths
    .map((cp) => `<div class="candidate-path-line${cp.exists ? "" : " candidate-path-missing"}" title="${escapeHtml(cp.path)}">${cp.exists ? "✅" : "❌"} ${escapeHtml(cp.path)}</div>`)
    .join("");
}

function renderCandidatePathsTable(candidatePaths: CandidatePath[]): string {
  const columns: DataTableColumn<CandidatePathRow>[] = [
    { id: "status", label: "Status", align: "center", width: "60px", sortValue: (row) => row.exists ? 0 : 1, render: (row) => row.exists ? "✅" : "❌" },
    {
      id: "source",
      label: "Source",
      width: "140px",
      sortValue: (row) => row.source,
      render: (row) => ({ html: `<span class="${getEditorBadgeClass(row.source)}">${editorLogoHtml(row.source)} ${escapeHtml(row.source)}</span>` }),
    },
    { id: "path", label: "Path", sortValue: (row) => row.paths[0]?.path, cellClassName: () => "diag-path-cell data-table-wrap-anywhere", render: (row) => ({ html: renderCandidatePathCell(row) }) },
  ];
  return renderDataTable({
    tableId: CANDIDATE_PATHS_TABLE_ID,
    ariaLabel: "Scanned Paths (all candidate locations):",
    rows: buildCandidatePathRows(candidatePaths),
    columns,
    className: "data-table--fixed",
    rowOptions: (row) => row.exists ? undefined : { className: "candidate-path-missing" },
  });
}

export function buildCandidatePathsElement(
  candidatePaths: CandidatePath[],
): HTMLElement {
  const container = document.createElement("div");
  container.className = "candidate-paths-table";
  const heading = document.createElement("h4");
  heading.textContent = "Scanned Paths (all candidate locations):";
  container.appendChild(heading);
  const description = document.createElement("p");
  description.style.cssText = "color: #999; font-size: 12px; margin: 4px 0 8px 0;";
  description.textContent = "These are all the paths the extension checks for session files. Paths marked with ✅ exist on this system.";
  container.appendChild(description);
  const tableHost = document.createElement("div");
  setHtml(tableHost, renderCandidatePathsTable(candidatePaths));
  container.appendChild(tableHost);
  return container;
}

export function groupSessionFolders(
  raw: Array<{ dir: string; count: number; editorName?: string }>,
): Array<{ dir: string; count: number; editorName?: string }> {
  // Each JetBrains conversation lives in its own UUID subfolder under
  // `~/.copilot/jb/`, so without grouping the table grows unbounded with one
  // row per chat. Collapse them into a single row keyed on the parent dir.
  const result: Array<{ dir: string; count: number; editorName?: string }> = [];
  const jbBuckets = new Map<string, { dir: string; count: number; editorName?: string }>();
  for (const sf of raw || []) {
    const norm = String(sf.dir || "").replace(/\\/g, "/");
    const m = norm.match(/^(.*\/\.copilot\/jb)\/[^/]+\/?$/);
    if (m) {
      const parent = m[1];
      const existing = jbBuckets.get(parent);
      if (existing) {
        existing.count += sf.count;
      } else {
        // Preserve the original separator style of the input path.
        const tail = norm.length - parent.length;
        const parentNative = sf.dir.slice(0, sf.dir.length - tail);
        jbBuckets.set(parent, { dir: parentNative, count: sf.count, editorName: sf.editorName || "JetBrains" });
      }
    } else {
      result.push(sf);
    }
  }
  for (const bucket of jbBuckets.values()) { result.push(bucket); }
  return result;
}

function getHomeDirectory(): string {
  type WindowWithProcess = Window & { process?: { env?: { HOME?: string; USERPROFILE?: string } } };
  const win = window as WindowWithProcess;
  return win.process?.env?.HOME || win.process?.env?.USERPROFILE || "";
}

const SESSION_FOLDERS_TABLE_ID = "diagnostics-session-folders";

function renderSessionFolderOpenCell(sf: SessionFolder): string {
  const editorName = sf.editorName || "Unknown";
  const encodedPath = encodeURIComponent(String(sf.dir ?? ""));
  const openLink = `<a href="#" class="reveal-link" data-path="${escapeHtml(encodedPath)}">Open directory</a>`;
  const reportLink = editorName === "Unknown"
    ? ` <a href="#" class="report-editor-link" data-path="${escapeHtml(encodedPath)}" title="Report this unknown path so we can add editor support">📢 Report</a>`
    : "";
  return openLink + reportLink;
}

function buildSessionFolderColumns(home: string | null): DataTableColumn<SessionFolder>[] {
  return [
    {
      id: "folder",
      label: "Folder",
      sortValue: (sf) => sf.dir,
      cellClassName: () => "data-table-wrap-anywhere",
      render: (sf) => {
        // Host data from an older or partial payload may lack `dir`; render it empty rather than throw.
        const dir = String(sf.dir ?? "");
        const display = home && dir.startsWith(home) ? dir.replace(home, "~") : dir;
        return { html: `<span title="${escapeHtml(dir)}">${escapeHtml(display)}</span>` };
      },
    },
    {
      id: "editor",
      label: "Editor",
      width: "150px",
      sortValue: (sf) => sf.editorName || "Unknown",
      render: (sf) => {
        const editorName = sf.editorName || "Unknown";
        return { html: `<span class="${getEditorBadgeClass(editorName)}">${editorLogoHtml(editorName)} ${escapeHtml(editorName)}</span>` };
      },
    },
    { id: "count", label: "# of Sessions", align: "right", width: "110px", sortValue: (sf) => sf.count, render: (sf) => String(sf.count ?? 0) },
    { id: "open", label: "Open", width: "150px", cellClassName: () => "data-table-wrap-anywhere", render: (sf) => ({ html: renderSessionFolderOpenCell(sf) }) },
  ];
}

export function buildSessionFoldersElement(folders: SessionFolder[]): HTMLElement {
  const totalSessions = folders.reduce((sum, sf) => sum + (sf.count || 0), 0);

  const container = document.createElement("div");
  container.className = "session-folders-table";

  const heading = document.createElement("h4");
  heading.textContent = "Main Session Folders (by editor root):";
  container.appendChild(heading);

  const tableHost = document.createElement("div");
  setHtml(tableHost, renderDataTable({
    tableId: SESSION_FOLDERS_TABLE_ID,
    ariaLabel: "Main Session Folders (by editor root):",
    rows: folders,
    columns: buildSessionFolderColumns(getHomeDirectory()),
    initialSort: { columnId: "count", direction: "desc" },
    className: "data-table--fixed",
    footerRows: [{ cells: { editor: "Total:", count: String(totalSessions) } }],
  }));
  container.appendChild(tableHost);

  return container;
}

/** Notice listing session files skipped for being over the size cap; empty when none were. */
export function skippedSessionFilesHtml(files: SkippedSessionFileRow[] | undefined): string {
  if (!files || files.length === 0) { return ""; }
  const limit = formatFileSize(Math.max(...files.map(f => f.limit)));
  const rows = files.map(f => `<li>${escapeHtml(f.file)} (${escapeHtml(formatFileSize(f.size))})</li>`).join("");
  return `<div class="info-box skipped-files-notice"><div class="info-box-title">⚠️ ${escapeHtml(localizeFormat("diagnostics.skippedFiles.title", files.length, limit))}</div><div>${escapeHtml(localize("diagnostics.skippedFiles.body"))}</div><ul style="margin: 8px 0 0 20px;">${rows}</ul></div>`;
}

export function skippedSessionFilesSlotHtml(files: SkippedSessionFileRow[] | undefined): string {
  return `<div class="skipped-files-slot">${skippedSessionFilesHtml(files)}</div>`;
}

export function buildDiagReportTabHtml(escapedReport: string, skipped?: SkippedSessionFileRow[]): string {
  return `<div id="tab-report" class="tab-content active">
<div class="info-box">
<div class="info-box-title">📋 About This Report</div>
<div>
This diagnostic report contains information about your AI Engineering Fluency extension
extension setup and usage statistics. </br> It does <strong>not</strong> include any of your
code or conversation content. You can safely share this report when reporting issues.
</div>
</div>
${skippedSessionFilesSlotHtml(skipped)}
<div class="button-group" style="margin-bottom: 12px;">
<button class="button" id="btn-copy"><span>📋</span><span>Copy to Clipboard</span></button>
<button class="button secondary" id="btn-issue"><span>🐛</span><span>Open GitHub Issue</span></button>
<button class="button secondary" id="btn-clear-cache"><span>🗑️</span><span>${escapeHtml(localize('diagnostics.cache.clearButton'))}</span></button>
</div>
<div class="report-content">${escapedReport}</div>
</div>`;
}
