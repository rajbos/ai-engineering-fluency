/**
 * Optimization backlog section (Usage Analysis → Insights tab) — the UI slice of #2806.
 *
 * Lists the backlog items the host projected with the shared `toBacklogJson()`
 * (src/optimizationBacklog.ts) and turns the section's buttons into messages:
 * `backlogPreview` asks the host for the dry-run preview (the planned ChangeSet plus
 * `describeChangeSet()` text), `backlogApply` writes for real. Applying always follows
 * the preview: the Apply button first requests the preview, and the confirm button
 * appears inside it once the dry run came back clean. The webview never touches the
 * filesystem — the shared module is imported for types only, so no `fs` reaches this
 * bundle, and the host replies carry a *redacted* change set unless the user opted
 * into prompt content.
 *
 * Kept out of `main.ts`, which is over the repo's max-lines ceiling: main.ts only
 * imports the section builder, the wiring and the message handler.
 */
import type { BacklogItemJson, BacklogJson, BacklogKind, ChangeSet, FileChange } from '../../../../src/optimizationBacklog';
import { setHtml } from '../shared/domUtils';
import { escapeHtml } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';

// Type-only re-exports (erased at compile time — no `fs` from the shared module reaches this bundle).
export type { BacklogItemJson, BacklogJson } from '../../../../src/optimizationBacklog';

export const OPTIMIZATION_BACKLOG_SECTION_ID = 'section-optimization-backlog';

/** Messages this section posts to the host (extension.ts registers both commands). */
export type OptimizationBacklogMessage =
	| { command: 'backlogPreview'; id: string }
	| { command: 'backlogApply'; id: string };

export interface OptimizationBacklogWiring {
	postMessage: (message: OptimizationBacklogMessage) => void;
}

const BACKLOG_KINDS: readonly BacklogKind[] = ['create-skill', 'remove-unused-mcp', 'remove-unused-skill', 'promote-memory'];

const KIND_LABEL_KEYS: Record<BacklogKind, string> = {
	'create-skill': 'usage.optimization.kind.create-skill',
	'remove-unused-mcp': 'usage.optimization.kind.remove-unused-mcp',
	'remove-unused-skill': 'usage.optimization.kind.remove-unused-skill',
	'promote-memory': 'usage.optimization.kind.promote-memory',
};

const BUTTON = 'font-size:11px; padding:3px 10px; border-radius:5px; cursor:pointer; white-space:nowrap;';
const BUTTON_PRIMARY = `${BUTTON} border:1px solid var(--vscode-focusBorder); background:var(--vscode-button-secondaryBackground); color:var(--text-primary);`;
const BUTTON_GHOST = `${BUTTON} border:1px solid transparent; background:var(--bg-tertiary); color:var(--text-primary);`;

// ── Sanitizing the host payload ────────────────────────────────────────────

function sanitizeBacklogItem(raw: unknown): BacklogItemJson | null {
	if (!raw || typeof raw !== 'object') { return null; }
	const o = raw as Record<string, unknown>;
	if (typeof o.id !== 'string' || o.id === '' || typeof o.kind !== 'string' || !BACKLOG_KINDS.includes(o.kind as BacklogKind)) { return null; }
	if (typeof o.title !== 'string' || typeof o.evidence !== 'string') { return null; }
	return { id: o.id, kind: o.kind as BacklogKind, title: o.title, evidence: o.evidence };
}

/**
 * Normalize the `optimizationBacklog` payload to an allowlist of fields, so a stale or
 * hand-crafted payload cannot smuggle extra structure into the section. Null when the
 * payload is not an object with an items array (the section then renders nothing).
 */
export function sanitizeBacklogPayload(raw: unknown): BacklogJson | null {
	if (!raw || typeof raw !== 'object') { return null; }
	const o = raw as Record<string, unknown>;
	if (!Array.isArray(o.items)) { return null; }
	const items = o.items.map(sanitizeBacklogItem).filter((i: BacklogItemJson | null): i is BacklogItemJson => i !== null);
	return { promptsIncluded: o.promptsIncluded === true, items };
}

const CHANGE_ACTIONS: readonly FileChange['action'][] = ['create', 'modify', 'rename'];

function sanitizeFileChange(raw: unknown): FileChange | null {
	if (!raw || typeof raw !== 'object') { return null; }
	const o = raw as Record<string, unknown>;
	if (typeof o.action !== 'string' || !CHANGE_ACTIONS.includes(o.action as FileChange['action'])) { return null; }
	if (typeof o.path !== 'string' || o.path === '') { return null; }
	return {
		action: o.action as FileChange['action'],
		path: o.path,
		...(typeof o.before === 'string' ? { before: o.before } : {}),
		...(typeof o.after === 'string' ? { after: o.after } : {}),
		...(typeof o.renameTo === 'string' ? { renameTo: o.renameTo } : {}),
	};
}

/** Sanitize the ChangeSet of a `backlogPreviewResult` (already redacted by the host unless opted in). */
export function sanitizePreviewChangeSet(raw: unknown): ChangeSet | null {
	if (!raw || typeof raw !== 'object') { return null; }
	const o = raw as Record<string, unknown>;
	if (!Array.isArray(o.changes)) { return null; }
	const changes = o.changes.map(sanitizeFileChange).filter((c: FileChange | null): c is FileChange => c !== null);
	const notes = Array.isArray(o.notes) ? o.notes.filter((n: unknown): n is string => typeof n === 'string') : [];
	return { changes, notes };
}

function sanitizeStringArray(raw: unknown): string[] {
	return Array.isArray(raw) ? raw.filter((v: unknown): v is string => typeof v === 'string') : [];
}

// ── Rendering ──────────────────────────────────────────────────────────────

function kindLabel(kind: BacklogKind): string {
	return localize(KIND_LABEL_KEYS[kind]);
}

function buildItemHtml(item: BacklogItemJson): string {
	const id = escapeHtml(item.id);
	return `
		<div class="backlog-item" data-id="${id}" style="padding:8px 10px; margin-bottom:8px; border:1px solid var(--border-color); border-radius:6px; background:var(--bg-tertiary);">
			<div style="display:flex; align-items:flex-start; gap:8px; flex-wrap:wrap;">
				<span class="backlog-kind" style="flex-shrink:0; font-size:10px; font-weight:700; padding:2px 8px; border-radius:10px; background:rgba(96,165,250,0.15); border:1px solid rgba(96,165,250,0.5); color:var(--text-primary); white-space:nowrap;">${escapeHtml(kindLabel(item.kind))}</span>
				<div style="flex:1; min-width:200px; font-size:12px; font-weight:600; color:var(--text-primary); overflow-wrap:anywhere;">${escapeHtml(item.title)}</div>
				<div style="display:flex; gap:6px; flex-shrink:0;">
					<button type="button" class="backlog-preview-btn" data-id="${id}" title="${escapeHtml(localize('usage.optimization.previewTooltip'))}" style="${BUTTON_GHOST}">${escapeHtml(localize('usage.optimization.preview'))}</button>
					<button type="button" class="backlog-apply-btn" data-id="${id}" title="${escapeHtml(localize('usage.optimization.applyTooltip'))}" style="${BUTTON_PRIMARY}">${escapeHtml(localize('usage.optimization.apply'))}</button>
				</div>
			</div>
			<div style="margin-top:4px; font-size:11px; color:var(--text-secondary); overflow-wrap:anywhere;">${escapeHtml(item.evidence)}</div>
			<details class="backlog-preview-details" style="margin-top:6px;">
				<summary style="font-size:11px; color:var(--text-secondary); cursor:pointer;">${escapeHtml(localize('usage.optimization.plannedChanges'))}</summary>
				<div class="backlog-preview-body" style="margin-top:6px;"></div>
			</details>
			<div class="backlog-status" role="status" aria-live="polite" aria-atomic="true" style="margin-top:6px; font-size:11px; color:var(--text-secondary);"></div>
		</div>`;
}

/**
 * The Optimization section. Renders nothing when there is no workspace payload; an
 * empty backlog gets the same friendly empty state as the CLI.
 */
export function buildOptimizationBacklogSectionHtml(payload: BacklogJson | null | undefined): string {
	if (!payload) { return ''; }
	const body = payload.items.length === 0
		? `<div class="backlog-empty" style="padding:12px; font-size:12px; color:var(--text-secondary); text-align:center; border:1px dashed var(--border-color); border-radius:6px;">${escapeHtml(localize('usage.optimization.empty'))}</div>`
		: payload.items.map(buildItemHtml).join('');
	return `<div class="section" id="${OPTIMIZATION_BACKLOG_SECTION_ID}">
		<div class="section-title"><span>🧰</span><span>${escapeHtml(localize('usage.optimization.title'))}</span></div>
		<div class="section-subtitle">${escapeHtml(localize('usage.optimization.subtitle'))}</div>
		${body}
	</div>`;
}

// ── Interaction ────────────────────────────────────────────────────────────

/** The item whose Apply was clicked: its preview result carries the confirm button. */
let pendingApplyId: string | null = null;

/** Normalize a click's `event.target` to an element (duck-typed, so it works across documents/realms). */
function asElement(eventTarget: EventTarget | null): Element | null {
	if (!eventTarget) { return null; }
	if (typeof (eventTarget as Element).closest === 'function') { return eventTarget as Element; }
	return (eventTarget as Node).parentElement ?? null;
}

/**
 * Attach one delegated click listener to the section, so the buttons keep working
 * across re-renders. Safe to call after every render (same `data-*` guard pattern as
 * the other sections).
 */
export function wireOptimizationBacklog(wiring: OptimizationBacklogWiring): void {
	const section = document.getElementById(OPTIMIZATION_BACKLOG_SECTION_ID);
	if (!section || section.dataset.optimizationBacklogWired === 'true') { return; }
	section.dataset.optimizationBacklogWired = 'true';
	section.addEventListener('click', event => {
		const target = asElement(event.target);
		if (!target) { return; }
		const previewBtn = target.closest<HTMLButtonElement>('button.backlog-preview-btn');
		const applyBtn = target.closest<HTMLButtonElement>('button.backlog-apply-btn');
		const confirmBtn = target.closest<HTMLButtonElement>('button.backlog-confirm-btn');
		const id = (confirmBtn ?? applyBtn ?? previewBtn)?.getAttribute('data-id');
		if (!id) { return; }
		if (confirmBtn) {
			pendingApplyId = null;
			wiring.postMessage({ command: 'backlogApply', id });
		} else if (applyBtn) {
			// Apply always follows the preview: request the dry-run preview first; the
			// confirm button appears inside it once the result arrives.
			pendingApplyId = id;
			wiring.postMessage({ command: 'backlogPreview', id });
		} else {
			pendingApplyId = null;
			wiring.postMessage({ command: 'backlogPreview', id });
		}
	});
}

// ── Host messages ──────────────────────────────────────────────────────────

function itemCard(id: string): HTMLElement | null {
	const section = document.getElementById(OPTIMIZATION_BACKLOG_SECTION_ID);
	if (!section) { return null; }
	return Array.from(section.querySelectorAll<HTMLElement>('.backlog-item'))
		.find(el => el.getAttribute('data-id') === id) ?? null;
}

function previewContainer(card: HTMLElement): { details: HTMLDetailsElement | null; body: HTMLElement | null } {
	const details = card.querySelector<HTMLDetailsElement>('.backlog-preview-details');
	return { details, body: card.querySelector<HTMLElement>('.backlog-preview-body') };
}

function buildErrorHtml(message: Record<string, unknown>): string {
	const reason = message.error === 'not-found'
		? localize('usage.optimization.notFound')
		: localizeFormat('usage.optimization.error', typeof message.error === 'string' ? message.error : '');
	return `<div style="font-size:11px; color:var(--warning-fg, var(--text-primary));">${escapeHtml(reason)}</div>`;
}

function buildDryRunHtml(message: Record<string, unknown>, changeSet: ChangeSet | null): string {
	const dryRun = (message.dryRun && typeof message.dryRun === 'object' ? message.dryRun : {}) as Record<string, unknown>;
	const appliedCount = typeof dryRun.applied === 'number' ? dryRun.applied : changeSet?.changes.length ?? 0;
	const skipped = sanitizeStringArray(dryRun.skipped);
	const skippedHtml = skipped.length > 0
		? `<div style="margin-top:4px; font-size:11px; color:var(--warning-fg, var(--text-primary));">${escapeHtml(localizeFormat('usage.optimization.skippedList', skipped.join('; ')))}</div>`
		: '';
	return `<div style="font-size:11px; color:var(--text-primary);">${escapeHtml(localizeFormat('usage.optimization.dryRunSummary', appliedCount, skipped.length))}</div>${skippedHtml}`;
}

function buildChangeRowsHtml(changes: FileChange[]): string {
	return changes.map(c => {
		const target = c.renameTo ? ` → ${escapeHtml(c.renameTo)}` : '';
		return `<div style="font-size:11px; margin-top:4px;"><span class="backlog-change-action" style="font-weight:700; color:var(--text-primary);">${escapeHtml(c.action)}</span> <code style="overflow-wrap:anywhere;">${escapeHtml(c.path)}${target}</code></div>`;
	}).join('');
}

function buildConfirmHtml(id: string, confirmId: string | null): string {
	if (confirmId !== id) { return ''; }
	return `<div style="margin-top:8px; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
		<span style="font-size:11px; color:var(--text-secondary);">${escapeHtml(localize('usage.optimization.confirmHint'))}</span>
		<button type="button" class="backlog-confirm-btn" data-id="${escapeHtml(id)}" style="${BUTTON_PRIMARY}">${escapeHtml(localize('usage.optimization.confirmApply'))}</button>
	</div>`;
}

function buildPreviewBodyHtml(message: Record<string, unknown>, confirmId: string | null): string {
	const id = typeof message.id === 'string' ? message.id : '';
	if (message.ok !== true) { return buildErrorHtml(message); }
	const changeSet = sanitizePreviewChangeSet(message.changeSet);
	const description = typeof message.description === 'string' ? message.description : '';
	const notes = sanitizeStringArray(message.notes);
	const notesHtml = notes.length > 0
		? `<div style="margin-top:4px; font-size:11px; color:var(--text-secondary);">${notes.map(n => escapeHtml(n)).join('<br>')}</div>`
		: '';
	const redactedNote = message.promptsIncluded === true ? ''
		: `<div style="margin-top:4px; font-size:10px; color:var(--text-secondary);">${escapeHtml(localize('usage.optimization.contentHidden'))}</div>`;
	return `
		${buildDryRunHtml(message, changeSet)}
		${buildChangeRowsHtml(changeSet?.changes ?? [])}
		<pre class="backlog-diff" style="margin-top:6px; padding:8px; font-size:10px; font-family:monospace; white-space:pre-wrap; word-break:break-word; max-height:220px; overflow-y:auto; background:var(--bg-secondary); border:1px solid var(--border-color); border-radius:4px;">${escapeHtml(description)}</pre>
		${notesHtml}
		${redactedNote}
		${buildConfirmHtml(id, confirmId)}`;
}

function renderPreviewResult(message: Record<string, unknown>): void {
	const id = typeof message.id === 'string' ? message.id : '';
	if (!id) { return; }
	const card = itemCard(id);
	if (!card) { return; }
	const { details, body } = previewContainer(card);
	if (body) { setHtml(body, buildPreviewBodyHtml(message, pendingApplyId)); }
	if (details) { details.open = true; }
}

function renderAppliedResult(message: Record<string, unknown>): void {
	const id = typeof message.id === 'string' ? message.id : '';
	if (!id) { return; }
	if (pendingApplyId === id) { pendingApplyId = null; }
	const card = itemCard(id);
	if (!card) { return; }
	const status = card.querySelector<HTMLElement>('.backlog-status');
	const applied = Array.isArray(message.applied) ? message.applied.length : 0;
	const skipped = sanitizeStringArray(message.skipped);
	if (message.ok === true) {
		if (status) { status.textContent = localizeFormat('usage.optimization.applied', applied); }
		// The host refreshes the section right away; until then, do not let a second
		// click re-apply the same item.
		card.querySelectorAll<HTMLButtonElement>('button.backlog-preview-btn, button.backlog-apply-btn').forEach(btn => { btn.disabled = true; });
	} else {
		const reason = message.error === 'not-found'
			? localize('usage.optimization.notFound')
			: localizeFormat('usage.optimization.applyRefused', skipped.length, skipped.join('; '));
		if (status) { status.textContent = reason; }
	}
}

/**
 * Handle the host's replies to this section's messages. Returns true when the message
 * was one of them, so the caller's dispatch can stop.
 */
export function handleOptimizationBacklogMessage(message: Record<string, unknown>): boolean {
	if (message.command === 'backlogPreviewResult') { renderPreviewResult(message); return true; }
	if (message.command === 'backlogApplied') { renderAppliedResult(message); return true; }
	return false;
}
