/**
 * Optimization backlog section (Usage Analysis → Coaching → Insights tab).
 *
 * Renders the backlog items the host collected with `collectBacklog()`
 * (src/optimizationBacklog.ts) as a list of cards, each with a **Preview** and an
 * **Apply** button. Preview posts `backlogPreview` (the host runs `item.apply()` —
 * a dry run — and replies with per-change preview lines); Apply posts
 * `backlogApply` (the host runs `apply()` + `writeChangeSet(..., { dryRun: false })`,
 * which confines every write to the workspace and refuses to clobber changed files).
 * The webview never plans or writes anything itself — it only renders what the host
 * sends back (`backlogPreviewResult` / `backlogApplyResult`).
 */
import { setHtml } from '../shared/domUtils';
import { escapeHtml } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import type { OptimizationBacklogItemView, OptimizationBacklogView } from '../../../../src/types';

export const OPTIMIZATION_BACKLOG_SECTION_ID = 'section-optimization-backlog';

const BACKLOG_KINDS: readonly OptimizationBacklogItemView['kind'][] = [
	'create-skill', 'remove-unused-mcp', 'remove-unused-skill', 'promote-memory',
];

// ── Messages ───────────────────────────────────────────────────────────────

export type OptimizationBacklogMessage =
	| { command: 'backlogPreview'; id: string }
	| { command: 'backlogApply'; id: string };

/** One planned file change as the host sends it for the preview. */
export interface BacklogChangePreview {
	action: 'create' | 'modify' | 'rename';
	path: string;
	renameTo?: string;
	lines: string[];
}

// ── Sanitizing the host payload ────────────────────────────────────────────

/**
 * Allowlist sanitizer: only the four known kinds and plain-string fields survive,
 * so a malformed or hostile payload cannot inject markup or unknown commands.
 */
export function sanitizeOptimizationBacklog(raw: unknown): OptimizationBacklogView | null {
	if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { items?: unknown }).items)) { return null; }
	const items: OptimizationBacklogItemView[] = [];
	for (const entry of (raw as { items: unknown[] }).items) {
		if (!entry || typeof entry !== 'object') { continue; }
		const item = entry as Record<string, unknown>;
		if (typeof item.id !== 'string' || !item.id) { continue; }
		if (typeof item.kind !== 'string' || !BACKLOG_KINDS.includes(item.kind as OptimizationBacklogItemView['kind'])) { continue; }
		if (typeof item.title !== 'string' || typeof item.evidence !== 'string') { continue; }
		items.push({ id: item.id, kind: item.kind as OptimizationBacklogItemView['kind'], title: item.title, evidence: item.evidence });
	}
	return { items };
}

// ── Rendering ──────────────────────────────────────────────────────────────

function kindLabel(kind: OptimizationBacklogItemView['kind']): string {
	return localize(`usage.optimization.kind.${kind}`);
}

function buildItemHtml(item: OptimizationBacklogItemView): string {
	const id = escapeHtml(item.id);
	return `
		<div class="backlog-item" data-id="${id}" style="padding:8px 10px; border:1px solid var(--border-color); border-radius:6px; margin-top:8px; background:var(--bg-secondary);">
			<div style="display:flex; align-items:flex-start; gap:10px; flex-wrap:wrap;">
				<span class="backlog-kind-badge" style="flex-shrink:0; font-size:10px; font-weight:700; padding:2px 8px; border-radius:10px; background:rgba(167,139,250,0.15); border:1px solid rgba(167,139,250,0.5); color:var(--text-primary); white-space:nowrap;">${escapeHtml(kindLabel(item.kind))}</span>
				<div style="flex:1; min-width:200px;">
					<div class="backlog-item-title" style="font-size:12px; font-weight:600; color:var(--text-primary); overflow-wrap:anywhere;">${escapeHtml(item.title)}</div>
					<div class="backlog-item-evidence" style="font-size:11px; color:var(--text-secondary); margin-top:2px; overflow-wrap:anywhere;">${escapeHtml(item.evidence)}</div>
				</div>
				<div style="display:flex; gap:6px; flex-shrink:0;">
					<button type="button" class="backlog-preview-btn" data-id="${id}" title="${escapeHtml(localize('usage.optimization.previewTooltip'))}"
						style="font-size:11px; padding:3px 10px; border-radius:5px; border:1px solid var(--border-color); background:var(--bg-tertiary); color:var(--text-primary); cursor:pointer;">${escapeHtml(localize('usage.optimization.preview'))}</button>
					<button type="button" class="backlog-apply-btn" data-id="${id}" title="${escapeHtml(localize('usage.optimization.applyTooltip'))}"
						style="font-size:11px; padding:3px 10px; border-radius:5px; border:1px solid var(--vscode-focusBorder); background:var(--vscode-button-secondaryBackground); color:var(--text-primary); cursor:pointer;">${escapeHtml(localize('usage.optimization.apply'))}</button>
				</div>
			</div>
			<div class="backlog-notice" data-id="${id}" role="status" aria-live="polite" aria-atomic="true"></div>
			<div class="backlog-preview" data-id="${id}" style="display:none; margin-top:8px;"></div>
		</div>`;
}

/**
 * "Optimization backlog" section for the Insights tab. Empty string when the host
 * sent no backlog at all (no workspace); a friendly empty state when the backlog
 * exists but has no items.
 */
export function buildOptimizationBacklogSectionHtml(view: OptimizationBacklogView | null): string {
	if (!view) { return ''; }
	const body = view.items.length === 0
		? `<div style="margin-top:8px; padding:12px; background:var(--bg-tertiary); border-radius:6px; font-size:12px; color:var(--text-secondary); text-align:center;">${escapeHtml(localize('usage.optimization.empty'))}</div>`
		: view.items.map(buildItemHtml).join('');
	return `<div class="section" id="${OPTIMIZATION_BACKLOG_SECTION_ID}">
		<div class="section-title"><span>🛠️</span><span>${escapeHtml(localizeFormat('usage.optimization.title', view.items.length))}</span></div>
		<div class="section-subtitle">${escapeHtml(localize('usage.optimization.subtitle'))}</div>
		${body}
	</div>`;
}

// ── Interaction ────────────────────────────────────────────────────────────

export interface OptimizationBacklogWiring {
	postMessage: (message: OptimizationBacklogMessage) => void;
}

/**
 * Attach one delegated click listener to the section, so buttons keep working
 * across re-renders. Safe to call after every render.
 */
export function wireOptimizationBacklog(wiring: OptimizationBacklogWiring): void {
	const section = document.getElementById(OPTIMIZATION_BACKLOG_SECTION_ID);
	if (!section || section.dataset.backlogWired === 'true') { return; }
	section.dataset.backlogWired = 'true';
	section.addEventListener('click', event => {
		if (!(event.target instanceof Element)) { return; }
		const previewButton = event.target.closest<HTMLButtonElement>('button.backlog-preview-btn');
		if (previewButton) {
			const id = previewButton.getAttribute('data-id');
			if (id) { wiring.postMessage({ command: 'backlogPreview', id }); }
			return;
		}
		const applyButton = event.target.closest<HTMLButtonElement>('button.backlog-apply-btn');
		if (applyButton) {
			const id = applyButton.getAttribute('data-id');
			if (id) { wiring.postMessage({ command: 'backlogApply', id }); }
		}
	});
}

// ── Host replies ───────────────────────────────────────────────────────────

function findItemElement(section: HTMLElement, id: string): HTMLElement | null {
	// Match by attribute, not by selector interpolation: the id is host-supplied text.
	return Array.from(section.querySelectorAll<HTMLElement>('.backlog-item'))
		.find(el => el.getAttribute('data-id') === id) ?? null;
}

function previewLineHtml(line: string): string {
	const cls = line.startsWith('+') ? 'backlog-diff-add' : line.startsWith('-') ? 'backlog-diff-del' : 'backlog-diff-ctx';
	const color = line.startsWith('+') ? 'var(--text-primary)' : line.startsWith('-') ? 'var(--error-fg, #f85149)' : 'var(--text-secondary)';
	return `<div class="${cls}" style="font-family:monospace; font-size:10px; white-space:pre-wrap; word-break:break-all; color:${color};">${escapeHtml(line)}</div>`;
}

function renderPreview(section: HTMLElement, id: string, changes: BacklogChangePreview[], notes: string[]): void {
	const item = findItemElement(section, id);
	// Each card has exactly one preview/notice element, so no id interpolation in selectors.
	const container = item?.querySelector<HTMLElement>('.backlog-preview') ?? null;
	if (!container) { return; }
	const blocks = changes.map(c => `
		<div style="margin-top:6px;">
			<div style="font-size:11px; font-weight:600; color:var(--text-primary); overflow-wrap:anywhere;">${escapeHtml(c.lines[0] ?? `${c.action} ${c.path}`)}</div>
			${c.lines.slice(1).map(previewLineHtml).join('')}
		</div>`).join('');
	const notesHtml = notes.length > 0
		? `<div style="margin-top:6px; font-size:11px; color:var(--warning-fg, var(--text-secondary));">${notes.map(n => escapeHtml(`note: ${n}`)).join('<br>')}</div>`
		: '';
	setHtml(container, `
		<div style="margin-top:8px; padding:8px 10px; border:1px solid var(--border-color); border-radius:4px; background:var(--bg-tertiary); max-height:260px; overflow-y:auto;">
			<div style="font-size:11px; font-weight:600; color:var(--text-secondary); margin-bottom:4px;">${escapeHtml(localize('usage.optimization.previewTitle'))}</div>
			${blocks}${notesHtml}
		</div>`);
	container.style.display = '';
}

function renderNotice(section: HTMLElement, id: string, html: string): void {
	const item = findItemElement(section, id);
	const notice = item?.querySelector<HTMLElement>('.backlog-notice') ?? null;
	if (notice) { setHtml(notice, html); }
}

/**
 * Register the webview-side listener for the host's backlog results once. Called at
 * main.ts init (not per render); the contract checker sees the handled commands here.
 */
let backlogListenerInstalled = false;
export function installBacklogMessageListener(): void {
	if (backlogListenerInstalled) { return; }
	backlogListenerInstalled = true;
	window.addEventListener('message', event => {
		const msg = (event as MessageEvent).data as Record<string, unknown> | null;
		if (msg && (msg.command === 'backlogPreviewResult' || msg.command === 'backlogApplyResult')) {
			handleBacklogResult(msg);
		}
	});
}

/**
 * Handle the host's `backlogPreviewResult` / `backlogApplyResult` messages: render
 * the planned-change preview, or the apply outcome, into the item's card.
 */
export function handleBacklogResult(message: unknown): void {
	const msg = (message ?? {}) as Record<string, unknown>;
	const id = typeof msg.id === 'string' ? msg.id : '';
	const section = document.getElementById(OPTIMIZATION_BACKLOG_SECTION_ID);
	if (!id || !section) { return; }
	if (msg.command === 'backlogPreviewResult') {
		showPreviewResult(section, id, msg);
		return;
	}
	if (msg.command === 'backlogApplyResult') {
		showApplyResult(section, id, msg);
	}
}

function showPreviewResult(section: HTMLElement, id: string, msg: Record<string, unknown>): void {
	if (msg.ok === true && Array.isArray(msg.changes)) {
		renderPreview(section, id, msg.changes as BacklogChangePreview[], Array.isArray(msg.notes) ? msg.notes.map(String) : []);
		return;
	}
	renderNotice(section, id, `<div style="margin-top:6px; font-size:11px; color:var(--error-fg, #f85149);">${escapeHtml(localizeFormat('usage.optimization.previewFailed', String(msg.error ?? '')))}</div>`);
}

function showApplyResult(section: HTMLElement, id: string, msg: Record<string, unknown>): void {
	if (msg.ok !== true) {
		renderNotice(section, id, `<div style="margin-top:6px; font-size:11px; color:var(--error-fg, #f85149);">${escapeHtml(localizeFormat('usage.optimization.applyFailed', String(msg.error ?? '')))}</div>`);
		return;
	}
	const applied = typeof msg.appliedCount === 'number' ? msg.appliedCount : 0;
	const skipped = Array.isArray(msg.skipped) ? msg.skipped.map(String) : [];
	renderNotice(section, id, `<div style="margin-top:6px; font-size:11px; color:var(--text-primary);">${escapeHtml(localizeFormat('usage.optimization.applied', applied))}${skipped.length > 0 ? `<br>${escapeHtml(localizeFormat('usage.optimization.skipped', skipped.join('; ')))}` : ''}</div>`);
	const item = findItemElement(section, id);
	item?.querySelector<HTMLButtonElement>('button.backlog-apply-btn')?.setAttribute('disabled', 'true');
}
