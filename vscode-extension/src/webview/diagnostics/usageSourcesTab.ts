/** The Usage Sources tab: Copilot CLI's own usage records compared with its OpenTelemetry export. */
import {
  isPartialCopilotCliUsageRecord,
  relateCopilotCliUsageRecords,
  summarizeCopilotCliUsageComparison,
  type CopilotCliUsageSourceId,
} from "../../../../src/copilotCliUsageComparison";
import { renderDataTable, type DataTableColumn } from "../shared/dataTable";
import { escapeHtml } from "../shared/formatUtils";
import { localize, localizeFormat } from "../shared/localization";
import { formatTokenCount } from "./diagnosticsFormat";
import type { CopilotCliOtelComparison, CopilotCliOtelComparisonSession, OtelDeltaPeriod } from "./diagnosticsTypes";

/** Where Copilot CLI's OpenTelemetry file export conventionally lives; a path, so not translated. */
const OTEL_EXPORT_DIR = '~/.copilot/otel';

function renderOtelDeltaSetupNotice(comparison: CopilotCliOtelComparison | null | undefined): string {
  if (comparison === undefined) {
    return `<div class="info-box">
<div class="info-box-title">📡 Copilot CLI OpenTelemetry Detection Running</div>
<div>
Detecting Copilot CLI OpenTelemetry export data…<br/><br/>
${escapeHtml(localize('diagnostics.usageSources.detectingBody'))}
</div>
</div>`;
  }
  if (comparison && comparison.otelSessionsIndexed > 0) { return ''; }
  const dirStatus = comparison?.otelDirExists
    ? `The export directory exists but no session data has been indexed from it yet (${Number(comparison.otelFileCount)} file(s) found).`
    : escapeHtml(localize('diagnostics.usageSources.dirMissing')).replace('{0}', `<code>${OTEL_EXPORT_DIR}</code>`);
  return `<div class="info-box">
<div class="info-box-title">📡 Copilot CLI OpenTelemetry Export Not Detected</div>
<div>
${dirStatus} ${escapeHtml(localize('diagnostics.usageSources.optional'))}<br/><br/>
${escapeHtml(localize('diagnostics.usageSources.howTo'))}
<pre style="margin-top:8px;">COPILOT_OTEL_ENABLED=true
COPILOT_OTEL_EXPORTER_TYPE=file
COPILOT_OTEL_FILE_EXPORTER_PATH=~/.copilot/otel/copilot-otel.jsonl</pre>
See <code>docs/COPILOT-CLI-OTEL-EXPORT.md</code> in the repo for full setup steps (Windows/PowerShell and Unix shells) and how to verify it's working.
</div>
</div>`;
}

/** Local (not UTC) start-of-day, for comparing a session's lastActivity against "today"/"yesterday". */
function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function otelSessionMatchesPeriod(lastActivity: string | null, period: OtelDeltaPeriod, now: Date): boolean {
  if (period === "all") { return true; }
  if (!lastActivity) { return false; }
  const activity = new Date(lastActivity);
  if (Number.isNaN(activity.getTime())) { return false; }
  const today = startOfLocalDay(now);
  const activityDay = startOfLocalDay(activity);
  if (period === "today") { return activityDay.getTime() === today.getTime(); }
  if (period === "yesterday") {
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    return activityDay.getTime() === yesterday.getTime();
  }
  if (period === "week") {
    const weekStart = new Date(today);
    weekStart.setDate(weekStart.getDate() - 6); // rolling 7 days including today
    return activity >= weekStart && activity <= now;
  }
  // month: current calendar month to date
  return activity.getFullYear() === now.getFullYear() && activity.getMonth() === now.getMonth() && activity <= now;
}

/** Filters a usage comparison to sessions matching the given period, recomputing the totals from the subset. */
function filterOtelComparisonByPeriod(comparison: CopilotCliOtelComparison, period: OtelDeltaPeriod): CopilotCliOtelComparison {
  if (period === "all") { return comparison; }
  const now = new Date();
  const sessions = comparison.sessions.filter(s => otelSessionMatchesPeriod(s.lastActivity, period, now));
  return { ...comparison, ...summarizeCopilotCliUsageComparison(sessions), sessions };
}

const OTEL_DELTA_PERIOD_LABELS: Record<OtelDeltaPeriod, string> = {
  all: "All Time", today: "Today", yesterday: "Yesterday", week: "This Week", month: "This Month",
};

function renderOtelDeltaPeriodSelector(period: OtelDeltaPeriod): string {
  const options = (Object.keys(OTEL_DELTA_PERIOD_LABELS) as OtelDeltaPeriod[])
    .map(p => `<option value="${p}"${p === period ? ' selected' : ''}>${OTEL_DELTA_PERIOD_LABELS[p]}</option>`)
    .join('');
  return `<div class="otel-delta-period-row">
<label for="otel-delta-period">Show:</label>
<select id="otel-delta-period" class="otel-delta-period-select">${options}</select>
</div>`;
}

/** Localized text of a `diagnostics.usageSources.*` key, HTML-escaped. */
function usageText(key: string, ...args: Array<string | number>): string {
  return escapeHtml(localizeFormat(`diagnostics.usageSources.${key}`, ...args));
}

/** A token count with its exact value as the tooltip. */
function usageTokensHtml(tokens: number, tag: 'span' | 'strong' = 'span'): string {
  return `<${tag} title="${usageText('tokensTooltip', tokens.toLocaleString())}">${formatTokenCount(tokens)}</${tag}>`;
}

function renderOtelDeltaSummaryCards(comparison: CopilotCliOtelComparison): string {
  const sessionsMatched = Number(comparison.sessionsMatched) || 0;
  const reported = Number(comparison.totalReportedTokens) || 0;
  const crossChecked = Number(comparison.sessionsCrossChecked) || 0;
  const agreeing = Number(comparison.sessionsAgreeing) || 0;
  const addedByOtel = Number(comparison.addedByOtelTokens) || 0;
  return `<div class="summary-cards">
<div class="summary-card">
<div class="summary-label">📡 ${usageText('card.sessions')}</div>
<div class="summary-value">${sessionsMatched.toLocaleString()}</div>
</div>
<div class="summary-card">
<div class="summary-label">🪙 ${usageText('card.reported')}</div>
<div class="summary-value">${usageTokensHtml(reported)}</div>
<div class="summary-sub">${usageText('card.reportedSub')}</div>
</div>
<div class="summary-card">
<div class="summary-label">✅ ${usageText('card.agree')}</div>
<div class="summary-value">${usageText('card.agreeValue', agreeing.toLocaleString(), crossChecked.toLocaleString())}</div>
<div class="summary-sub">${usageText('card.agreeSub')}</div>
</div>
<div class="summary-card">
<div class="summary-label">➕ ${usageText('card.filledIn')}</div>
<div class="summary-value usage-source-added">${usageTokensHtml(addedByOtel)}</div>
<div class="summary-sub">${usageText('card.filledInSub')}</div>
</div>
</div>`;
}

export const OTEL_DELTA_TABLE_ID = "diagnostics-otel-delta";
/** Rows drawn in the session table; the summary cards always cover every session in the period. */
const OTEL_DELTA_MAX_ROWS = 100;

/** Localization key suffix of each record's full name (`diagnostics.usageSources.source.*`). */
const USAGE_SOURCE_KEYS: Record<CopilotCliUsageSourceId, string> = {
  store: "source.store", otel: "source.otel", shutdown: "source.shutdown", "usage-records": "source.usageRecords",
};

/** A record's full name ("Session file (usage records)"), or "" for an id this build does not know. */
function usageSourceName(id: CopilotCliUsageSourceId): string {
  const key = USAGE_SOURCE_KEYS[id];
  return key ? localize(`diagnostics.usageSources.${key}`) : '';
}

/** The name shown in the "Reported From" column: both session-file records read "Session file" there. */
function usageSourceShortName(id: CopilotCliUsageSourceId): string {
  return id === 'shutdown' || id === 'usage-records' ? localize('diagnostics.usageSources.source.file') : usageSourceName(id);
}

/** How a session's records relate, as one localized line (the Note column). */
function usageSourceNote(s: CopilotCliOtelComparisonSession): string {
  const relation = relateCopilotCliUsageRecords(s);
  if (relation.kind !== 'partial') { return localize(`diagnostics.usageSources.note.${relation.kind}`); }
  return relation.records
    .map(r => localizeFormat(r.fusionGap ? 'diagnostics.usageSources.note.partialFusion' : 'diagnostics.usageSources.note.partial', usageSourceName(r.source), r.percent))
    .join('; ');
}

function otelSessionModels(s: CopilotCliOtelComparisonSession): string {
  return (Array.isArray(s.models) ? s.models : []).map(m => String(m)).join(', ') || '—';
}

/** A record's token count for a session: "—" when it has nothing, muted when it holds only part of what is reported (the same threshold as the Note column). */
function usageSourceColumn(id: string, label: string, value: (s: CopilotCliOtelComparisonSession) => number | null): DataTableColumn<CopilotCliOtelComparisonSession> {
  const tokens = (s: CopilotCliOtelComparisonSession): number | null => {
    const v = value(s);
    return v === null || v === undefined ? null : Number(v) || 0;
  };
  return {
    id,
    label,
    align: "right",
    sortValue: (s) => tokens(s) ?? -1,
    cellClassName: (s) => {
      const v = tokens(s);
      return v !== null && isPartialCopilotCliUsageRecord(v, s.reportedTokens) ? 'usage-source-partial' : undefined;
    },
    render: (s) => {
      const v = tokens(s);
      return { html: v === null ? `<span title="${usageText('noRecord')}">—</span>` : usageTokensHtml(v) };
    },
  };
}

/** Built per render, not once at module load: the labels are localized, and the dictionary arrives with the first payload. */
function otelDeltaColumns(): DataTableColumn<CopilotCliOtelComparisonSession>[] {
  const label = (key: string): string => localize(`diagnostics.usageSources.col.${key}`);
  return [
    {
      id: "session",
      label: label('session'),
      sortValue: (s) => String(s.sessionId ?? ''),
      render: (s) => ({ html: `<code title="${escapeHtml(String(s.sessionId ?? ''))}">${escapeHtml(String(s.sessionId ?? '').slice(0, 8))}</code>` }),
    },
    { id: "models", label: label('models'), sortValue: otelSessionModels, render: otelSessionModels },
    usageSourceColumn("store", label('store'), (s) => s.storeTokens),
    usageSourceColumn("otel", label('otel'), (s) => s.otelTokens),
    usageSourceColumn("file", label('file'), (s) => s.fileTokens),
    {
      id: "reported",
      label: label('reported'),
      align: "right",
      sortValue: (s) => Number(s.reportedTokens) || 0,
      render: (s) => ({ html: usageTokensHtml(Number(s.reportedTokens) || 0, 'strong') }),
    },
    {
      id: "source",
      label: label('source'),
      sortValue: (s) => usageSourceShortName(s.reportedSource),
      render: (s) => ({ html: `<span title="${escapeHtml(usageSourceName(s.reportedSource))}">${escapeHtml(usageSourceShortName(s.reportedSource) || '—')}</span>` }),
    },
    { id: "note", label: label('note'), sortValue: usageSourceNote, render: usageSourceNote },
  ];
}

function renderOtelDeltaSessionTable(sessions: CopilotCliOtelComparisonSession[]): string {
  const shown = sessions.slice(0, OTEL_DELTA_MAX_ROWS);
  const truncated = sessions.length > shown.length
    ? `<div class="usage-source-table-note">${usageText('tableNote', shown.length.toLocaleString(), sessions.length.toLocaleString())}</div>`
    : '';
  return renderDataTable({
    tableId: OTEL_DELTA_TABLE_ID,
    ariaLabel: localize('diagnostics.usageSources.tableLabel'),
    rows: shown,
    columns: otelDeltaColumns(),
  }) + truncated;
}

export function renderOtelDeltaTab(comparison: CopilotCliOtelComparison | null | undefined, period: OtelDeltaPeriod): string {
  const setupNotice = renderOtelDeltaSetupNotice(comparison);
  const title = `📡 ${usageText('title')}`;
  if (!comparison || comparison.sessionsMatched === 0) {
    return `<div id="tab-otel-delta" class="tab-content">
<div class="info-box">
<div class="info-box-title">${title}</div>
<div>${usageText('intro')}</div>
</div>
${setupNotice}
</div>`;
  }
  const filtered = filterOtelComparisonByPeriod(comparison, period);
  const tableOrEmpty = filtered.sessions.length > 0
    ? renderOtelDeltaSessionTable(filtered.sessions)
    : `<div class="info-box">${usageText('emptyPeriod')}</div>`;
  const count = (value: unknown): string => (Number(value) || 0).toLocaleString();
  return `<div id="tab-otel-delta" class="tab-content">
<div class="info-box">
<div class="info-box-title">${title}</div>
<div>
${usageText('intro')}<br/><br/>
${usageText('explain').replace('{0}', `<strong>${usageText('col.reported')}</strong>`)}<br/>
${usageText('counts', count(comparison.otelSessionsIndexed), count(comparison.sessionsMatched), count(comparison.sessionsChecked))}
</div>
</div>
${setupNotice}
${renderOtelDeltaPeriodSelector(period)}
${renderOtelDeltaSummaryCards(filtered)}
${tableOrEmpty}
</div>`;
}
