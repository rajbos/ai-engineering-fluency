/**
 * Cross-session search queries (issue #2808) over the index built by
 * sessionSearchIndex.ts: text (bare terms + "quoted phrases") plus filters
 * (editor, repo, since, role), returning ranked hits with snippets.
 *
 * Ranking = term frequency × inverse document frequency per matched term, a bonus
 * for exact phrase matches, and a recency boost that decays with a 30-day half-life
 * — no external services, purely local and deterministic. Results are message-level
 * hits sorted by score (ties: newest first); hosts can group them by session.
 */
import {
	indexStats,
	tokenizeForIndex,
	type IndexedMessage,
	type IndexedSession,
	type SearchIndex,
	type SearchMessageRole,
} from './sessionSearchIndex';

export const DEFAULT_SEARCH_LIMIT = 50;

/** Recency component of the score: max boost for a message from today, halving every 30 days. */
const RECENCY_WEIGHT = 2;
const RECENCY_HALF_LIFE_DAYS = 30;

/** Score bonus for a message containing the exact quoted phrase. */
const PHRASE_BONUS = 5;

const SNIPPET_WIDTH = 160;
const MS_PER_DAY = 86_400_000;

export interface SessionSearchQuery {
	/** Search text. Bare words are OR-matched as whole tokens; "quoted" text must appear verbatim. */
	text: string;
	/** Editor filter: matches the adapter id ('claudecode') or (a substring of) the display name ('Claude Code'). */
	editor?: string;
	/** Repository/workspace filter: case-insensitive substring of the session's repository or workspace path. */
	repo?: string;
	/** Only messages at/after this time: '24h', '30d', '4w', a YYYY-MM-DD / ISO date, epoch ms, or a Date. */
	since?: string | number | Date;
	/** Only messages of this role. */
	role?: SearchMessageRole;
	/** Maximum number of hits returned (default DEFAULT_SEARCH_LIMIT). */
	limit?: number;
	/** Clock override for tests. */
	now?: Date;
}

export interface SearchHit {
	sessionFile: string;
	editor: string;
	editorId: string;
	repository?: string;
	workspacePath?: string;
	title?: string;
	lastInteraction: string | null;
	messageIndex: number;
	turnNumber: number;
	role: SearchMessageRole;
	timestamp: string | null;
	model: string | null;
	score: number;
	matchedTerms: string[];
	snippet: string;
}

export interface SessionSearchResponse {
	query: {
		text: string;
		editor?: string;
		repo?: string;
		since?: string;
		role?: SearchMessageRole;
		limit: number;
	};
	hits: SearchHit[];
	/** Messages matching the text (before the limit), across all filtered sessions. */
	totalMatchingMessages: number;
	sessionsMatched: number;
	indexStats: { sessions: number; messages: number; terms: number };
}

export interface ParsedQuery {
	terms: string[];
	phrases: string[];
}

/** Split query text into bare terms and "quoted phrases" (lowercased). */
export function parseQueryText(text: string): ParsedQuery {
	const phrases: string[] = [];
	const rest = text.replace(/"([^"]*)"/g, (_match, phrase: string) => {
		const trimmed = phrase.trim();
		if (trimmed) { phrases.push(trimmed.toLowerCase()); }
		return ' ';
	});
	return { terms: tokenizeForIndex(rest), phrases };
}

const RELATIVE_SINCE_PATTERN = /^(\d+)\s*([hdw])$/i;
const UNIT_MS: Record<string, number> = {
	h: 3_600_000,
	d: MS_PER_DAY,
	w: 7 * MS_PER_DAY,
};

/**
 * Parse a --since value into a Date. Accepts '24h' / '30d' / '4w' (relative to `now`),
 * YYYY-MM-DD and other ISO date strings, epoch milliseconds, or a Date. Returns null
 * for absent or unparseable values (callers decide whether that is an error).
 */
export function parseSinceValue(since: string | number | Date | undefined | null, now: Date = new Date()): Date | null {
	if (since === undefined || since === null || since === '') { return null; }
	if (since instanceof Date) { return Number.isNaN(since.getTime()) ? null : since; }
	if (typeof since === 'number') { return Number.isFinite(since) ? new Date(since) : null; }
	const trimmed = since.trim();
	const relative = RELATIVE_SINCE_PATTERN.exec(trimmed);
	if (relative) {
		const unit = relative[2].toLowerCase();
		return new Date(now.getTime() - Number(relative[1]) * UNIT_MS[unit]);
	}
	const parsed = Date.parse(trimmed);
	return Number.isNaN(parsed) ? null : new Date(parsed);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Index of the first whole-token occurrence of `term` in `lowered`, or -1. */
function findTermIndex(lowered: string, term: string): number {
	const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(term)}([^\\p{L}\\p{N}]|$)`, 'iu');
	const match = pattern.exec(lowered);
	return match ? match.index + match[1].length : -1;
}

function elide(text: string, start: number, width: number): string {
	const end = Math.min(text.length, start + width);
	const prefix = start > 0 ? '…' : '';
	const suffix = end < text.length ? '…' : '';
	return prefix + text.slice(start, end).trim() + suffix;
}

/**
 * A short excerpt of `text` centered on the earliest match of any phrase or term.
 * Whitespace is collapsed and cut ends are elided with '…'.
 */
export function makeSnippet(text: string, terms: readonly string[], phrases: readonly string[] = [], width: number = SNIPPET_WIDTH): string {
	const collapsed = text.replace(/\s+/g, ' ');
	const lowered = collapsed.toLowerCase();
	let at = -1;
	for (const phrase of phrases) {
		const index = lowered.indexOf(phrase);
		if (index >= 0 && (at < 0 || index < at)) { at = index; }
	}
	if (at < 0) {
		for (const term of terms) {
			const index = findTermIndex(lowered, term);
			if (index >= 0 && (at < 0 || index < at)) { at = index; }
		}
	}
	if (at < 0) { return elide(collapsed, 0, width); }
	return elide(collapsed, Math.max(0, at - Math.floor(width / 3)), width);
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function passesEditorFilter(session: IndexedSession, editor: string): boolean {
	const needle = editor.toLowerCase();
	return session.editorId === needle
		|| session.editor.toLowerCase() === needle
		|| session.editor.toLowerCase().includes(needle);
}

function passesRepoFilter(session: IndexedSession, repo: string): boolean {
	const needle = repo.toLowerCase();
	return (session.repository ?? '').toLowerCase().includes(needle)
		|| (session.workspacePath ?? '').toLowerCase().includes(needle);
}

function messageTime(message: IndexedMessage, session: IndexedSession): number | null {
	const raw = message.timestamp ?? session.lastInteraction;
	if (!raw) { return null; }
	const time = Date.parse(raw);
	return Number.isNaN(time) ? null : time;
}

function passesSinceFilter(message: IndexedMessage, session: IndexedSession, since: Date): boolean {
	const time = messageTime(message, session);
	// A message with no usable timestamp never passes a --since filter.
	return time !== null && time >= since.getTime();
}

function recencyBoost(message: IndexedMessage, session: IndexedSession, now: Date): number {
	const time = messageTime(message, session);
	if (time === null) { return 0; }
	const ageDays = Math.max(0, (now.getTime() - time) / MS_PER_DAY);
	return RECENCY_WEIGHT * Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface Candidate {
	session: IndexedSession;
	message: IndexedMessage;
	messageIndex: number;
	score: number;
	matched: Set<string>;
}

/** Everything a query's filters and the posting's liveness decide, checked before scoring. */
interface QueryContext {
	index: SearchIndex;
	query: SessionSearchQuery;
	since: Date | null;
	candidates: Map<string, Candidate>;
}

function isLivePosting(index: SearchIndex, posting: readonly number[]): boolean {
	const session = index.sessions[posting[0]];
	return session !== undefined && session.epoch === posting[3];
}

/** Fetch (or create) the candidate for one posting, or undefined when a filter rejects it. */
function ensureCandidate(ctx: QueryContext, ordinal: number, messageIndex: number, matchedTerm?: string): Candidate | undefined {
	const session = ctx.index.sessions[ordinal];
	if (!session) { return undefined; }
	if (ctx.query.editor && !passesEditorFilter(session, ctx.query.editor)) { return undefined; }
	if (ctx.query.repo && !passesRepoFilter(session, ctx.query.repo)) { return undefined; }
	const message = session.messages[messageIndex];
	if (!message) { return undefined; }
	if (ctx.query.role && message.role !== ctx.query.role) { return undefined; }
	if (ctx.since && !passesSinceFilter(message, session, ctx.since)) { return undefined; }
	const key = `${ordinal}:${messageIndex}`;
	let candidate = ctx.candidates.get(key);
	if (!candidate) {
		candidate = { session, message, messageIndex, score: 0, matched: new Set() };
		ctx.candidates.set(key, candidate);
	}
	if (matchedTerm) { candidate.matched.add(matchedTerm); }
	return candidate;
}

/** Bare terms: OR-matched, each scored by tf-idf. */
function scoreTerms(ctx: QueryContext, terms: readonly string[], totalMessages: number): void {
	for (const term of terms) {
		const postings = ctx.index.terms[term];
		if (!postings || postings.length === 0) { continue; }
		const idf = Math.log(1 + totalMessages / (1 + postings.length));
		for (const posting of postings) {
			if (!isLivePosting(ctx.index, posting)) { continue; }
			const candidate = ensureCandidate(ctx, posting[0], posting[1], term);
			if (candidate) { candidate.score += posting[2] * idf; }
		}
	}
}

/** One posting of a phrase's seed term: bonus when the message contains the phrase verbatim. */
function scorePhrasePosting(ctx: QueryContext, phrase: string, posting: readonly number[]): void {
	if (!isLivePosting(ctx.index, posting)) { return; }
	const session = ctx.index.sessions[posting[0]];
	const message = session?.messages[posting[1]];
	if (!session || !message) { return; }
	if (!message.text.toLowerCase().includes(phrase)) { return; }
	const candidate = ensureCandidate(ctx, posting[0], posting[1]);
	if (candidate) { candidate.score += PHRASE_BONUS; }
}

/** Quoted phrases: exact substring match on messages seeded from the phrase's first token. */
function scorePhrases(ctx: QueryContext, phrases: readonly string[]): void {
	for (const phrase of phrases) {
		const phraseTerms = tokenizeForIndex(phrase);
		if (phraseTerms.length === 0) { continue; }
		for (const posting of ctx.index.terms[phraseTerms[0]] ?? []) {
			scorePhrasePosting(ctx, phrase, posting);
		}
	}
}

function responseQuery(query: SessionSearchQuery, limit: number, since: Date | null): SessionSearchResponse['query'] {
	return {
		text: query.text,
		...(query.editor ? { editor: query.editor } : {}),
		...(query.repo ? { repo: query.repo } : {}),
		...(since ? { since: since.toISOString() } : {}),
		...(query.role ? { role: query.role } : {}),
		limit,
	};
}

function toHit(candidate: Candidate, phrases: readonly string[]): SearchHit {
	const { session, message, messageIndex } = candidate;
	return {
		sessionFile: session.file,
		editor: session.editor,
		editorId: session.editorId,
		...(session.repository ? { repository: session.repository } : {}),
		...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
		...(session.title ? { title: session.title } : {}),
		lastInteraction: session.lastInteraction,
		messageIndex,
		turnNumber: message.turnNumber,
		role: message.role,
		timestamp: message.timestamp,
		model: message.model,
		score: Math.round(candidate.score * 1000) / 1000,
		matchedTerms: [...candidate.matched].sort(),
		snippet: makeSnippet(message.text, [...candidate.matched], phrases),
	};
}

/** Score desc, then newest first, then file path — a total, deterministic order. */
function compareCandidates(a: Candidate, b: Candidate): number {
	if (a.score !== b.score) { return b.score - a.score; }
	const timeDiff = (messageTime(b.message, b.session) ?? 0) - (messageTime(a.message, a.session) ?? 0);
	if (timeDiff !== 0) { return timeDiff; }
	return a.session.file.localeCompare(b.session.file);
}

/**
 * Run a query over the index. Pure and synchronous — the index is already in memory.
 * An empty/whitespace query (or one that tokenizes to nothing) returns no hits.
 */
export function searchIndex(index: SearchIndex, query: SessionSearchQuery): SessionSearchResponse {
	const now = query.now ?? new Date();
	const limit = Math.max(1, Math.floor(query.limit ?? DEFAULT_SEARCH_LIMIT));
	const since = parseSinceValue(query.since, now);
	const { terms, phrases } = parseQueryText(query.text);
	if (terms.length === 0 && phrases.length === 0) {
		return { query: responseQuery(query, limit, since), hits: [], totalMatchingMessages: 0, sessionsMatched: 0, indexStats: indexStats(index) };
	}

	const ctx: QueryContext = { index, query, since, candidates: new Map() };
	scoreTerms(ctx, terms, indexStats(index).messages);
	scorePhrases(ctx, phrases);
	for (const candidate of ctx.candidates.values()) {
		candidate.score += recencyBoost(candidate.message, candidate.session, now);
	}
	const sorted = [...ctx.candidates.values()].sort(compareCandidates);

	return {
		query: responseQuery(query, limit, since),
		hits: sorted.slice(0, limit).map(c => toHit(c, phrases)),
		totalMatchingMessages: ctx.candidates.size,
		sessionsMatched: new Set(sorted.map(c => c.session.file)).size,
		indexStats: indexStats(index),
	};
}
