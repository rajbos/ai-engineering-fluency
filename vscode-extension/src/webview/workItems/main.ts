// Work view: agent sessions grouped into work items (pull request, issue or branch) across editors.
import { el, createButton, setHtml } from '../shared/domUtils';
import themeStyles from '../shared/theme.css';
import dataTableStyles from '../shared/dataTable.css';
import styles from './styles.css';
import { getWindowData } from '../../../../src/webview/shared/dataLoader';
import { registerMessageHandler } from '../shared/messageHandler';
import { escapeHtml, formatCompact, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { applyWebviewLocale, type WebviewLocaleFields } from '../shared/webviewLocale';
import { renderDataTable, type DataTableColumn } from '../shared/dataTable';
import type { WorkItem, WorkItemSession, WorkRef } from '../../../../src/workItems';
import {
	filterWorkItems,
	hoursSince,
	summarizeWorkItems,
	workItemEditors,
	workItemRepositoryLabel,
	type WorkItemsFilter,
	type WorkItemsViewData,
} from '../../../../src/workItemsViewBuilder';

declare function acquireVsCodeApi<TState = unknown>(): {
	postMessage: (message: unknown) => void;
	setState: (newState: TState) => void;
	getState: () => TState | undefined;
};

type InitialWorkItems = WebviewLocaleFields & { data: WorkItemsViewData | null; loading?: boolean };
type HostMessage =
	| { command: 'data'; data: WorkItemsViewData }
	| { command: 'error' };
type ViewState = Required<Pick<WorkItemsFilter, 'status' | 'crossEditorOnly' | 'hideWeak'>> & { editor: string };

const TABLE_ID = 'work-items';
const MAX_REF_TAGS = 2;
const REF_LABEL_KEYS: Record<WorkRef['kind'], string> = { 'pull-request': 'workItems.ref.pullRequest', issue: 'workItems.ref.issue', unknown: 'workItems.ref.unknown' };

const vscode = acquireVsCodeApi<ViewState>();
const initial = getWindowData<InitialWorkItems>('__INITIAL_WORK_ITEMS__') ?? { data: null, loading: true };
applyWebviewLocale(initial);

const saved = vscode.getState();
const state: ViewState = {
	status: saved?.status ?? 'current',
	editor: saved?.editor ?? '',
	crossEditorOnly: saved?.crossEditorOnly ?? false,
	hideWeak: saved?.hideWeak ?? false,
};
let data: WorkItemsViewData | null = initial.data;
let loading = initial.loading === true;
let hasError = false;
const expanded = new Set<string>();

function persist(): void { vscode.setState({ ...state }); }

/** "3h ago" / "5d ago", counted back from when the report was built. */
function ageText(iso: string | null | undefined): string {
	const hours = data ? hoursSince(iso, new Date(data.lastUpdated)) : undefined;
	if (hours === undefined) { return localize('workItems.age.unknown'); }
	if (hours < 1) { return localize('workItems.age.now'); }
	return hours < 48
		? localizeFormat('workItems.age.hours', formatNumber(hours))
		: localizeFormat('workItems.age.days', formatNumber(Math.floor(hours / 24)));
}

function tag(className: string, text: string, title?: string): string {
	const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
	return `<span class="tag ${className}"${titleAttr}>${escapeHtml(text)}</span>`;
}

function refTag(ref: WorkRef): string {
	const label = localizeFormat(REF_LABEL_KEYS[ref.kind], String(ref.number));
	return tag(`tag-${ref.kind}`, label, `${workItemRepositoryLabel(ref.repositoryId)}#${ref.number}`);
}

function evidenceHtml(item: WorkItem): string {
	const tags = item.refs.slice(0, MAX_REF_TAGS).map(refTag);
	if (item.refs.length > MAX_REF_TAGS) { tags.push(tag('tag-more', localizeFormat('workItems.more', String(item.refs.length - MAX_REF_TAGS)))); }
	if (item.confidence === 'weak') { tags.push(tag('tag-weak', localize('workItems.tag.weak'), localize('workItems.tag.weakTooltip'))); }
	if (item.multiTopic) { tags.push(tag('tag-hub', localize('workItems.tag.multiTopic'), localize('workItems.tag.multiTopicTooltip'))); }
	if (item.branches.length > 0) {
		const extra = item.branches.length > 1 ? ` ${localizeFormat('workItems.more', String(item.branches.length - 1))}` : '';
		tags.push(tag('tag-branch', `${item.branches[0]}${extra}`, item.branches.join(', ')));
	}
	return `<span class="tags">${tags.join('')}</span>`;
}

function titleHtml(item: WorkItem): string {
	const open = expanded.has(item.id);
	return `<button type="button" class="expand-toggle" data-expand="${escapeHtml(item.id)}" aria-expanded="${open}">`
		+ `<span class="codicon codicon-chevron-${open ? 'down' : 'right'}" aria-hidden="true"></span>`
		+ `<span class="status-dot status-${item.status}" title="${escapeHtml(localize(`workItems.status.${item.status}`))}"></span>`
		+ `<span class="data-table-truncate">${escapeHtml(item.title)}</span></button>`;
}

function sessionHtml(session: WorkItemSession): string {
	return '<div class="session">'
		+ `<span class="session-editor">${escapeHtml(session.editor)}</span>`
		+ `<span class="data-table-truncate">${escapeHtml(session.title || localize('workItems.untitledSession'))}</span>`
		+ `<span class="session-num">${session.tokens > 0 ? escapeHtml(formatCompact(session.tokens)) : ''}</span>`
		+ `<span class="session-num data-table-muted">${escapeHtml(ageText(session.lastInteraction))}</span></div>`;
}

function detailRowHtml(item: WorkItem, colSpan: number): string {
	if (!expanded.has(item.id)) { return ''; }
	return `<tr class="detail-row"><td colspan="${colSpan}"><div class="sessions">${item.sessions.map(sessionHtml).join('')}</div></td></tr>`;
}

function columns(): DataTableColumn<WorkItem>[] {
	return [
		{ id: 'title', label: localize('workItems.column.item'), sortValue: i => i.title.toLowerCase(), render: i => ({ html: titleHtml(i) }) },
		{ id: 'evidence', label: localize('workItems.column.evidence'), width: '30%', render: i => ({ html: evidenceHtml(i) }) },
		{ id: 'editors', label: localize('workItems.column.editors'), width: '160px', sortValue: i => i.editors.join(', '), render: i => i.editors.join(', ') },
		{ id: 'sessions', label: localize('workItems.column.sessions'), align: 'right', width: '86px', sortValue: i => i.sessions.length, render: i => formatNumber(i.sessions.length) },
		{ id: 'tokens', label: localize('workItems.column.tokens'), align: 'right', width: '86px', sortValue: i => i.tokens, render: i => (i.tokens > 0 ? formatCompact(i.tokens) : '') },
		{ id: 'last', label: localize('workItems.column.lastActive'), align: 'right', width: '104px', sortValue: i => (i.lastInteraction ? Date.parse(i.lastInteraction) : null), render: i => ageText(i.lastInteraction) },
	];
}

function buildTable(items: WorkItem[]): HTMLElement {
	const host = el('div', 'table-host');
	const cols = columns();
	setHtml(host, renderDataTable<WorkItem>({
		tableId: TABLE_ID,
		ariaLabel: localize('workItems.title'),
		rows: items,
		columns: cols,
		pageSize: 25,
		className: 'data-table--fixed',
		emptyMessage: localize('workItems.noMatch'),
		groupBy: {
			key: i => workItemRepositoryLabel(i.repositoryId) || localize('workItems.noRepository'),
			label: (key, rows) => localizeFormat(rows.length === 1 ? 'workItems.groupLabel.one' : 'workItems.groupLabel.other', key, formatNumber(rows.length)),
		},
		afterRow: i => detailRowHtml(i, cols.length),
	}));
	return host;
}

function buildTiles(view: WorkItemsViewData): HTMLElement {
	const summary = summarizeWorkItems(view.items);
	const tiles = el('div', 'tiles');
	const entries: Array<[string, number]> = [
		['workItems.tile.active', summary.active],
		['workItems.tile.recent', summary.recent],
		['workItems.tile.stale', summary.stale],
		['workItems.tile.crossEditor', summary.crossEditor],
		['workItems.tile.weak', summary.weak],
		['workItems.tile.ungrouped', view.ungroupedCount],
	];
	for (const [key, value] of entries) {
		const tile = el('div', 'tile');
		tile.append(el('div', 'tile-value', formatNumber(value)), el('div', 'tile-label', localize(key)));
		tiles.append(tile);
	}
	return tiles;
}

function buildSelect(id: string, label: string, options: Array<[string, string]>, selected: string, onChange: (value: string) => void): HTMLElement[] {
	const select = document.createElement('select');
	select.id = id;
	select.setAttribute('aria-label', label);
	for (const [value, text] of options) {
		const option = document.createElement('option');
		option.value = value;
		option.textContent = text;
		option.selected = value === selected;
		select.append(option);
	}
	select.addEventListener('change', () => onChange(select.value));
	return [el('span', 'toolbar-label', label), select];
}

function buildToggle(id: string, label: string, pressed: boolean, onToggle: () => void): HTMLElement {
	const button = el('button', 'filter-toggle', label);
	button.id = id;
	button.type = 'button';
	button.setAttribute('aria-pressed', String(pressed));
	button.addEventListener('click', onToggle);
	return button;
}

function buildToolbar(view: WorkItemsViewData): HTMLElement {
	const toolbar = el('div', 'toolbar');
	const change = (apply: () => void) => (): void => { apply(); persist(); render(); };
	toolbar.append(
		...buildSelect('status-filter', localize('workItems.filter.status'), [
			['current', localize('workItems.filter.status.current')],
			['all', localize('workItems.filter.status.all')],
		], state.status, value => change(() => { state.status = value === 'all' ? 'all' : 'current'; })()),
		...buildSelect('editor-filter', localize('workItems.filter.editor'), [
			['', localize('workItems.filter.editor.all')],
			...workItemEditors(view.items).map((e): [string, string] => [e, e]),
		], state.editor, value => change(() => { state.editor = value; })()),
		buildToggle('toggle-cross-editor', localize('workItems.filter.crossEditor'), state.crossEditorOnly, change(() => { state.crossEditorOnly = !state.crossEditorOnly; })),
		buildToggle('toggle-hide-weak', localize('workItems.filter.hideWeak'), state.hideWeak, change(() => { state.hideWeak = !state.hideWeak; })),
	);
	return toolbar;
}

function buildBody(): HTMLElement {
	const body = el('div', 'body');
	if (hasError) { body.append(el('div', 'empty', localize('workItems.error'))); return body; }
	// A refresh keeps the previous items on screen; only a first scan has nothing to show yet.
	if (!data) { body.append(el('div', loading ? 'progress' : 'empty', localize(loading ? 'workItems.scanning' : 'workItems.empty'))); return body; }
	const intro = localizeFormat('workItems.intro', formatNumber(data.windowDays));
	body.append(el('div', 'summary', loading ? `${intro} ${localize('workItems.scanning')}` : intro), buildTiles(data));
	if (data.items.length === 0) { body.append(el('div', 'empty', localize('workItems.empty'))); return body; }
	const shown = filterWorkItems(data.items, state);
	body.append(
		buildToolbar(data),
		buildTable(shown),
		el('div', 'footnote', `${localizeFormat('workItems.note.shown', formatNumber(shown.length), formatNumber(data.items.length), formatNumber(data.ungroupedCount))} ${localize('workItems.note.privacy')}`),
	);
	return body;
}

function render(): void {
	const root = document.getElementById('root');
	if (!root) { return; }
	root.replaceChildren();
	const themeStyle = document.createElement('style');
	themeStyle.textContent = `${themeStyles}
${dataTableStyles}`;
	const style = document.createElement('style');
	style.textContent = styles;
	const container = el('div', 'container');
	const header = el('div', 'header');
	const refresh = createButton({ id: 'btn-refresh', label: localize('nav.btnRefresh'), icon: 'refresh', appearance: 'primary' });
	refresh.addEventListener('click', () => { loading = true; render(); vscode.postMessage({ command: 'refresh' }); });
	header.append(el('div', 'title', localize('workItems.title')), refresh);
	container.append(header, buildBody());
	root.append(themeStyle, style, container);
}

// One delegated listener: the table re-renders itself in place on sort and paging, so listeners
// on its cells would be lost.
document.addEventListener('click', event => {
	const toggle = (event.target as Element | null)?.closest?.('[data-expand]');
	const id = toggle?.getAttribute('data-expand');
	if (!id) { return; }
	if (expanded.has(id)) { expanded.delete(id); } else { expanded.add(id); }
	render();
});

registerMessageHandler<HostMessage>(message => {
	loading = false;
	if (message.command === 'data') { data = message.data; hasError = false; }
	else if (message.command === 'error') { hasError = true; }
	render();
});

async function bootstrap(): Promise<void> {
	await import('@vscode-elements/elements/dist/vscode-button/index.js');
	render();
	vscode.postMessage({ command: 'ready' });
}

void bootstrap();
