/**
 * Copilot **Dreaming** — the Workspace Health tab section after the two memory sections.
 *
 * Dreaming is GitHub's scheduled background curation of Copilot Memory and repository guidance.
 * This section shows its runs, worst first, and turns them into actions: a run that keeps failing
 * with the same reason, a sign-in that needs SSO authorization, a repository with no runs. It is
 * filled only when the user clicks one of its buttons; the host never checks in the background
 * (see `services/copilotDreamingService.ts`). Kept as its own module because `main.ts` is near the
 * repository's `max-lines` ceiling.
 */
import type { DreamingCheckScope, DreamingInsights, DreamingRepositoryInsight, DreamingRunsInsight, DreamingStatusCode } from '../../../../src/copilotDreams';
import { setHtml } from '../shared/domUtils';
import { escapeHtml, formatAbsoluteDate, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';

export const DREAMING_SECTION_ID = 'section-copilot-dreaming';
const DOCS_URL = 'https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming';
const SCOPES: readonly DreamingCheckScope[] = ['personal', 'workspace', 'all'];
const STATUSES: readonly DreamingStatusCode[] = ['all-failed', 'latest-failed', 'sso', 'no-access', 'not-found', 'unavailable', 'error', 'some-failed', 'no-runs', 'healthy'];
const NOTICES = ['signed-out', 'no-session', 'failed'] as const;

export interface DreamingViewState {
	running?: DreamingCheckScope;
	result?: DreamingInsights | null;
	notice?: (typeof NOTICES)[number];
}

/** Messages this section posts to the extension host. */
export type DreamingMessage =
	| { command: 'checkCopilotDreaming'; scope: DreamingCheckScope }
	| { command: 'loadCopilotDreaming' };

let state: DreamingViewState = {};
let orgFilter = '';
let loadRequested = false;
/**
 * Whether the host has answered `loadCopilotDreaming`. Until then the section stays hidden: only
 * the VS Code extension answers, so the other hosts sharing this bundle never show dead buttons.
 */
let hostAnswered = false;

// ---- Sanitizing: the payload comes from extension storage, which an older build may have written.

const str = (value: unknown, max = 500): string | undefined => (typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined);
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const isScope = (value: unknown): value is DreamingCheckScope => SCOPES.includes(value as DreamingCheckScope);
const GITHUB_PULL = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;
const ORG = /^[A-Za-z0-9-]+$/;

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** Links only ever to a github.com pull request. */
function sanitizePullRequests(raw: unknown): DreamingRunsInsight['pullRequests'] {
	if (!Array.isArray(raw)) { return []; }
	return raw
		.filter((pr): pr is { url: string; number?: unknown; title?: unknown } => !!pr && typeof pr.url === 'string' && GITHUB_PULL.test(pr.url))
		.map(pr => ({ url: pr.url, ...(num(pr.number) ? { number: num(pr.number) } : {}), ...(str(pr.title, 200) ? { title: str(pr.title, 200) } : {}) }));
}

function pickStrings<K extends string>(source: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> {
	const out: Partial<Record<K, string>> = {};
	for (const key of keys) {
		const v = str(source[key]);
		if (v) { out[key] = v; }
	}
	return out;
}

function sanitizeRuns(raw: unknown): DreamingRunsInsight {
	const r = asRecord(raw);
	const counts = asRecord(r.memoryCounts);
	const insight: DreamingRunsInsight = {
		status: STATUSES.includes(r.status as DreamingStatusCode) ? r.status as DreamingStatusCode : 'error',
		runCount: num(r.runCount),
		failedCount: num(r.failedCount),
		failedStreak: num(r.failedStreak),
		types: Array.isArray(r.types) ? r.types.map(t => str(t, 80)).filter((t): t is string => !!t) : [],
		memoryCounts: { added: num(counts.added), updated: num(counts.updated), deleted: num(counts.deleted) },
		pullRequests: sanitizePullRequests(r.pullRequests),
		...pickStrings(r, ['firstRunAt', 'failingSince', 'failureReason', 'message'] as const),
	};
	if (typeof r.cadenceDays === 'number' && Number.isFinite(r.cadenceDays) && r.cadenceDays >= 0) { insight.cadenceDays = r.cadenceDays; }
	if (typeof r.httpStatus === 'number') { insight.httpStatus = r.httpStatus; }
	if (r.lastRun && typeof r.lastRun === 'object') {
		insight.lastRun = pickStrings(asRecord(r.lastRun), ['createdAt', 'executionStatus', 'resultStatus', 'summary', 'nextStep', 'warning'] as const);
	}
	return insight;
}

function sanitizeMemory(raw: unknown): Pick<DreamingInsights, 'memory'> {
	if (!raw || typeof raw !== 'object') { return {}; }
	const memory = asRecord(raw);
	return { memory: {
		...(typeof memory.enabled === 'boolean' ? { enabled: memory.enabled } : {}),
		...(typeof memory.userEnabled === 'boolean' ? { userEnabled: memory.userEnabled } : {}),
		...(typeof memory.httpStatus === 'number' ? { httpStatus: memory.httpStatus } : {}),
	} };
}

function sanitizeRepositories(raw: unknown): DreamingRepositoryInsight[] {
	return (Array.isArray(raw) ? raw : [])
		.filter(repo => repo && typeof repo.slug === 'string' && typeof repo.owner === 'string')
		.map(repo => ({
			...sanitizeRuns(repo),
			slug: repo.slug,
			owner: repo.owner,
			...(typeof repo.ssoOrg === 'string' && ORG.test(repo.ssoOrg) ? { ssoOrg: repo.ssoOrg } : {}),
		}));
}

function sanitizeFailureGroups(raw: unknown): DreamingInsights['failureGroups'] {
	return (Array.isArray(raw) ? raw : [])
		.filter(g => g && typeof g.reason === 'string' && Array.isArray(g.scopes))
		.map(g => ({ reason: g.reason, scopes: g.scopes.filter((s: unknown): s is string => typeof s === 'string'), runCount: num(g.runCount) }));
}

function sanitizeInsights(raw: unknown): DreamingInsights | null {
	const r = asRecord(raw);
	if (typeof r.checkedAt !== 'string' || typeof r.account !== 'string') { return null; }
	const repositories = sanitizeRepositories(r.repositories);
	return {
		checkedAt: r.checkedAt,
		account: r.account,
		scope: isScope(r.scope) ? r.scope : 'personal',
		...sanitizeMemory(r.memory),
		personal: sanitizeRuns(r.personal),
		repoPermission: (['granted', 'declined', 'different-account', 'not-needed'] as const).find(p => p === r.repoPermission) ?? 'not-needed',
		repositories,
		...(r.noRepositories === true ? { noRepositories: true } : {}),
		failureGroups: sanitizeFailureGroups(r.failureGroups),
		organizations: [...new Set(repositories.map(repo => repo.owner))].sort((a, b) => a.localeCompare(b)),
		truncated: r.truncated === true,
	};
}

/** Normalize a `copilotDreaming` host message's state so rendering never throws. */
export function sanitizeDreamingState(raw: unknown): DreamingViewState {
	if (!raw || typeof raw !== 'object') { return {}; }
	const r = raw as Record<string, unknown>;
	const result: DreamingViewState = { result: sanitizeInsights(r.result) };
	if (isScope(r.running)) { result.running = r.running; }
	const notice = NOTICES.find(n => n === r.notice);
	if (notice) { result.notice = notice; }
	return result;
}

// ---- Rendering

const MUTED = 'font-size:12px; color:var(--text-secondary);';
const BUTTON = 'font-size:12px; padding:3px 10px; cursor:pointer; white-space:nowrap;';
const LINK = 'color:var(--link-color, var(--vscode-textLink-foreground));';

function link(url: string, label: string): string {
	return `<a href="${escapeHtml(url)}" style="${LINK}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

function statusIcon(status: DreamingStatusCode): string {
	switch (status) {
		case 'all-failed': case 'latest-failed': return '❌';
		case 'sso': case 'no-access': case 'not-found': case 'unavailable': case 'error': return '🔒';
		case 'some-failed': return '⚠️';
		case 'no-runs': return '💤';
		default: return '✅';
	}
}

function withReason(line: string, reason: string | undefined): string {
	return reason ? localizeFormat('dreaming.withReason', line, reason) : line;
}

type HeadlineInsight = DreamingRunsInsight & { ssoOrg?: string };

const HEADLINES: Record<DreamingStatusCode, (insight: HeadlineInsight, personal: boolean) => string> = {
	'all-failed': i => withReason(i.runCount === 1
		? localizeFormat('dreaming.status.allFailedOne', formatAbsoluteDate(i.firstRunAt ?? ''))
		: localizeFormat('dreaming.status.allFailed', formatNumber(i.runCount), formatAbsoluteDate(i.firstRunAt ?? '')), i.failureReason),
	'latest-failed': i => withReason(localizeFormat('dreaming.status.latestFailed', formatNumber(i.failedStreak), formatNumber(i.runCount), formatAbsoluteDate(i.failingSince ?? '')), i.failureReason),
	'some-failed': i => withReason(localizeFormat('dreaming.status.someFailed', formatNumber(i.failedCount), formatNumber(i.runCount)), i.failureReason),
	healthy: i => localizeFormat(i.runCount === 1 ? 'dreaming.status.healthyOne' : 'dreaming.status.healthy', formatNumber(i.runCount)),
	'no-runs': (_, personal) => localize(personal ? 'dreaming.personal.noRuns' : 'dreaming.status.noRuns'),
	sso: i => localizeFormat('dreaming.status.sso', i.ssoOrg ?? ''),
	'not-found': (_, personal) => localize(personal ? 'dreaming.personal.notFound' : 'dreaming.status.notFound'),
	'no-access': () => localize('dreaming.status.noAccess'),
	unavailable: (_, personal) => localize(personal ? 'dreaming.personal.unavailable' : 'dreaming.status.unavailable'),
	error: i => withReason(i.httpStatus !== undefined
		? localizeFormat('dreaming.status.errorStatus', i.httpStatus)
		: localize('dreaming.status.errorNoResponse'), i.message),
};

/** The one-line status, for example "All 8 runs since Nov 28, 2026 failed: <reason>". */
export function dreamingHeadline(insight: HeadlineInsight, personal = false): string {
	return (HEADLINES[insight.status] ?? HEADLINES.error)(insight, personal);
}

function cadenceText(days: number | undefined): string | undefined {
	if (days === undefined) { return undefined; }
	if (days >= 6 && days <= 8) { return localize('dreaming.cadence.weekly'); }
	if (days >= 0.75 && days <= 1.5) { return localize('dreaming.cadence.daily'); }
	return localizeFormat('dreaming.cadence.days', formatNumber(Math.round(days)));
}

/** Run types, last run, cadence and memory counts, as one muted line. */
function factsText(insight: DreamingRunsInsight): string[] {
	const facts: string[] = [];
	if (insight.types.length > 0) { facts.push(localizeFormat('dreaming.types', insight.types.join(', '))); }
	const last = insight.lastRun;
	if (last?.createdAt) {
		const outcome = [last.executionStatus, last.resultStatus].filter(Boolean).join(' / ');
		facts.push(localizeFormat(outcome ? 'dreaming.lastRunWithStatus' : 'dreaming.lastRun', formatAbsoluteDate(last.createdAt), outcome));
	}
	const cadence = cadenceText(insight.cadenceDays);
	if (cadence) { facts.push(localizeFormat('dreaming.cadence', cadence)); }
	const { added, updated, deleted } = insight.memoryCounts;
	if (added + updated + deleted > 0) { facts.push(localizeFormat('dreaming.memoryCounts', formatNumber(added), formatNumber(updated), formatNumber(deleted))); }
	return facts;
}

/** The latest run's own words: its summary (unless every run failed), next step and warning. */
function lastRunTexts(insight: DreamingRunsInsight): string[] {
	const last = insight.lastRun;
	if (!last) { return []; }
	return [
		insight.status !== 'all-failed' ? last.summary : undefined,
		last.nextStep ? localizeFormat('dreaming.nextStep', last.nextStep) : undefined,
		last.warning ? localizeFormat('dreaming.warning', last.warning) : undefined,
	].filter((line): line is string => !!line);
}

/** Pull request links, and the action an access problem or an idle scope calls for. */
function actionLines(insight: HeadlineInsight, personal: boolean): string[] {
	const lines: string[] = [];
	if (insight.pullRequests.length > 0) {
		const prs = insight.pullRequests.map(pr => link(pr.url, pr.title ? `#${pr.number ?? ''} ${pr.title}` : `#${pr.number ?? ''}`)).join(', ');
		lines.push(`<div style="${MUTED}">${escapeHtml(localize('dreaming.pullRequests'))} ${prs}</div>`);
	}
	// Never the `authorization_request` URL GitHub returns: always the organization's own SSO page.
	if (insight.status === 'sso' && insight.ssoOrg && ORG.test(insight.ssoOrg)) {
		lines.push(`<div class="dreaming-action">${link(`https://github.com/orgs/${insight.ssoOrg}/sso`, localizeFormat('dreaming.action.sso', insight.ssoOrg))}</div>`);
	}
	if (insight.status === 'no-runs') {
		lines.push(`<div class="dreaming-action">${link(DOCS_URL, localize(personal ? 'dreaming.action.docsPersonal' : 'dreaming.action.docs'))}</div>`);
	}
	return lines;
}

/** The detail lines under a scope's headline: types, last run, cadence, memories, pull requests, actions. */
function detailsHtml(insight: HeadlineInsight, personal: boolean): string {
	const facts = factsText(insight);
	return [
		...(facts.length > 0 ? [`<div style="${MUTED}">${facts.map(escapeHtml).join(' · ')}</div>`] : []),
		...lastRunTexts(insight).map(line => `<div style="${MUTED}">${escapeHtml(line)}</div>`),
		...actionLines(insight, personal),
	].join('');
}

function scopeCardHtml(title: string, insight: DreamingRunsInsight & { ssoOrg?: string }, personal: boolean, attrs = ''): string {
	return `<div class="dreaming-scope" data-status="${insight.status}"${attrs} style="margin:6px 0; padding:8px 10px; border:1px solid var(--border-color); border-radius:6px; background:var(--bg-tertiary);">
		<div style="font-size:13px; color:var(--text-primary);"><span aria-hidden="true">${statusIcon(insight.status)}</span> <strong>${escapeHtml(title)}</strong> — <span class="dreaming-headline">${escapeHtml(dreamingHeadline(insight, personal))}</span></div>
		${detailsHtml(insight, personal)}
	</div>`;
}

function memoryLine(result: DreamingInsights): string {
	const memory = result.memory;
	if (!memory || (memory.enabled === undefined && memory.userEnabled === undefined)) { return ''; }
	let key = 'dreaming.memory.on';
	if (memory.enabled === false) { key = 'dreaming.memory.unavailable'; }
	else if (memory.userEnabled === false) { key = 'dreaming.memory.off'; }
	return `<div class="dreaming-memory" style="${MUTED} margin-bottom:6px;">${escapeHtml(localize(key))}</div>`;
}

function failureGroupsHtml(result: DreamingInsights): string {
	if (result.failureGroups.length === 0) { return ''; }
	const items = result.failureGroups.map(group => {
		const names = group.scopes.map(s => (s === '' ? localize('dreaming.personalScope') : s)).join(', ');
		return `<li style="margin:2px 0;"><span style="color:var(--text-primary);">${escapeHtml(group.reason)}</span>
			<div style="${MUTED}">${escapeHtml(localizeFormat('dreaming.failureGroupWhere', formatNumber(group.runCount), names))}</div></li>`;
	}).join('');
	return `<div class="dreaming-failure-groups" style="margin:10px 0 6px;">
		<div style="font-size:13px; font-weight:600; color:var(--text-primary);">${escapeHtml(localize('dreaming.failureGroupsHeading'))}</div>
		<ul style="margin:4px 0 0; padding-left:18px;">${items}</ul>
	</div>`;
}

function repositoryNoteHtml(result: DreamingInsights): string {
	const key = {
		declined: 'dreaming.permission.declined',
		'different-account': 'dreaming.permission.differentAccount',
	}[result.repoPermission as string];
	if (key) { return `<div class="dreaming-repo-note" style="${MUTED} margin-top:8px;">${escapeHtml(localize(key))}</div>`; }
	if (result.noRepositories) { return `<div class="dreaming-repo-note" style="${MUTED} margin-top:8px;">${escapeHtml(localize('dreaming.noWorkspaceRepo'))}</div>`; }
	if (result.scope === 'all' && result.repoPermission === 'granted' && result.repositories.length === 0) {
		return `<div class="dreaming-repo-note" style="${MUTED} margin-top:8px;">${escapeHtml(localize('dreaming.noRepos'))}</div>`;
	}
	return '';
}

function repositoriesHtml(result: DreamingInsights): string {
	if (result.repositories.length === 0) { return ''; }
	const grouped = result.scope === 'all';
	const filter = grouped && result.organizations.length > 1
		? `<label style="${MUTED} display:inline-flex; gap:6px; align-items:center; margin:6px 0;">${escapeHtml(localize('dreaming.orgFilter'))}
			<select id="copilot-dreaming-org-filter">
				<option value="">${escapeHtml(localize('dreaming.orgFilterAll'))}</option>
				${result.organizations.map(org => `<option value="${escapeHtml(org)}"${org === orgFilter ? ' selected' : ''}>${escapeHtml(org)}</option>`).join('')}
			</select></label>`
		: '';
	const visible = result.repositories.filter(repo => !grouped || !orgFilter || repo.owner === orgFilter);
	const card = (repo: DreamingRepositoryInsight) => scopeCardHtml(repo.slug, repo, false, ` data-owner="${escapeHtml(repo.owner)}"`);
	let body: string;
	if (grouped) {
		// Organizations in the order of their worst repository; the list is already worst first.
		const orgs = [...new Set(visible.map(repo => repo.owner))];
		body = orgs.map(org => {
			const repos = visible.filter(repo => repo.owner === org);
			return `<div class="dreaming-org" data-org="${escapeHtml(org)}" style="margin-top:8px;">
				<div style="font-size:12px; font-weight:600; color:var(--text-primary);">${escapeHtml(repos.length === 1 ? localizeFormat('dreaming.orgHeadingOne', org) : localizeFormat('dreaming.orgHeading', org, formatNumber(repos.length)))}</div>
				${repos.map(card).join('')}
			</div>`;
		}).join('');
	} else {
		body = visible.map(card).join('');
	}
	return `<div style="margin-top:10px; font-size:13px; font-weight:600; color:var(--text-primary);">${escapeHtml(localize('dreaming.repositoriesHeading'))}</div>${filter}${body}`;
}

function buttonsHtml(): string {
	const label = (scope: DreamingCheckScope) => localize(state.running === scope ? 'dreaming.button.checking' : `dreaming.button.${scope}`);
	const disabled = state.running ? ' disabled' : '';
	return `<div style="display:flex; gap:8px; flex-wrap:wrap; margin:6px 0;">
		${SCOPES.map(scope => `<button class="dreaming-check-btn" data-scope="${scope}" style="${BUTTON}"${disabled}>${escapeHtml(label(scope))}</button>`).join('')}
	</div>
	<div style="${MUTED} margin-bottom:6px;">${escapeHtml(localize('dreaming.repoConsentHint'))}</div>`;
}

function statusLineHtml(): string {
	const result = state.result;
	const notice = state.notice ? `<div class="dreaming-notice" style="font-size:12px; color:var(--vscode-editorWarning-foreground, #cca700); margin:4px 0;">${escapeHtml(localize(`dreaming.notice.${state.notice}`))}</div>` : '';
	if (!result) { return state.running ? notice : `${notice}<div class="dreaming-never" style="${MUTED}">${escapeHtml(localize('dreaming.neverChecked'))}</div>`; }
	const checkNow = state.running
		? ''
		: ` <button class="dreaming-check-btn dreaming-check-now" data-scope="${result.scope}" style="${BUTTON}">${escapeHtml(localize('dreaming.checkNow'))}</button>`;
	const checked = new Date(result.checkedAt);
	const when = Number.isFinite(checked.getTime()) ? `${formatAbsoluteDate(checked)} ${checked.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '—';
	return `${notice}<div class="dreaming-last-checked" style="${MUTED}">${escapeHtml(localizeFormat('dreaming.lastChecked', when, result.account))}${checkNow}</div>`;
}

function bodyHtml(): string {
	const result = state.result;
	if (!result) { return ''; }
	return `${memoryLine(result)}
		<div style="margin-top:8px; font-size:13px; font-weight:600; color:var(--text-primary);">${escapeHtml(localize('dreaming.personalHeading'))}</div>
		${scopeCardHtml(result.account, result.personal, true, ' data-personal="true"')}
		${failureGroupsHtml(result)}
		${repositoryNoteHtml(result)}
		${repositoriesHtml(result)}
		${result.truncated ? `<div style="${MUTED} margin-top:6px;">${escapeHtml(localize('dreaming.truncated'))}</div>` : ''}`;
}

function innerHtml(): string {
	return `<div class="section-title"><span>🌙</span><span>${escapeHtml(localize('dreaming.sectionTitle'))}</span></div>
		<div class="section-subtitle" style="color:var(--text-primary); opacity:0.75;">${escapeHtml(localize('dreaming.sectionSubtitle'))}</div>
		${buttonsHtml()}
		${statusLineHtml()}
		<div class="dreaming-body">${bodyHtml()}</div>`;
}

/** The section, rendered from the module's current state; hidden until the host answers. */
export function buildCopilotDreamingSectionHtml(): string {
	let inner: string;
	try {
		inner = innerHtml();
	} catch (error) {
		console.error(`[usage-webview] buildCopilotDreamingSectionHtml failed: ${error instanceof Error ? error.message : String(error)}`);
		inner = `<div class="section-title"><span>🌙</span><span>${escapeHtml(localize('dreaming.sectionTitle'))}</span></div>
			<div class="section-subtitle">${escapeHtml(localize('dreaming.renderError'))}</div>`;
	}
	return `<div id="${DREAMING_SECTION_ID}" class="section"${hostAnswered ? '' : ' style="display:none"'}>${inner}</div>`;
}

function rerender(): void {
	const section = document.getElementById(DREAMING_SECTION_ID);
	if (!section) { return; }
	const fresh = buildCopilotDreamingSectionHtml();
	// Keep the wired element: replace only its contents.
	setHtml(section, fresh.slice(fresh.indexOf('>') + 1, fresh.lastIndexOf('</div>')));
	section.style.display = hostAnswered ? '' : 'none';
}

/** Handle a `copilotDreaming` host message. Returns true when it was one. */
export function handleCopilotDreamingMessage(message: { command?: unknown; state?: unknown }): boolean {
	if (message.command !== 'copilotDreaming') { return false; }
	state = sanitizeDreamingState(message.state);
	hostAnswered = true;
	if (orgFilter && !state.result?.organizations.includes(orgFilter)) { orgFilter = ''; }
	rerender();
	return true;
}

/** Map a click inside the section to the host message it should send, or `null`. */
export function dreamingMessageForClick(eventTarget: EventTarget | null): Extract<DreamingMessage, { command: 'checkCopilotDreaming' }> | null {
	const target = eventTarget && typeof (eventTarget as Element).closest === 'function'
		? eventTarget as Element
		: (eventTarget as Node | null)?.parentElement ?? null;
	const button = target?.closest<HTMLButtonElement>('.dreaming-check-btn');
	const scope = button?.getAttribute('data-scope');
	if (!button || button.disabled || !isScope(scope)) { return null; }
	return { command: 'checkCopilotDreaming', scope };
}

/**
 * Wire the section with one delegated listener (skipped when already wired), and ask the host
 * once per webview for the stored result. That request reads extension storage only.
 */
export function wireCopilotDreaming(postMessage: (message: DreamingMessage) => void): void {
	const section = document.getElementById(DREAMING_SECTION_ID);
	if (!section) { return; }
	if (section.dataset.dreamingWired !== 'true') {
		section.dataset.dreamingWired = 'true';
		section.addEventListener('click', event => {
			const message = dreamingMessageForClick(event.target);
			if (!message) { return; }
			// Show it as running right away; the host confirms with its own state.
			state = { ...state, running: message.scope, notice: undefined };
			rerender();
			postMessage(message);
		});
		section.addEventListener('change', event => {
			const select = event.target as HTMLSelectElement | null;
			if (select?.id !== 'copilot-dreaming-org-filter') { return; }
			orgFilter = select.value;
			rerender();
		});
	}
	if (!loadRequested) {
		loadRequested = true;
		postMessage({ command: 'loadCopilotDreaming' });
	}
}

/** For tests: reset the module state. */
export function resetCopilotDreamingForTest(next: DreamingViewState = {}, filter = '', answered = true): void {
	state = next;
	orgFilter = filter;
	loadRequested = false;
	hostAnswered = answered;
}
