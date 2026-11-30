/**
 * Work items (prototype) — the layer between "repository" and "session".
 *
 * `workspaceGrouping.ts` answers "which sessions ran in the same repository?". This module
 * answers "which of those sessions were the same piece of work?", across editors, from the
 * hard keys agents already record:
 *
 *   - a pull request or issue number (Claude Code `pr-link` events, GitHub URLs and
 *     `owner/name#123` mentions in titles and prompts, an issue number in a branch name);
 *   - a non-default git branch (Claude Code `gitBranch`, Copilot CLI `sessions.branch`, ...).
 *
 * A branch is weaker evidence than a reference: it only links sessions close in time (see
 * `assignLinkKeys`), and an item joined by branch alone is marked `confidence: 'weak'`.
 *
 * Two sessions that share a key in the same repository are one work item; links are
 * transitive, so a session on branch `fix/2677-backup` joins the one that opened PR #2690
 * when a third session mentions both. Issues and pull requests share one number space on
 * GitHub, so a reference is keyed by `repository#number` whatever its kind.
 *
 * A session that carries more keys than {@link WorkItemOptions.maxKeysPerSession} (a long-lived
 * "review every open PR" session) is a hub: letting it link would glue unrelated work into one
 * item, so it becomes an item of its own, flagged {@link WorkItem.multiTopic}.
 *
 * Pure and editor-neutral: no filesystem, no network. Hosts hand in one
 * {@link SessionWorkSignals} per session. Soft similarity (file overlap, prompt overlap) is
 * deliberately not here yet; sessions without a hard key come back as `ungrouped`.
 */
import { repositoryIdentity } from './workspaceGrouping';

export type WorkRefKind = 'pull-request' | 'issue' | 'unknown';

/** A pull request or issue, identified by repository and number. */
export interface WorkRef {
	/** Normalised `host/owner/name` (see `repositoryIdentity`). */
	repositoryId: string;
	number: number;
	kind: WorkRefKind;
	url?: string;
}

/** What one session tells us about the work it belonged to. */
export interface SessionWorkSignals {
	sessionFile: string;
	/** Friendly editor name, as shown elsewhere (`Claude Code`, `Copilot CLI`, ...). */
	editor: string;
	title?: string;
	/** Git remote or `owner/name` of the session's workspace; normalised by the builder. */
	repository?: string;
	/** Every branch the session was on. Default branches and detached `HEAD` are ignored. */
	branches?: string[];
	refs?: WorkRef[];
	firstInteraction?: string | null;
	lastInteraction?: string | null;
	tokens?: number;
	interactions?: number;
	/**
	 * Optional cost/fluency signals a host can derive per session (the CLI does, from the shared
	 * `calculateEstimatedCost()` and the session's correction counts). Absent when the host has
	 * none; items sum the sessions' values only when at least one session carries them.
	 */
	costUsd?: number;
	/** Exact Copilot AI credits billed for the session (nano-AIU / 1e9), when recorded. */
	copilotCredits?: number;
	/** Detected correction moments in the session (src/correctionDetection.ts counts). */
	corrections?: number;
}

export type WorkItemEvidence = 'pull-request' | 'issue' | 'reference' | 'branch';
export type WorkItemStatus = 'active' | 'recent' | 'stale';

export interface WorkItemSession {
	sessionFile: string;
	editor: string;
	title?: string;
	lastInteraction?: string | null;
	tokens: number;
	costUsd?: number;
	copilotCredits?: number;
	corrections?: number;
}

export interface WorkItem {
	/** Stable for a given set of keys: the smallest key of the group. */
	id: string;
	repositoryId?: string;
	title: string;
	/** Why these sessions are one item, strongest first. Empty for a multi-topic hub. */
	evidence: WorkItemEvidence[];
	/**
	 * `weak` when several sessions are joined by nothing but a shared branch in a time window:
	 * probably one piece of work, but a parked checkout looks the same. A pull request, issue
	 * or reference link, or a single session, is `strong`.
	 */
	confidence: 'strong' | 'weak';
	refs: WorkRef[];
	branches: string[];
	/** Distinct editors, most sessions first. */
	editors: string[];
	sessions: WorkItemSession[];
	tokens: number;
	interactions: number;
	firstInteraction: string | null;
	lastInteraction: string | null;
	status: WorkItemStatus;
	/** Sums over the sessions that carry the field; absent when none do. */
	costUsd?: number;
	copilotCredits?: number;
	corrections?: number;
	/** A single session that touched too many branches / references to be attributed to one. */
	multiTopic?: true;
}

export interface WorkItemReport {
	/** Most recently active first. */
	items: WorkItem[];
	/** Sessions with no hard key; candidates for soft similarity later. */
	ungrouped: WorkItemSession[];
}

export interface WorkItemOptions {
	now?: Date;
	/** Sessions with more distinct keys than this do not link others. Default 3. */
	maxKeysPerSession?: number;
	/**
	 * Sessions on the same branch link only when they start within this many days of the first
	 * session of their run. Default 7. Pull request and issue links have no time limit.
	 */
	branchWindowDays?: number;
	/** Last activity within this many hours is `active`. Default 2. */
	activeHours?: number;
	/** Last activity within this many days is `recent`, otherwise `stale`. Default 7. */
	recentDays?: number;
}

const DEFAULT_MAX_KEYS = 3;
const DEFAULT_BRANCH_WINDOW_DAYS = 7;
const DEFAULT_ACTIVE_HOURS = 2;
const DEFAULT_RECENT_DAYS = 7;
const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'development', 'trunk', 'head']);

// ── Extraction ────────────────────────────────────────────────────────────────

/** True for a branch that names a piece of work (not `main`, not a detached `HEAD`). */
export function isWorkBranch(branch: string | null | undefined): branch is string {
	const trimmed = branch?.trim();
	return !!trimmed && !DEFAULT_BRANCHES.has(trimmed.toLowerCase());
}

/**
 * Issue number hidden in a branch name: `fix/2677-backup-eperm`, `issue-123`, `gh_42_retry`.
 * A bare number must open a path segment and be followed by `-`/`_`; anywhere else it needs a
 * keyword, so a worktree hash (`session-grouping-041988`) is never read as an issue.
 */
export function issueNumberFromBranch(branch: string): number | undefined {
	const keyword = /(?:^|[/_-])(?:issues?|gh|bug|fix)[/_-]?(\d{1,6})(?=$|[/_-])/i.exec(branch);
	const leading = /(?:^|\/)(\d{2,6})[-_]/.exec(branch);
	const digits = keyword?.[1] ?? leading?.[1];
	const value = digits ? Number(digits) : 0;
	return value > 0 ? value : undefined;
}

const GITHUB_URL = /https?:\/\/([a-z0-9.-]+)\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d{1,7})/gi;
const QUALIFIED_REF = /(?<![\w/.-])([\w.-]+)\/([\w.-]+)#(\d{1,7})(?!\w)/g;
const BARE_REF = /(?<![\w&#/])#(\d{1,7})(?![\w#])/g;

/**
 * Pull request / issue references in free text: GitHub-style URLs and `owner/name#123`.
 * Bare `#123` is only read when `defaultRepository` is given (the session's own repository),
 * and should only be used on text the user wrote, such as a title or first prompt: tool output
 * is full of `#1`-style noise.
 */
export function extractWorkRefsFromText(text: string, defaultRepository?: string): WorkRef[] {
	const refs: WorkRef[] = [];
	for (const m of text.matchAll(GITHUB_URL)) {
		const repositoryId = repositoryIdentity(`https://${m[1]}/${m[2]}/${m[3]}`);
		if (repositoryId) {
			refs.push({ repositoryId, number: Number(m[5]), kind: m[4].toLowerCase() === 'pull' ? 'pull-request' : 'issue', url: m[0] });
		}
	}
	for (const m of text.matchAll(QUALIFIED_REF)) {
		const repositoryId = repositoryIdentity(`${m[1]}/${m[2]}`);
		if (repositoryId) { refs.push({ repositoryId, number: Number(m[3]), kind: 'unknown' }); }
	}
	const ownRepository = repositoryIdentity(defaultRepository);
	if (ownRepository) {
		for (const m of text.matchAll(BARE_REF)) {
			refs.push({ repositoryId: ownRepository, number: Number(m[1]), kind: 'unknown' });
		}
	}
	return mergeWorkRefs(refs);
}

/** De-duplicate by `repository#number`, keeping a known kind (and its URL) over `unknown`. */
export function mergeWorkRefs(refs: Iterable<WorkRef>): WorkRef[] {
	const byKey = new Map<string, WorkRef>();
	for (const ref of refs) {
		if (!(ref.number > 0)) { continue; }
		const key = refKey(ref);
		const current = byKey.get(key);
		if (!current || (current.kind === 'unknown' && ref.kind !== 'unknown')) {
			byKey.set(key, { ...ref, ...(ref.url ?? current?.url ? { url: ref.url ?? current?.url } : {}) });
		}
	}
	return [...byKey.values()].sort((a, b) => refKey(a).localeCompare(refKey(b), 'en', { numeric: true }));
}

/**
 * Branches and pull-request links of one Claude Code session log (JSONL lines).
 * Reads the `gitBranch` field every conversation line carries and the `pr-link` events
 * (`prNumber`, `prUrl`, `prRepository`) Claude Code writes when a session opens a PR.
 */
export function scanClaudeCodeWorkSignals(lines: Iterable<string>): { branches: string[]; refs: WorkRef[]; cwd?: string } {
	const events: Array<Record<string, unknown>> = [];
	for (const line of lines) {
		if (!line.includes('"gitBranch"') && !line.includes('"pr-link"')) { continue; }
		const event = parseJsonObject(line);
		if (event) { events.push(event); }
	}
	return workSignalsFromClaudeCodeEvents(events);
}

/** The same, for a session whose events are already parsed (the Claude Code adapter). */
export function workSignalsFromClaudeCodeEvents(events: Iterable<unknown>): { branches: string[]; refs: WorkRef[]; cwd?: string } {
	const branches = new Set<string>();
	const refs: WorkRef[] = [];
	let cwd: string | undefined;
	for (const raw of events) {
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { continue; }
		const event = raw as Record<string, unknown>;
		if (isWorkBranch(stringField(event, 'gitBranch'))) { branches.add(String(event['gitBranch']).trim()); }
		cwd ??= stringField(event, 'cwd');
		const ref = event['type'] === 'pr-link' ? claudePrLinkRef(event) : undefined;
		if (ref) { refs.push(ref); }
	}
	return { branches: [...branches], refs: mergeWorkRefs(refs), ...(cwd ? { cwd } : {}) };
}

function claudePrLinkRef(event: Record<string, unknown>): WorkRef | undefined {
	const repositoryId = repositoryIdentity(stringField(event, 'prRepository'));
	const number = Number(event['prNumber']);
	if (!repositoryId || !Number.isInteger(number) || number <= 0) { return undefined; }
	const url = stringField(event, 'prUrl');
	return { repositoryId, number, kind: 'pull-request', ...(url ? { url } : {}) };
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
	} catch {
		return undefined;
	}
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// ── Grouping ──────────────────────────────────────────────────────────────────

function refKey(ref: WorkRef): string {
	return `${ref.repositoryId}#${ref.number}`;
}

interface Prepared {
	signals: SessionWorkSignals;
	repositoryId?: string;
	branches: string[];
	refs: WorkRef[];
	refKeys: string[];
	branchKeys: string[];
	/** Every key the session carries; its count decides whether the session is a hub. */
	keys: string[];
	/** The keys that actually link: references as-is, branches narrowed to a time run. */
	linkKeys: string[];
}

/** Normalise one session: its repository identity, work branches, references and link keys. */
function prepare(signals: SessionWorkSignals): Prepared {
	const repositoryId = repositoryIdentity(signals.repository);
	const branches = [...new Set((signals.branches ?? []).filter(isWorkBranch).map(b => b.trim()))].sort();
	const branchRefs: WorkRef[] = repositoryId
		? branches.flatMap(b => {
			const number = issueNumberFromBranch(b);
			return number ? [{ repositoryId, number, kind: 'unknown' as const }] : [];
		})
		: [];
	const refs = mergeWorkRefs([...(signals.refs ?? []), ...branchRefs]);
	// A branch only identifies work inside a known repository: `fix-tests` exists in many.
	const branchKeys = repositoryId ? branches.map(b => `branch:${repositoryId}|${b}`) : [];
	const refKeys = refs.map(r => `ref:${refKey(r)}`);
	return { signals, repositoryId, branches, refs, refKeys, branchKeys, keys: [...refKeys, ...branchKeys].sort(), linkKeys: [] };
}

/** When a session happened, for placing it in a branch run: its start, else its last activity. */
function sessionTime(signals: SessionWorkSignals): number {
	return Date.parse(signals.firstInteraction ?? signals.lastInteraction ?? '');
}

/**
 * Turn each branch key into run keys (`<branch key>@<run start day>`), so being on the same
 * branch only links sessions that are close in time. A checkout can sit on a stale branch for
 * months while unrelated work happens in it; a pull request or issue is the same work whenever
 * it is touched, a branch is not. A run is anchored at its first session and holds every
 * session starting within `windowDays` of it (anchored, not chained, so steady daily use of a
 * parked branch still breaks into runs). A session with no usable timestamp links to nothing
 * by branch.
 */
function assignLinkKeys(sessions: Prepared[], windowDays: number): void {
	const byBranch = new Map<string, Prepared[]>();
	for (const p of sessions) {
		p.linkKeys = [...p.refKeys];
		for (const key of p.branchKeys) { byBranch.set(key, [...(byBranch.get(key) ?? []), p]); }
	}
	const windowMs = windowDays * 86_400_000;
	for (const [key, onBranch] of byBranch) {
		let runStart = NaN;
		const dated = onBranch.filter(p => !Number.isNaN(sessionTime(p.signals)));
		for (const p of onBranch) {
			if (!dated.includes(p)) { p.linkKeys.push(`${key}@undated:${p.signals.sessionFile}`); }
		}
		for (const p of dated.sort((a, b) => sessionTime(a.signals) - sessionTime(b.signals))) {
			const time = sessionTime(p.signals);
			if (Number.isNaN(runStart) || time - runStart > windowMs) { runStart = time; }
			p.linkKeys.push(`${key}@${new Date(runStart).toISOString().slice(0, 10)}`);
		}
	}
	for (const p of sessions) { p.linkKeys.sort(); }
}

class UnionFind {
	private readonly parent: number[];
	constructor(size: number) { this.parent = Array.from({ length: size }, (_, i) => i); }
	find(i: number): number {
		while (this.parent[i] !== i) {
			this.parent[i] = this.parent[this.parent[i]];
			i = this.parent[i];
		}
		return i;
	}
	union(a: number, b: number): void {
		const ra = this.find(a);
		const rb = this.find(b);
		if (ra !== rb) { this.parent[Math.max(ra, rb)] = Math.min(ra, rb); }
	}
}

/** Group sessions into work items by shared pull request, issue or branch. */
export function buildWorkItems(sessions: SessionWorkSignals[], options: WorkItemOptions = {}): WorkItemReport {
	const maxKeys = options.maxKeysPerSession ?? DEFAULT_MAX_KEYS;
	// Sorted by file so the result depends only on the set of sessions, not their order.
	const prepared = [...sessions].sort((a, b) => a.sessionFile.localeCompare(b.sessionFile)).map(prepare);
	const linkable = prepared.filter(p => p.keys.length > 0 && p.keys.length <= maxKeys);
	const hubs = prepared.filter(p => p.keys.length > maxKeys);
	const ungrouped = prepared.filter(p => p.keys.length === 0).map(p => toItemSession(p.signals));

	assignLinkKeys([...linkable, ...hubs], options.branchWindowDays ?? DEFAULT_BRANCH_WINDOW_DAYS);
	const uf = new UnionFind(linkable.length);
	const firstWithKey = new Map<string, number>();
	linkable.forEach((p, i) => {
		for (const key of p.linkKeys) {
			const seen = firstWithKey.get(key);
			if (seen === undefined) { firstWithKey.set(key, i); } else { uf.union(seen, i); }
		}
	});
	const members = new Map<number, Prepared[]>();
	linkable.forEach((p, i) => {
		const root = uf.find(i);
		members.set(root, [...(members.get(root) ?? []), p]);
	});

	const items = [
		...[...members.values()].map(group => toWorkItem(group, options, false)),
		...hubs.map(hub => toWorkItem([hub], options, true)),
	].sort(compareItems);
	return { items, ungrouped: ungrouped.sort(compareSessions) };
}

function toItemSession(s: SessionWorkSignals): WorkItemSession {
	return {
		sessionFile: s.sessionFile,
		editor: s.editor,
		...(s.title ? { title: s.title } : {}),
		lastInteraction: s.lastInteraction ?? null,
		tokens: s.tokens ?? 0,
		...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
		...(s.copilotCredits !== undefined ? { copilotCredits: s.copilotCredits } : {}),
		...(s.corrections !== undefined ? { corrections: s.corrections } : {}),
	};
}

/** The item-level sums of the optional per-session signals, present only when a session carried them. */
function summedSignals(sessions: WorkItemSession[]): Pick<WorkItem, 'costUsd' | 'copilotCredits' | 'corrections'> {
	const sums: Pick<WorkItem, 'costUsd' | 'copilotCredits' | 'corrections'> = {};
	for (const field of ['costUsd', 'copilotCredits', 'corrections'] as const) {
		let sum: number | undefined;
		for (const s of sessions) {
			const value = s[field];
			if (value !== undefined) { sum = (sum ?? 0) + value; }
		}
		if (sum !== undefined) { sums[field] = sum; }
	}
	return sums;
}

function compareSessions(a: WorkItemSession, b: WorkItemSession): number {
	return (b.lastInteraction ?? '').localeCompare(a.lastInteraction ?? '') || a.sessionFile.localeCompare(b.sessionFile);
}

function compareItems(a: WorkItem, b: WorkItem): number {
	return (b.lastInteraction ?? '').localeCompare(a.lastInteraction ?? '') || a.id.localeCompare(b.id);
}

function toWorkItem(group: Prepared[], options: WorkItemOptions, multiTopic: boolean): WorkItem {
	const refs = mergeWorkRefs(group.flatMap(p => p.refs));
	const branches = [...new Set(group.flatMap(p => p.branches))].sort();
	const sessions = group.map(p => toItemSession(p.signals)).sort(compareSessions);
	const firsts = group.map(p => p.signals.firstInteraction).filter((v): v is string => !!v).sort();
	const lastInteraction = sessions[0]?.lastInteraction ?? null;
	const repositoryId = group.find(p => p.repositoryId)?.repositoryId ?? refs[0]?.repositoryId;
	const evidence = multiTopic ? [] : itemEvidence(group);
	return {
		id: multiTopic ? `session:${group[0].signals.sessionFile}` : group.flatMap(p => p.linkKeys).sort()[0],
		...(repositoryId ? { repositoryId } : {}),
		title: itemTitle(sessions, refs, branches),
		evidence,
		confidence: evidence.some(e => e !== 'branch') || group.length === 1 ? 'strong' : 'weak',
		refs,
		branches,
		editors: editorsByUse(sessions),
		sessions,
		tokens: sessions.reduce((sum, s) => sum + s.tokens, 0),
		interactions: group.reduce((sum, p) => sum + (p.signals.interactions ?? 0), 0),
		firstInteraction: firsts[0] ?? null,
		lastInteraction,
		status: itemStatus(lastInteraction, options),
		...summedSignals(sessions),
		...(multiTopic ? { multiTopic: true as const } : {}),
	};
}

/** The most recent session title; else the pull request / issue; else the branch. */
function itemTitle(sessions: WorkItemSession[], refs: WorkRef[], branches: string[]): string {
	const titled = sessions.find(s => s.title)?.title;
	if (titled) { return titled; }
	const ref = refs.find(r => r.kind === 'pull-request') ?? refs[0];
	if (ref) { return `${ref.kind === 'pull-request' ? 'PR ' : ''}#${ref.number}`; }
	return branches[0] ?? sessions[0]?.sessionFile ?? '';
}

/** Which kinds of key actually joined this group (shared by 2+ sessions), or the lone session's own. */
function itemEvidence(group: Prepared[]): WorkItemEvidence[] {
	const counts = new Map<string, number>();
	for (const p of group) {
		for (const key of p.linkKeys) { counts.set(key, (counts.get(key) ?? 0) + 1); }
	}
	const kinds = new Map<string, WorkRefKind>(mergeWorkRefs(group.flatMap(p => p.refs)).map(r => [`ref:${refKey(r)}`, r.kind]));
	const found = new Set<WorkItemEvidence>();
	for (const [key, count] of counts) {
		if (group.length > 1 && count < 2) { continue; }
		const kind = kinds.get(key);
		found.add(key.startsWith('branch:') ? 'branch' : kind === 'unknown' || !kind ? 'reference' : kind);
	}
	const order: WorkItemEvidence[] = ['pull-request', 'issue', 'reference', 'branch'];
	return order.filter(e => found.has(e));
}

function editorsByUse(sessions: WorkItemSession[]): string[] {
	const counts = new Map<string, number>();
	for (const s of sessions) { counts.set(s.editor, (counts.get(s.editor) ?? 0) + 1); }
	return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([editor]) => editor);
}

function itemStatus(lastInteraction: string | null, options: WorkItemOptions): WorkItemStatus {
	const last = lastInteraction ? Date.parse(lastInteraction) : NaN;
	if (Number.isNaN(last)) { return 'stale'; }
	const ageHours = ((options.now ?? new Date()).getTime() - last) / 3_600_000;
	if (ageHours <= (options.activeHours ?? DEFAULT_ACTIVE_HOURS)) { return 'active'; }
	return ageHours <= (options.recentDays ?? DEFAULT_RECENT_DAYS) * 24 ? 'recent' : 'stale';
}
