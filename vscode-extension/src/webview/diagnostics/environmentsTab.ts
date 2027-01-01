/** The Environments tab: this machine's usage next to what other machines and containers uploaded. */
import type { SyncedUsageProblem, SyncedUsageTab, SyncedUsageView } from "../../syncedUsageView";
import { renderDataTable, type DataTableColumn } from "../shared/dataTable";
import { escapeHtml, formatAbsoluteDate, formatAbsoluteDateTime, formatCost, formatNumber } from "../shared/formatUtils";
import { localizeFormat } from "../shared/localization";
import { formatTokenCount } from "./diagnosticsFormat";

export const ENVIRONMENTS_CHECK_BUTTON = "btn-environments-check";
export const ENVIRONMENTS_ACCESS_BUTTON = "btn-environments-access";
export const ENVIRONMENTS_SETUP_BUTTON = "btn-environments-setup";
export const ENVIRONMENTS_UPLOAD_ON_BUTTON = "btn-environments-upload-on";
export const ENVIRONMENTS_UPLOAD_OFF_BUTTON = "btn-environments-upload-off";
export const ENVIRONMENTS_TOTALS_ON_BUTTON = "btn-environments-totals-on";
export const ENVIRONMENTS_TOTALS_OFF_BUTTON = "btn-environments-totals-off";

const CREATE_REPOSITORY_URL = "https://github.com/new?visibility=private";
const SYNC_GUIDE_URL = "https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/cli/README.md#sync--sync-to-a-private-repository";

type Report = NonNullable<SyncedUsageView["report"]>;
type EnvironmentRow = Report["environments"][number];
type RepositoryRow = NonNullable<Report["repositories"]>[number];
type TaskRow = NonNullable<Report["tasks"]>[number];
type ToolRow = NonNullable<Report["tools"]>[number];
type SessionRow = Report["sessions"][number];

const text = (key: string, ...args: Array<string | number>): string => localizeFormat(`diagnostics.environments.${key}`, ...args);
const html = (key: string, ...args: Array<string | number>): string => escapeHtml(text(key, ...args));

/** A session without the time of its last use has only the day, which is a local one already. */
function formatLastActivity(value: string): string {
  if (value.includes("T")) { return formatAbsoluteDateTime(value); }
  const [year, month, day] = value.split("-").map(Number);
  return formatAbsoluteDate(new Date(year, month - 1, day));
}

function tokensHtml(tokens: number): { html: string } {
  return { html: `<span title="${escapeHtml(formatNumber(tokens))}">${escapeHtml(formatTokenCount(tokens))}</span>` };
}

function numberColumns<Row extends { interactions: number; tokens: number; costUsd: number }>(): DataTableColumn<Row>[] {
  return [
    { id: "turns", label: text("col.turns"), align: "right", sortValue: row => row.interactions, render: row => formatNumber(row.interactions) },
    { id: "tokens", label: text("col.tokens"), align: "right", sortValue: row => row.tokens, render: row => tokensHtml(row.tokens) },
    { id: "cost", label: text("col.cost"), align: "right", sortValue: row => row.costUsd, render: row => formatCost(row.costUsd) },
  ];
}

function linesText(lines: EnvironmentRow["lines"]): string {
  return lines ? `+${formatNumber(lines.added)} −${formatNumber(lines.removed)}` : "—";
}

function toolCallsText(calls: number | undefined): string {
  return calls === undefined ? "—" : formatNumber(calls);
}

function renderTotals({ environments, total }: Report): string {
  const columns: DataTableColumn<EnvironmentRow>[] = [
    { id: "name", label: text("col.environment"), sortValue: row => row.name, render: row => (row.thisMachine ? text("thisMachine", row.name) : row.name) },
    { id: "type", label: text("col.type"), sortValue: row => row.type, render: row => row.type },
    { id: "sessions", label: text("col.sessions"), align: "right", sortValue: row => row.sessions, render: row => formatNumber(row.sessions) },
    ...numberColumns<EnvironmentRow>(),
    { id: "lines", label: text("col.lines"), align: "right", sortValue: row => (row.lines ? row.lines.added + row.lines.removed : -1), render: row => linesText(row.lines), cellTitle: () => text("activityHint") },
    { id: "toolCalls", label: text("col.toolCalls"), align: "right", sortValue: row => row.toolCalls ?? -1, render: row => toolCallsText(row.toolCalls), cellTitle: () => text("activityHint") },
    {
      id: "lastUpload", label: text("col.lastUpload"), sortValue: row => row.uploadedAt ?? "",
      render: row => (row.uploadedAt ? formatAbsoluteDateTime(row.uploadedAt) : text("neverUploaded")), cellTitle: () => text("lastUploadHint"),
    },
  ];
  return renderDataTable({
    tableId: "diagnostics-environments",
    ariaLabel: text("totalsLabel"),
    rows: environments,
    columns,
    footerRows: [{ cells: {
      name: text("total"), sessions: formatNumber(total.sessions), turns: formatNumber(total.interactions), tokens: tokensHtml(total.tokens), cost: formatCost(total.costUsd),
      lines: linesText(total.lines), toolCalls: toolCallsText(total.toolCalls),
    } }],
  });
}

function renderRepositories(repositories: RepositoryRow[]): string {
  const columns: DataTableColumn<RepositoryRow>[] = [
    { id: "repository", label: text("col.repository"), sortValue: row => row.repository ?? "", render: row => row.repository ?? text("unknownRepository") },
    { id: "environments", label: text("col.environments"), sortValue: row => row.environments.join(", "), render: row => row.environments.join(", ") },
    { id: "sessions", label: text("col.sessions"), align: "right", sortValue: row => row.sessions, render: row => formatNumber(row.sessions) },
    ...numberColumns<RepositoryRow>(),
  ];
  return renderDataTable({
    tableId: "diagnostics-environment-repositories",
    ariaLabel: text("repositoriesTitle"),
    rows: repositories,
    columns,
    initialSort: { columnId: "cost", direction: "desc" },
    emptyMessage: text("noRepositories"),
  });
}

function renderTasks(tasks: TaskRow[]): string {
  const columns: DataTableColumn<TaskRow>[] = [
    { id: "task", label: text("col.task"), sortValue: row => row.task ?? "", render: row => row.task ?? text("unknownTask") },
    { id: "tokens", label: text("col.tokens"), align: "right", sortValue: row => row.tokens, render: row => tokensHtml(row.tokens) },
    { id: "cost", label: text("col.cost"), align: "right", sortValue: row => row.costUsd, render: row => formatCost(row.costUsd) },
  ];
  return renderDataTable({
    tableId: "diagnostics-environment-tasks",
    ariaLabel: text("tasksTitle"),
    rows: tasks,
    columns,
    initialSort: { columnId: "tokens", direction: "desc" },
  });
}

/** The rest are in `sync report --json`; a long history has hundreds. */
const MAX_TOOLS = 25;

function renderTools(tools: ToolRow[]): string {
  const columns: DataTableColumn<ToolRow>[] = [
    { id: "tool", label: text("col.tool"), sortValue: row => row.tool, render: row => row.tool },
    { id: "environments", label: text("col.environments"), sortValue: row => row.environments.join(", "), render: row => row.environments.join(", ") },
    { id: "calls", label: text("col.calls"), align: "right", sortValue: row => row.calls, render: row => formatNumber(row.calls) },
  ];
  return renderDataTable({
    tableId: "diagnostics-environment-tools",
    ariaLabel: text("toolsTitle"),
    rows: tools.slice(0, MAX_TOOLS),
    columns,
    initialSort: { columnId: "calls", direction: "desc" },
  });
}

/** Nothing when no environment uploaded it yet. */
function renderActivity({ tasks = [], tools = [] }: Report): string {
  return (tasks.some(({ task }) => task) ? `<h3>${html("tasksTitle")}</h3>${renderTasks(tasks)}` : "")
    + (tools.length > 0 ? `<h3>${html("toolsTitle")}</h3>${renderTools(tools)}` : "");
}

function sessionTitle({ title, session }: SessionRow): string {
  // Sessions uploaded without a title are told apart by the start of their ID.
  return title ?? text("noTitle", session.slice(0, 8));
}

function renderSessions(sessions: SessionRow[]): string {
  const columns: DataTableColumn<SessionRow>[] = [
    { id: "lastActivity", label: text("col.lastActivity"), sortValue: row => row.lastActivity, firstSortDirection: "desc", render: row => formatLastActivity(row.lastActivity) },
    { id: "environment", label: text("col.environment"), sortValue: row => row.environment, render: row => row.environment },
    {
      id: "title", label: text("col.title"), sortValue: sessionTitle, render: sessionTitle,
      cellTitle: row => (row.subAgents > 0 ? text("subAgents", row.subAgents) : undefined),
    },
    { id: "repository", label: text("col.repository"), sortValue: row => row.repository ?? "", render: row => row.repository ?? "—" },
    { id: "editor", label: text("col.editor"), sortValue: row => row.editor, render: row => row.editor },
    ...numberColumns<SessionRow>(),
  ];
  return renderDataTable({
    tableId: "diagnostics-environment-sessions",
    ariaLabel: text("sessionsTitle"),
    rows: sessions,
    columns,
    initialSort: { columnId: "lastActivity", direction: "desc" },
    emptyMessage: text("noSessions"),
  });
}

const PROBLEM_KEYS: Record<SyncedUsageProblem, string> = {
  "invalid-repository": "problem.invalidRepository",
  "signed-out": "problem.signedOut",
  "no-access": "problem.noAccess",
  failed: "problem.failed",
};

function notices(view: SyncedUsageView): string[] {
  return [
    ...(view.problem ? [text(PROBLEM_KEYS[view.problem]) + (view.detail ? ` (${view.detail})` : "")] : []),
    ...(view.unreadable ? [text("unreadable", view.unreadable)] : []),
    ...(view.saveFailed ? [text("saveFailed")] : []),
    ...(view.scanning && view.report ? [text("scanning")] : []),
  ];
}

function statusText({ refreshing, checkedAt }: SyncedUsageView): string {
  const checked = checkedAt ? text("checkedAt", formatAbsoluteDateTime(checkedAt)) : "";
  return [checked, refreshing ? text("refreshing") : ""].filter(Boolean).join(" ");
}

function renderControls(view: SyncedUsageView): string {
  const access = view.problem === "no-access" ? `<button class="button" id="${ENVIRONMENTS_ACCESS_BUTTON}">🔑 ${html("allowAccess")}</button>` : "";
  const check = view.problem === "invalid-repository" ? "" : `<button class="button secondary" id="${ENVIRONMENTS_CHECK_BUTTON}">🔄 ${html("checkAgain")}</button>`;
  // The main action when the setting is unusable, otherwise a way to correct the choice.
  const change = `<button class="button${view.problem === "invalid-repository" ? "" : " secondary"}" id="${ENVIRONMENTS_SETUP_BUTTON}">📦 ${html("setup.choose")}${view.repository ? ` (${escapeHtml(view.repository)})` : ""}</button>`;
  return `<div class="environments-status"><span role="status">${escapeHtml(statusText(view))}</span>${access}${check}${change}</div>`;
}

/** Whether VS Code uploads this machine's usage, and what that sends, next to the button that changes it. */
function renderUpload({ upload, problem }: SyncedUsageView): string {
  if (!upload || problem === "invalid-repository") { return ""; }
  const status = upload.enabled ? html(upload.titles ? "upload.on" : "upload.onWithoutTitles") : html("upload.off");
  const button = upload.enabled
    ? `<button class="button secondary" id="${ENVIRONMENTS_UPLOAD_OFF_BUTTON}">⏹️ ${html("upload.stop")}</button>`
    : `<button class="button secondary" id="${ENVIRONMENTS_UPLOAD_ON_BUTTON}">☁️ ${html("upload.start")}</button>`;
  return `<div class="environments-status"><span>${status}</span>${button}</div>${upload.error ? `<div class="info-box environments-notice">${html("upload.failed", upload.error)}</div>` : ""}`;
}

/** Whether other environments count in the totals, next to the button that changes it. */
function renderTotalsSwitch({ totals, problem }: SyncedUsageView): string {
  if (!totals || problem === "invalid-repository") { return ""; }
  const button = totals.included
    ? `<button class="button secondary" id="${ENVIRONMENTS_TOTALS_OFF_BUTTON}">💻 ${html("totals.exclude")}</button>`
    : `<button class="button secondary" id="${ENVIRONMENTS_TOTALS_ON_BUTTON}">➕ ${html("totals.include")}</button>`;
  return `<div class="environments-status"><span>${html(totals.included ? "totals.on" : "totals.off")}</span>${button}</div>${totals.error ? `<div class="info-box environments-notice">${html("totals.failed", totals.error)}</div>` : ""}`;
}

const infoBox = (note = ""): string => `<div class="info-box"><div class="info-box-title">🖥️ ${html("title")}</div><div>${html("intro")}</div>${note}</div>`;

/** Shown until a repository is chosen. It asks GitHub for nothing. */
function renderSetup(): string {
  return `<div id="tab-environments" class="tab-content">
${infoBox(`<div>${html("uploadNote")}</div>`)}
<h3>${html("setup.title")}</h3>
<ol class="environments-steps">
<li>${html("setup.stepCreate")} <a href="${CREATE_REPOSITORY_URL}">${html("setup.createLink")}</a></li>
<li>${html("setup.stepUpload")} <a href="${SYNC_GUIDE_URL}">${html("setup.uploadLink")}</a></li>
<li>${html("setup.stepChoose")}</li>
</ol>
<div class="environments-status"><button class="button" id="${ENVIRONMENTS_SETUP_BUTTON}">📦 ${html("setup.choose")}</button></div>
</div>`;
}

/** `view` is undefined until the host has answered for the first time. */
export function renderEnvironmentsTab(tab: SyncedUsageTab, view: SyncedUsageView | undefined): string {
  if (tab === "setup") { return renderSetup(); }
  const current = view ?? { refreshing: true };
  const report = current.report;
  return `<div id="tab-environments" class="tab-content">
${infoBox()}
${renderControls(current)}
${renderUpload(current)}
${renderTotalsSwitch(current)}
${notices(current).map(notice => `<div class="info-box environments-notice">${escapeHtml(notice)}</div>`).join("")}
${report ? `<h3>${html("totalsTitle", report.since)}</h3>${renderTotals(report)}${report.repositories ? `<h3>${html("repositoriesTitle")}</h3>${renderRepositories(report.repositories)}` : ""}${renderActivity(report)}<h3>${html("sessionsTitle")}</h3>${renderSessions(report.sessions)}` : ""}
</div>`;
}
