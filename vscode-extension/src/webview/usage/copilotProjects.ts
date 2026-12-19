/**
 * GitHub Copilot app Projects in the Usage Analysis panel.
 *
 * A Project is one long-running coordinator session that hands work to child sessions. Two
 * surfaces use this module:
 *  - Recent Sessions: a Project badge on coordinator and child rows, a "Latest" link to the
 *    child last worked on, an "N days active" duration for rows that show only the selected
 *    period's slice of a weeks-long session, and a Project filter.
 *  - Insights: the "Copilot projects" section — per project how long it has been used, what the
 *    coordinator and its children cost, how often context was compacted, and its latest child.
 * Every non-project session renders exactly as before.
 */
import { escapeHtml, formatAbsoluteDate, formatCompact, formatCost, formatDurationShort, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { renderDataTable, type DataTableColumn } from '../shared/dataTable';
import type { SessionFilterOption } from './sessionFilterBar';
import type { CopilotProjectInsight, SessionPeriodSliceInfo, SessionRelationRef, TodaySessionSummary } from '../../../../src/types';

// ── Recent Sessions rows ───────────────────────────────────────────────────

type ProjectRef = { role: 'coordinator' | 'child'; name: string; id: string; source?: 'claude-code' | 'mistralvibe' };

/** Badge tooltip keys by role and project source (absent: a GitHub Copilot app Project). */
const PROJECT_TOOLTIP_KEYS = {
	coordinator: { copilot: 'usage.sessions.project.coordinatorTooltip', 'claude-code': 'usage.sessions.project.claudeCoordinatorTooltip', mistralvibe: 'usage.sessions.project.vibeCoordinatorTooltip' },
	child: { copilot: 'usage.sessions.project.childTooltip', 'claude-code': 'usage.sessions.project.claudeChildTooltip', mistralvibe: 'usage.sessions.project.vibeChildTooltip' },
} as const;

/** The row's project membership, validated (rows come from the host payload). */
export function sessionProject(s: TodaySessionSummary): ProjectRef | null {
	const p = s.project as unknown as Record<string, unknown> | undefined;
	if (!p || typeof p !== 'object') { return null; }
	if ((p.role !== 'coordinator' && p.role !== 'child') || typeof p.projectName !== 'string' || !p.projectName) { return null; }
	if (typeof p.projectSessionId !== 'string' || !p.projectSessionId) { return null; }
	const source = p.source === 'claude-code' || p.source === 'mistralvibe' ? p.source : undefined;
	return { role: p.role, name: p.projectName, id: p.projectSessionId, ...(source ? { source } : {}) };
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The row's period-slice info when every field is well-formed, else null. */
export function sessionPeriodSlice(s: TodaySessionSummary): SessionPeriodSliceInfo | null {
	const slice = s.periodSlice as unknown as Record<string, unknown> | undefined;
	if (!slice || typeof slice !== 'object') { return null; }
	const counts = ['activeDays', 'lifetimeActiveDays', 'lifetimeInteractions', 'lifetimeTotalTokens', 'lifetimeCost'] as const;
	if (!counts.every(key => isCount(slice[key]))) { return null; }
	return s.periodSlice!;
}

function validRelation(ref: unknown): SessionRelationRef | null {
	const r = ref as Record<string, unknown> | undefined;
	if (!r || typeof r !== 'object' || typeof r.uuid !== 'string' || typeof r.name !== 'string') { return null; }
	return {
		uuid: r.uuid,
		name: r.name,
		...(typeof r.sessionFile === 'string' ? { sessionFile: r.sessionFile } : {}),
		...(typeof r.lastActivity === 'string' ? { lastActivity: r.lastActivity } : {}),
	};
}

const BADGE_STYLE = 'display:inline-block; margin-right:4px; padding:1px 5px; border:1px solid var(--border-color); border-radius:999px; background:var(--bg-tertiary); color:var(--text-primary); font-size:10px; font-weight:600; line-height:14px; vertical-align:middle;';

/** Tooltip for a sliced row: which part of the long-running session the numbers cover. */
function sliceTooltip(slice: SessionPeriodSliceInfo): string {
	return localizeFormat('usage.sessions.project.sliceTooltip',
		slice.activeDays, slice.lifetimeActiveDays,
		formatNumber(slice.lifetimeInteractions), formatCompact(slice.lifetimeTotalTokens), formatCost(slice.lifetimeCost));
}

/** Child badges sit in front of the session title, so long project names are cut (the tooltip has it whole). */
const CHILD_BADGE_MAX_CHARS = 16;
function shortName(name: string): string {
	return name.length > CHILD_BADGE_MAX_CHARS ? `${name.slice(0, CHILD_BADGE_MAX_CHARS - 1).trimEnd()}…` : name;
}

/** "Project" badge for a coordinator row, "↳ <project>" for a child row; empty for other sessions. */
export function projectBadgeHtml(s: TodaySessionSummary): string {
	const project = sessionProject(s);
	if (!project) { return ''; }
	const slice = sessionPeriodSlice(s);
	// A Claude Code project is a Claude desktop session that started side sessions.
	const base = project.role === 'coordinator'
		? localizeFormat(PROJECT_TOOLTIP_KEYS.coordinator[project.source ?? 'copilot'], project.name)
		: localizeFormat(PROJECT_TOOLTIP_KEYS.child[project.source ?? 'copilot'], project.name);
	const title = slice ? `${base} ${sliceTooltip(slice)}` : base;
	const label = project.role === 'coordinator'
		? `📁 ${localize('usage.sessions.project.label')}`
		: `↳ ${shortName(project.name)}`;
	return `<span class="copilot-project-session-badge" data-project-role="${project.role}" title="${escapeHtml(title)}" style="${BADGE_STYLE}">${escapeHtml(label)}</span>`;
}

function relativeTime(iso: string | undefined): string {
	const time = iso ? Date.parse(iso) : NaN;
	return Number.isFinite(time) ? formatAbsoluteDate(time) : '';
}

/** "Latest: <child>" under a coordinator's title, linking to the child session last worked on. */
export function latestChildLinkHtml(s: TodaySessionSummary): string {
	if (sessionProject(s)?.role !== 'coordinator') { return ''; }
	const child = validRelation(s.latestChild);
	if (!child) { return ''; }
	const when = relativeTime(child.lastActivity);
	const title = when ? localizeFormat('usage.sessions.project.latestChildTooltip', child.name, when) : child.name;
	const name = escapeHtml(child.name);
	const inner = child.sessionFile
		? `<a href="#" class="session-title-link copilot-project-latest-child" data-file="${escapeHtml(child.sessionFile)}" title="${escapeHtml(title)}" style="color:var(--link-color, #4fc1ff); text-decoration:none; cursor:pointer;">${name}</a>`
		: `<span title="${escapeHtml(title)}">${name}</span>`;
	return `<div class="copilot-project-latest" style="font-size:11px; color:var(--text-secondary); margin-top:2px;">${escapeHtml(localize('usage.sessions.project.latestChild'))} ${inner}</div>`;
}

/**
 * Duration cell for a row that shows only a period's slice of a long-running project session:
 * its active days instead of a wall time that spans the whole project. Null for any other row.
 */
export function projectDurationCell(s: TodaySessionSummary): { html: string; title: string } | null {
	const slice = sessionPeriodSlice(s);
	if (!slice) { return null; }
	const span = slice.firstActivity && slice.lastActivity ? Date.parse(slice.lastActivity) - Date.parse(slice.firstActivity) : NaN;
	const lifetime = Number.isFinite(span) && span >= 0 ? ` ${localizeFormat('usage.sessions.project.wallSpan', formatDurationShort(span))}` : '';
	return {
		html: escapeHtml(localizeFormat('usage.sessions.project.activeDays', slice.activeDays)),
		title: `${sliceTooltip(slice)}${lifetime}`,
	};
}

// ── Recent Sessions filter ─────────────────────────────────────────────────

/** Active Project pill filters (coordinator session ids; names can repeat). Empty set means "no filter". */
export const sessionFilterProjects: Set<string> = new Set();

export function sessionMatchesProjectFilter(s: TodaySessionSummary): boolean {
	if (sessionFilterProjects.size === 0) { return true; }
	const project = sessionProject(s);
	return !!project && sessionFilterProjects.has(project.id);
}

/** Project pill options (coordinator and children counted together), most sessions first. */
export function projectFilterOptions(sessions: readonly TodaySessionSummary[]): SessionFilterOption[] {
	const byId = new Map<string, { label: string; count: number }>();
	for (const s of sessions) {
		const project = sessionProject(s);
		if (!project) { continue; }
		const entry = byId.get(project.id) ?? { label: project.name, count: 0 };
		entry.count++;
		byId.set(project.id, entry);
	}
	return [...byId.entries()]
		.map(([value, { label, count }]) => ({ value, label, count }))
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

// ── Insights section ───────────────────────────────────────────────────────

export const COPILOT_PROJECTS_SECTION_ID = 'section-copilot-projects';
export const COPILOT_PROJECTS_TABLE_ID = 'copilot-projects';

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** One project from the host payload, or null when it has no name. */
export function sanitizeCopilotProject(value: unknown): CopilotProjectInsight | null {
	const p = value as Record<string, unknown> | undefined;
	if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name) { return null; }
	const latestChild = validRelation(p.latestChild);
	return {
		name: p.name,
		...(typeof p.sessionFile === 'string' ? { sessionFile: p.sessionFile } : {}),
		createdAt: optStr(p.createdAt),
		lastActivity: optStr(p.lastActivity),
		archived: p.archived === true,
		activeDays: num(p.activeDays),
		...(num(p.spanMs) > 0 ? { spanMs: num(p.spanMs) } : {}),
		interactions: num(p.interactions),
		totalTokens: num(p.totalTokens),
		costUsd: num(p.costUsd),
		compactions: num(p.compactions),
		...(num(p.contextCurrentTokens) > 0 ? { contextCurrentTokens: num(p.contextCurrentTokens) } : {}),
		...(num(p.contextWindowLimit) > 0 ? { contextWindowLimit: num(p.contextWindowLimit) } : {}),
		childCount: num(p.childCount),
		childrenActiveLast7Days: num(p.childrenActiveLast7Days),
		childTokens: num(p.childTokens),
		childCostUsd: num(p.childCostUsd),
		// Never more than the child cost it is part of.
		...(num(p.nestedCoordinatorCostUsd) > 0 ? { nestedCoordinatorCostUsd: Math.min(num(p.nestedCoordinatorCostUsd), num(p.childCostUsd)) } : {}),
		childCompactions: num(p.childCompactions),
		handoffs: num(p.handoffs),
		activeSubscriptions: num(p.activeSubscriptions),
		...(latestChild ? { latestChild } : {}),
		...(p.source === 'mistralvibe' ? { source: 'mistralvibe' as const } : {}),
	};
}

export function sanitizeCopilotProjects(raw: unknown): CopilotProjectInsight[] {
	return Array.isArray(raw) ? raw.map(sanitizeCopilotProject).filter((p): p is CopilotProjectInsight => p !== null) : [];
}

const OPEN_BUTTON_STYLE = 'font-size:11px; padding:0; border:none; background:none; color:var(--link-color, #4fc1ff); cursor:pointer; text-align:left;';

function openLink(file: string | undefined, label: string, title?: string): string {
	if (!file) { return escapeHtml(label); }
	return `<button type="button" class="copilot-project-open-session" data-file="${escapeHtml(file)}" title="${escapeHtml(title ?? localize('usage.skillSuggestions.openSessionTooltip'))}" style="${OPEN_BUTTON_STYLE}">${escapeHtml(label)}</button>`;
}

/** A small "Mistral Vibe" tag after a Vibe coordinator's name; empty for Copilot app Projects. */
function sourceTagHtml(p: CopilotProjectInsight): string {
	return p.source === 'mistralvibe' ? ` <span class="copilot-project-source" style="${BADGE_STYLE}">${escapeHtml(localize('usage.copilotProjects.vibeTag'))}</span>` : '';
}

function timeOf(iso: string | null | undefined): number | null {
	const t = iso ? Date.parse(iso) : NaN;
	return Number.isNaN(t) ? null : t;
}

function contextLabel(p: CopilotProjectInsight): string {
	if (!p.contextCurrentTokens || !p.contextWindowLimit) { return '—'; }
	return `${Math.round((p.contextCurrentTokens / p.contextWindowLimit) * 100)}%`;
}

function columns(projects: readonly CopilotProjectInsight[]): DataTableColumn<CopilotProjectInsight>[] {
	// Hidden while no project recorded one, rather than a column of zeros.
	const noCompactions = projects.every(p => p.compactions === 0 && p.childCompactions === 0);
	return [
		{ id: 'name', label: localize('usage.copilotProjects.column.name'), className: 'data-table-wrap-anywhere', sortValue: p => p.name, render: p => ({ html: `${openLink(p.sessionFile, p.archived ? `${p.name} (${localize('usage.copilotProjects.archived')})` : p.name)}${sourceTagHtml(p)}` }) },
		{ id: 'lastActivity', label: localize('usage.copilotProjects.column.lastActivity'), sortValue: p => timeOf(p.lastActivity), firstSortDirection: 'desc', render: p => { const t = timeOf(p.lastActivity); return t === null ? '—' : formatAbsoluteDate(t); } },
		{ id: 'activeDays', label: localize('usage.copilotProjects.column.activeDays'), align: 'right', sortValue: p => p.activeDays, firstSortDirection: 'desc', render: p => ({ html: p.spanMs ? `<span title="${escapeHtml(localizeFormat('usage.copilotProjects.spanTooltip', formatDurationShort(p.spanMs)))}">${p.activeDays}</span>` : String(p.activeDays) }) },
		{ id: 'interactions', label: localize('usage.copilotProjects.column.turns'), align: 'right', sortValue: p => p.interactions, firstSortDirection: 'desc', render: p => formatNumber(p.interactions) },
		{ id: 'tokens', label: localize('usage.copilotProjects.column.tokens'), align: 'right', sortValue: p => p.totalTokens, firstSortDirection: 'desc', render: p => formatCompact(p.totalTokens) },
		{ id: 'cost', label: localize('usage.copilotProjects.column.cost'), align: 'right', sortValue: p => p.costUsd, firstSortDirection: 'desc', render: p => (p.costUsd > 0 ? formatCost(p.costUsd) : '—') },
		{ id: 'compactions', label: localize('usage.copilotProjects.column.compactions'), align: 'right', hidden: noCompactions, sortValue: p => p.compactions, firstSortDirection: 'desc', render: p => ({ html: `<span title="${escapeHtml(localizeFormat('usage.copilotProjects.compactionsTooltip', p.compactions, p.childCompactions))}">${p.compactions}</span>` }) },
		{ id: 'context', label: localize('usage.copilotProjects.column.context'), align: 'right', sortValue: p => (p.contextCurrentTokens && p.contextWindowLimit ? p.contextCurrentTokens / p.contextWindowLimit : null), render: contextLabel },
		{ id: 'children', label: localize('usage.copilotProjects.column.children'), align: 'right', sortValue: p => p.childCount, firstSortDirection: 'desc', render: p => ({ html: `<span title="${escapeHtml(localizeFormat('usage.copilotProjects.childrenTooltip', p.childCount, p.childrenActiveLast7Days, p.handoffs))}">${p.childCount}</span>` }) },
		{ id: 'childCost', label: localize('usage.copilotProjects.column.childCost'), align: 'right', sortValue: p => p.childCostUsd, firstSortDirection: 'desc', render: p => ({ html: p.childCostUsd > 0 ? `<span title="${escapeHtml(localizeFormat('usage.copilotProjects.childTokensTooltip', formatCompact(p.childTokens)))}">${formatCost(p.childCostUsd)}</span>` : '—' }) },
		{ id: 'latestChild', label: localize('usage.copilotProjects.column.latestChild'), className: 'data-table-wrap-anywhere', sortValue: p => timeOf(p.latestChild?.lastActivity), firstSortDirection: 'desc', render: p => {
			if (!p.latestChild) { return '—'; }
			const t = timeOf(p.latestChild.lastActivity);
			return { html: openLink(p.latestChild.sessionFile, p.latestChild.name, t === null ? undefined : localizeFormat('usage.sessions.project.latestChildTooltip', p.latestChild.name, formatAbsoluteDate(t))) };
		} },
	];
}

/** The Insights section; empty string when this machine has no Copilot app Project. */
export function buildCopilotProjectsSectionHtml(projects: readonly CopilotProjectInsight[]): string {
	if (projects.length === 0) { return ''; }
	// Each session once: a nested coordinator's cost is in its own row and in its parent's child cost.
	const totalCost = projects.reduce((sum, p) => sum + p.costUsd + p.childCostUsd - (p.nestedCoordinatorCostUsd ?? 0), 0);
	return `<div class="section" id="${COPILOT_PROJECTS_SECTION_ID}">
		<div class="section-title"><span>📁</span><span>${escapeHtml(localizeFormat('usage.copilotProjects.title', projects.length))}</span></div>
		<div class="section-subtitle">${escapeHtml(localizeFormat('usage.copilotProjects.subtitle', formatCost(totalCost)))}</div>
		${renderDataTable({
			tableId: COPILOT_PROJECTS_TABLE_ID,
			ariaLabel: localize('usage.copilotProjects.tableLabel'),
			rows: [...projects],
			columns: columns(projects),
			initialSort: { columnId: 'lastActivity', direction: 'desc' },
			className: 'data-table--compact',
		})}
	</div>`;
}

/** Wire the section's "open session" links (idempotent per section element). */
export function wireCopilotProjects(postMessage: (message: { command: 'openSessionFile'; file: string }) => void): void {
	const section = document.getElementById(COPILOT_PROJECTS_SECTION_ID);
	if (!section || section.dataset.copilotProjectsWired === 'true') { return; }
	section.dataset.copilotProjectsWired = 'true';
	section.addEventListener('click', event => {
		const button = event.target instanceof Element ? event.target.closest('button.copilot-project-open-session') : null;
		const file = button?.getAttribute('data-file');
		if (file) { postMessage({ command: 'openSessionFile', file }); }
	});
}
