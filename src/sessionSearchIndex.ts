/**
 * Cross-session search index (issue #2808): an incremental, on-disk inverted
 * index over parsed agent-session messages.
 *
 * The index is built from per-session "sources" a host supplies (session file,
 * editor, workspace/repo, fingerprint, and the session's messages as turns from an
 * adapter's buildTurns() or the generic content extractor below). Only files whose
 * fingerprint (mtime + size, plus last-activity for DB-backed sessions) changed are
 * re-indexed; unchanged files keep their postings. The index lives in a single JSON
 * file (the CLI keeps it next to cli-cache.json) and is written atomically.
 *
 * Everything here is local and editor-neutral: no `vscode` imports, no network, and
 * nothing is ever added to an upload/sharing payload. Sessions whose adapter cannot
 * produce turns (or whose content cannot be parsed) are indexed with zero messages
 * and simply never match — search degrades gracefully instead of failing.
 *
 * The query side lives in sessionSearch.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isCopilotRuntimeHostLabel, type CopilotRuntimeHost } from './copilotCliStore';
import type { ChatTurn, ModelPricing } from './types';
import {
	extractResponseItemText,
	getModelFromRequest,
	isJsonlContent,
	isUuidPointerFile,
	reconstructJsonlStateAsync,
} from './tokenEstimation';
import { safeJsonParse } from './utils/jsonParse';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { mkdirPrivate, writePrivateTempFile } from './utils/privateFs';
import { isObject } from './utils/typeGuards';

/** Bump when the on-disk shape changes; a mismatched file is discarded and rebuilt. */
export const SEARCH_INDEX_VERSION = 1;

/** Messages longer than this are truncated before indexing (snippets and term counts still work). */
export const MAX_INDEXED_MESSAGE_CHARS = 4000;

/** Terms shorter than this are not indexed (stray single characters and digits). */
export const MIN_TERM_LENGTH = 2;

/** Upper bound on tokens indexed per message, so one huge message cannot dominate memory. */
export const MAX_TERMS_PER_MESSAGE = 2000;

/**
 * Default cap on how many sessions the index keeps: the most recently active ones.
 * Bounds the on-disk index on machines with years of history (a big dev box here
 * measured ~88 MB for 7.8k sessions at the 4,000-char message cap); older sessions
 * silently drop out of search results. Pass `maxSessions: 0` to updateSearchIndex
 * to disable the cap.
 */
export const DEFAULT_MAX_INDEXED_SESSIONS = 5_000;

export type SearchMessageRole = 'user' | 'assistant';

export interface IndexedMessage {
	role: SearchMessageRole;
	text: string;
	timestamp: string | null;
	model: string | null;
	turnNumber: number;
}

/**
 * The (mtime, size, activity) stamp a session was indexed under. An identical stamp
 * means "do not re-index". For DB-backed virtual sessions the host passes the
 * adapter-reported last-activity time as activityMs (the shared database's own mtime
 * moves for every session in it).
 */
export interface SessionFingerprint {
	mtimeMs: number;
	size: number;
	activityMs?: number;
}

export function fingerprintKey(fingerprint: SessionFingerprint): string {
	return `${fingerprint.mtimeMs}:${fingerprint.size}:${fingerprint.activityMs ?? ''}`;
}

export interface IndexedSession {
	file: string;
	editor: string;
	editorId: string;
	workspacePath?: string;
	repository?: string;
	title?: string;
	lastInteraction: string | null;
	fingerprint: string;
	indexedAt: string;
	/**
	 * Bumped on every re-index. Postings record the epoch they were written under, so
	 * stale postings are ignored at query time and dropped by {@link compactIndex}
	 * instead of being physically removed one by one.
	 */
	epoch: number;
	messages: IndexedMessage[];
}

/** term → postings; a posting is [sessionOrdinal, messageIndex, termFrequency, epoch]. */
type Posting = [number, number, number, number];

export interface SearchIndex {
	version: number;
	sessions: IndexedSession[];
	byFile: Record<string, number>;
	terms: Record<string, Posting[]>;
}

/**
 * Null-prototype records for the key→value maps: session text can contain the
 * literal token "__proto__", and on a plain object that key would resolve to the
 * prototype instead of an own (missing) property. Unsafe keys are also skipped at
 * index time (see isUnsafeObjectKey), so lookups never hit the prototype chain.
 */
function createKeyMap<V>(): Record<string, V> {
	return Object.create(null) as Record<string, V>;
}

export function createEmptyIndex(): SearchIndex {
	return { version: SEARCH_INDEX_VERSION, sessions: [], byFile: createKeyMap<number>(), terms: createKeyMap<Posting[]>() };
}

export interface SearchIndexStats {
	sessions: number;
	messages: number;
	terms: number;
}

export function indexStats(index: SearchIndex): SearchIndexStats {
	let messages = 0;
	for (const session of index.sessions) { messages += session.messages.length; }
	return { sessions: index.sessions.length, messages, terms: Object.keys(index.terms).length };
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;

/** Lowercased unicode word tokens of `text` (duplicates kept; callers count them for tf). */
export function tokenizeForIndex(text: string): string[] {
	const tokens: string[] = [];
	const lowered = text.toLowerCase();
	for (const match of lowered.matchAll(TOKEN_PATTERN)) {
		if (match[0].length >= MIN_TERM_LENGTH) { tokens.push(match[0]); }
	}
	return tokens;
}

function termCounts(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	const tokens = tokenizeForIndex(text);
	const limit = Math.min(tokens.length, MAX_TERMS_PER_MESSAGE);
	for (let i = 0; i < limit; i++) {
		counts.set(tokens[i], (counts.get(tokens[i]) ?? 0) + 1);
	}
	return counts;
}

function normalizeMessageText(text: string): string {
	return text.length > MAX_INDEXED_MESSAGE_CHARS ? text.slice(0, MAX_INDEXED_MESSAGE_CHARS) : text;
}

// ---------------------------------------------------------------------------
// Message extraction
// ---------------------------------------------------------------------------

/** Flatten adapter turns into indexable messages (one user + one assistant per turn). */
export function messagesFromTurns(turns: readonly ChatTurn[]): IndexedMessage[] {
	const messages: IndexedMessage[] = [];
	for (const turn of turns) {
		const timestamp = turn.timestamp ?? turn.endTimestamp ?? null;
		if (turn.userMessage.trim()) {
			messages.push({ role: 'user', text: normalizeMessageText(turn.userMessage), timestamp, model: turn.model, turnNumber: turn.turnNumber });
		}
		if (turn.assistantResponse.trim()) {
			messages.push({ role: 'assistant', text: normalizeMessageText(turn.assistantResponse), timestamp, model: turn.model, turnNumber: turn.turnNumber });
		}
	}
	return messages;
}

export interface ExtractMessagesOptions {
	modelPricing?: { [key: string]: ModelPricing };
}

/**
 * Extract indexable messages from a session file's raw content, for session formats
 * no adapter owns (VS Code chatSessions JSON / delta JSONL, Copilot CLI events.jsonl,
 * and other event-based JSONL). Reuses the shared parsers in tokenEstimation.ts —
 * nothing here reimplements parsing. Returns [] for anything unparseable.
 */
export async function extractMessagesFromSessionContent(
	sessionFile: string,
	content: string,
	opts: ExtractMessagesOptions = {},
): Promise<IndexedMessage[]> {
	if (!content.trim() || isUuidPointerFile(content)) { return []; }
	if (sessionFile.endsWith('.jsonl') || isJsonlContent(content)) {
		const lines = content.split('\n').filter(line => line.trim());
		if (lines.length === 0) { return []; }
		const first = safeJsonParse<{ kind?: unknown }>(lines[0], 'sessionSearch');
		if (first && typeof first.kind === 'number') {
			// VS Code delta-format JSONL: rebuild the full state, then read its requests.
			const { sessionState } = await reconstructJsonlStateAsync(lines);
			return messagesFromRequests(extractRequests(sessionState), opts.modelPricing);
		}
		return messagesFromCliEvents(lines);
	}
	const parsed = safeJsonParse<unknown>(content, 'sessionSearch');
	return messagesFromRequests(extractRequests(parsed), opts.modelPricing);
}

function extractRequests(holder: unknown): unknown[] {
	if (!isObject(holder) || Array.isArray(holder)) { return []; }
	if (Array.isArray(holder['requests'])) { return holder['requests'] as unknown[]; }
	if (Array.isArray(holder['history'])) { return holder['history'] as unknown[]; }
	return [];
}

function normalizeTimestamp(value: unknown): string | null {
	if (typeof value === 'number' && Number.isFinite(value)) {
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? null : date.toISOString();
	}
	if (typeof value === 'string' && value.trim()) {
		const time = Date.parse(value);
		return Number.isNaN(time) ? null : new Date(time).toISOString();
	}
	return null;
}

function requestUserText(message: unknown): string {
	if (!isObject(message) || Array.isArray(message)) { return ''; }
	if (typeof message['text'] === 'string') { return message['text']; }
	if (Array.isArray(message['parts'])) {
		return (message['parts'] as unknown[])
			.map(part => (isObject(part) && typeof part['text'] === 'string' ? part['text'] : ''))
			.filter(Boolean)
			.join('\n');
	}
	return '';
}

function requestResponseText(response: unknown): string {
	if (!Array.isArray(response)) { return ''; }
	return response
		.map(item => extractResponseItemText(item).text)
		.filter(Boolean)
		.join('\n');
}

/** VS Code-style session: one user message + one assistant response per request. */
function messagesFromRequests(requests: readonly unknown[], modelPricing?: { [key: string]: ModelPricing }): IndexedMessage[] {
	const messages: IndexedMessage[] = [];
	requests.forEach((request, i) => {
		if (!isObject(request) || Array.isArray(request)) { return; }
		const turnNumber = i + 1;
		const timestamp = normalizeTimestamp(request['timestamp']);
		const model = getModelFromRequest(request as Parameters<typeof getModelFromRequest>[0], modelPricing ?? {}, '') || null;
		const userText = requestUserText(request['message']);
		if (userText.trim()) {
			messages.push({ role: 'user', text: normalizeMessageText(userText), timestamp, model, turnNumber });
		}
		const responseText = requestResponseText(request['response'] ?? request['responses']);
		if (responseText.trim()) {
			messages.push({ role: 'assistant', text: normalizeMessageText(responseText), timestamp, model, turnNumber });
		}
	});
	return messages;
}

/** Event-based JSONL (Copilot CLI events.jsonl and similar): user.message / assistant.message events. */
function messagesFromCliEvents(lines: readonly string[]): IndexedMessage[] {
	const messages: IndexedMessage[] = [];
	let turnNumber = 0;
	for (const line of lines) {
		const event = safeJsonParse<{ type?: unknown; timestamp?: unknown; data?: unknown }>(line, 'sessionSearch');
		if (!event || !isObject(event.data)) { continue; }
		const data = event.data;
		const timestamp = normalizeTimestamp(event.timestamp);
		const model = typeof data['model'] === 'string' && data['model'] ? data['model'] : null;
		if (event.type === 'user.message' && typeof data['content'] === 'string' && data['content'].trim()) {
			turnNumber++;
			messages.push({ role: 'user', text: normalizeMessageText(data['content']), timestamp, model, turnNumber });
		} else if (event.type === 'assistant.message' && typeof data['content'] === 'string' && data['content'].trim()) {
			messages.push({ role: 'assistant', text: normalizeMessageText(data['content']), timestamp, model, turnNumber: Math.max(turnNumber, 1) });
		}
	}
	return messages;
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

export interface IndexSessionInput {
	file: string;
	fingerprint: string;
	editor: string;
	editorId: string;
	workspacePath?: string;
	repository?: string;
	title?: string;
	lastInteraction?: string | null;
	messages: IndexedMessage[];
}

/** (Re-)index one session: replaces its entry and appends postings under a fresh epoch. */
export function indexSession(index: SearchIndex, input: IndexSessionInput, now: Date = new Date()): void {
	const existingOrdinal = index.byFile[input.file];
	const epoch = (existingOrdinal !== undefined ? index.sessions[existingOrdinal].epoch : 0) + 1;
	const session: IndexedSession = {
		file: input.file,
		editor: input.editor,
		editorId: input.editorId,
		...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
		...(input.repository ? { repository: input.repository } : {}),
		...(input.title ? { title: input.title } : {}),
		lastInteraction: input.lastInteraction ?? null,
		fingerprint: input.fingerprint,
		indexedAt: now.toISOString(),
		epoch,
		messages: input.messages,
	};
	if (existingOrdinal !== undefined) {
		index.sessions[existingOrdinal] = session;
	} else {
		index.byFile[input.file] = index.sessions.length;
		index.sessions.push(session);
	}
	const ordinal = index.byFile[input.file];
	session.messages.forEach((message, messageIndex) => {
		for (const [term, tf] of termCounts(message.text)) {
			// Untrusted session text: never index keys that would resolve to Object.prototype.
			if (isUnsafeObjectKey(term)) { continue; }
			const postings = index.terms[term] ?? (index.terms[term] = []);
			postings.push([ordinal, messageIndex, tf, epoch]);
		}
	});
}

/** True when the file is absent from the index or its fingerprint changed. */
export function sessionNeedsReindex(index: SearchIndex, file: string, fingerprint: string): boolean {
	const ordinal = index.byFile[file];
	if (ordinal === undefined) { return true; }
	return index.sessions[ordinal].fingerprint !== fingerprint;
}

/** An unavailable metadata file is not evidence that a known origin changed. */
export function runtimeHostChanged(index: SearchIndex, file: string, host: CopilotRuntimeHost | null | undefined): boolean {
	const ordinal = index.byFile[file];
	if (host === undefined || ordinal === undefined) { return false; }
	return (indexedRuntimeHost(index, file) ?? null) !== host;
}

/** The editor the index has for a Copilot runtime session, if it is one that {@link CopilotRuntimeHost} names. */
export function indexedRuntimeHost(index: SearchIndex, file: string): CopilotRuntimeHost | undefined {
	const editor = index.sessions[index.byFile[file]]?.editor;
	return isCopilotRuntimeHostLabel(editor) ? editor : undefined;
}

/** Rebuild the path → ordinal map after the sessions array changed. */
function rebuildByFile(index: SearchIndex): void {
	const byFile = createKeyMap<number>();
	index.sessions.forEach((session, ordinal) => { byFile[session.file] = ordinal; });
	index.byFile = byFile;
}

/**
 * Drop every session whose file is not in `keep`, and rewrite the surviving
 * sessions' ordinals in all postings. The rewrite matters: postings store a
 * session ordinal, so merely filtering the array would renumber sessions and let
 * a dropped session's postings alias whichever session landed on that ordinal
 * (with a matching epoch, they would wrongly match). Returns how many sessions
 * were dropped; their postings are removed immediately.
 */
function dropSessions(index: SearchIndex, keep: ReadonlySet<string>): number {
	if (index.sessions.every(session => keep.has(session.file))) { return 0; }
	const before = index.sessions.length;
	const oldToNew = new Map<number, number>();
	const kept: IndexedSession[] = [];
	index.sessions.forEach((session, oldOrdinal) => {
		if (keep.has(session.file)) {
			oldToNew.set(oldOrdinal, kept.length);
			kept.push(session);
		}
	});
	index.sessions = kept;
	rebuildByFile(index);
	for (const term of Object.keys(index.terms)) {
		const rewritten: Posting[] = [];
		for (const posting of index.terms[term]) {
			const newOrdinal = oldToNew.get(posting[0]);
			if (newOrdinal !== undefined) { rewritten.push([newOrdinal, posting[1], posting[2], posting[3]]); }
		}
		if (rewritten.length === 0) { delete index.terms[term]; } else { index.terms[term] = rewritten; }
	}
	return before - kept.length;
}

/** Drop sessions whose file is not in `liveFiles`; returns how many were removed. */
export function pruneIndex(index: SearchIndex, liveFiles: ReadonlySet<string>): number {
	return dropSessions(index, liveFiles);
}

/** A session's activity time in ms: its recorded last interaction, else its newest message's timestamp, else indexedAt. */
function sessionActivityMs(session: IndexedSession): number {
	if (session.lastInteraction) {
		const recorded = Date.parse(session.lastInteraction);
		if (!Number.isNaN(recorded)) { return recorded; }
	}
	let newest = 0;
	for (const message of session.messages) {
		if (!message.timestamp) { continue; }
		const time = Date.parse(message.timestamp);
		if (!Number.isNaN(time)) { newest = Math.max(newest, time); }
	}
	return newest > 0 ? newest : Date.parse(session.indexedAt) || 0;
}

/**
 * Recency cap: keep at most `maxSessions` sessions — the most recently active ones —
 * and drop the rest (postings rewritten, so dropped sessions cannot match anymore).
 * Returns how many were dropped. `maxSessions <= 0` disables the cap.
 */
export function enforceSessionCap(index: SearchIndex, maxSessions: number = DEFAULT_MAX_INDEXED_SESSIONS): number {
	if (maxSessions <= 0 || index.sessions.length <= maxSessions) { return 0; }
	const ranked = [...index.sessions].sort((a, b) =>
		sessionActivityMs(b) - sessionActivityMs(a) || a.file.localeCompare(b.file));
	const keep = new Set(ranked.slice(0, maxSessions).map(session => session.file));
	return dropSessions(index, keep);
}

/** One host-supplied session: metadata plus fingerprint plus extracted messages. */
export interface SearchIndexSource extends Omit<IndexSessionInput, 'fingerprint'> {
	fingerprint: SessionFingerprint | string;
}

export interface SearchIndexUpdateStats {
	indexed: number;
	unchanged: number;
	removed: number;
	/** Sessions dropped by the recency cap ({@link enforceSessionCap}). */
	capped: number;
	messagesIndexed: number;
}

/**
 * Apply a batch of session sources to the index. Sources whose fingerprint and
 * editor match the stored values are skipped; the rest are (re-)indexed.
 * With `pruneFiles`, sessions not in that list are dropped (deleted session files).
 * Afterwards the recency cap keeps at most `maxSessions` sessions (default
 * DEFAULT_MAX_INDEXED_SESSIONS; 0 disables), so the on-disk index stays bounded.
 */
export function updateSearchIndex(
	index: SearchIndex,
	sources: readonly SearchIndexSource[],
	opts: { pruneFiles?: readonly string[]; now?: Date; maxSessions?: number } = {},
): SearchIndexUpdateStats {
	const now = opts.now ?? new Date();
	let indexed = 0;
	let unchanged = 0;
	let messagesIndexed = 0;
	for (const source of sources) {
		const fingerprint = typeof source.fingerprint === 'string' ? source.fingerprint : fingerprintKey(source.fingerprint);
		const ordinal = index.byFile[source.file];
		if (!sessionNeedsReindex(index, source.file, fingerprint)
			&& ordinal !== undefined && index.sessions[ordinal].editor === source.editor) { unchanged++; continue; }
		indexSession(index, { ...source, fingerprint }, now);
		indexed++;
		messagesIndexed += source.messages.length;
	}
	const removed = opts.pruneFiles ? pruneIndex(index, new Set(opts.pruneFiles)) : 0;
	const capped = enforceSessionCap(index, opts.maxSessions ?? DEFAULT_MAX_INDEXED_SESSIONS);
	return { indexed, unchanged, removed, capped, messagesIndexed };
}

/** Drop postings that no live session references (stale epochs from re-indexing). */
export function compactIndex(index: SearchIndex): void {
	for (const [term, postings] of Object.entries(index.terms)) {
		const kept = postings.filter(([ordinal, , , epoch]) => {
			const session = index.sessions[ordinal];
			return session !== undefined && session.epoch === epoch;
		});
		if (kept.length === 0) { delete index.terms[term]; } else { index.terms[term] = kept; }
	}
}

// ---------------------------------------------------------------------------
// Persistence (single JSON file, atomic write)
// ---------------------------------------------------------------------------

export function serializeIndex(index: SearchIndex): string {
	return JSON.stringify({
		version: index.version,
		sessions: index.sessions,
		byFile: index.byFile,
		terms: index.terms,
	});
}

function isIndexedSession(value: unknown): value is IndexedSession {
	if (!isObject(value) || Array.isArray(value)) { return false; }
	return typeof value['file'] === 'string' && Array.isArray(value['messages']) && typeof value['epoch'] === 'number';
}

/**
 * Parse a serialized index. Missing, corrupt or version-mismatched content yields an
 * empty index, so the next run rebuilds it — a bad index file never breaks search.
 */
export function deserializeIndex(raw: string | null | undefined): SearchIndex {
	if (!raw) { return createEmptyIndex(); }
	try {
		const parsed = safeJsonParse<Partial<SearchIndex>>(raw, 'sessionSearch');
		if (!parsed || parsed.version !== SEARCH_INDEX_VERSION || !Array.isArray(parsed.sessions)) {
			return createEmptyIndex();
		}
		const sessions = parsed.sessions.filter(isIndexedSession);
		const byFile = createKeyMap<number>();
		sessions.forEach((session, ordinal) => { byFile[session.file] = ordinal; });
		const terms = createKeyMap<Posting[]>();
		if (isObject(parsed.terms) && !Array.isArray(parsed.terms)) {
			for (const [term, postings] of Object.entries(parsed.terms)) {
				if (isUnsafeObjectKey(term) || !Array.isArray(postings)) { continue; }
				const valid = postings.filter((p): p is Posting =>
					Array.isArray(p) && p.length === 4
					&& typeof p[0] === 'number' && p[0] >= 0 && p[0] < sessions.length
					&& typeof p[1] === 'number' && typeof p[2] === 'number' && typeof p[3] === 'number');
				if (valid.length > 0) { terms[term] = valid; }
			}
		}
		return { version: SEARCH_INDEX_VERSION, sessions, byFile, terms };
	} catch {
		return createEmptyIndex();
	}
}

/** Load the index from disk; a missing or unreadable file yields an empty index. */
export async function loadSearchIndexFromDisk(indexPath: string): Promise<SearchIndex> {
	try {
		return deserializeIndex(await fs.promises.readFile(indexPath, 'utf8'));
	} catch {
		return createEmptyIndex();
	}
}

/**
 * Compact, then write atomically (temp file + rename) so readers never see a partial index.
 * The index holds prompt text, so the file is owner-only (DA-01).
 */
export async function saveSearchIndexToDisk(index: SearchIndex, indexPath: string): Promise<void> {
	compactIndex(index);
	await mkdirPrivate(path.dirname(indexPath));
	const tmpPath = `${indexPath}.${process.pid}.tmp`;
	try {
		await writePrivateTempFile(tmpPath, serializeIndex(index));
		await fs.promises.rename(tmpPath, indexPath);
	} catch (error) {
		await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
}
