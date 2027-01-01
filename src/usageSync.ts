/**
 * File format and merge rules of the private-repository usage sync
 * (docs/specs/private-repo-sync.md).
 *
 * Every environment (laptop, container, codespace) writes its own files, one per month:
 * `usage/v1/<environment-id>/<yyyy-mm>.json`. A file holds one row per session and day. Rows
 * carry numbers, model, editor and tool names, the repository, an opaque session ID and the title
 * the tool gave the session: never prompts, responses, file names or local paths.
 */
import { createHash } from 'crypto';

import { extractCopilotCliSessionId } from './copilotCliOtel';
import { sanitizeForDisplay } from './utils/terminalSanitize';

export const USAGE_SYNC_VERSION = 1;

export interface UsageSyncModel {
	/** Includes cache reads and cache writes, as in ModelUsage. */
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens?: number;
	cacheCreationTokens?: number;
	/** The part of the cache writes kept for an hour, which cost more. Newer than the other counts. */
	cacheCreation1hTokens?: number;
}

/** One session on one day. */
export interface UsageSyncRow {
	/** Opaque ID, the same for one session wherever its log is read; see syncSessionId(). */
	session: string;
	/** `yyyy-mm-dd`. */
	day: string;
	editor: string;
	/** Normalized git remote, e.g. `github.com/owner/name`; absent when the session has none. */
	repository?: string;
	interactions: number;
	tokens: number;
	/** Exact GitHub Copilot billing when the session recorded it, else an estimate. */
	costUsd: number;
	/** Reasoning tokens, a part of `tokens`. Newer than the other counts. */
	thinkingTokens?: number;
	models: Record<string, UsageSyncModel>;
	/** Of the whole session, so only on the row of its last day; see UsageSyncSessionDetails. */
	title?: string;
	lastActivity?: string;
	parent?: string;
	tasks?: Record<string, number>;
	lines?: UsageSyncLines;
	tools?: Record<string, number>;
}

/** Lines of code the session's edits added and removed. */
export interface UsageSyncLines {
	added: number;
	removed: number;
}

/**
 * What a list of sessions shows beyond the numbers. Every field is optional: files written before
 * these existed don't have them, and older clients keep them on the rows they don't replace, so
 * they need no new file version.
 */
export interface UsageSyncSessionDetails extends UsageSyncActivity {
	/** The session's name in its tool, never the text of a prompt. */
	title?: string;
	/** ISO time of the last event. */
	lastActivity?: string;
	/** For the transcript of a sub-agent: the ID of the session that started it. */
	parent?: string;
}

/** What the session did, as far as its log shows. Newer than the other details. */
export interface UsageSyncActivity {
	/** Share of the session per kind of task (TaskCategory), adding up to about 1. */
	tasks?: Record<string, number>;
	/** Absent when the tool's log does not show its edits, which is not the same as 0. */
	lines?: UsageSyncLines;
	/** Calls per tool, MCP tools included. Only the name: never what it was called with. */
	tools?: Record<string, number>;
}

export interface UsageSyncEnvironment {
	id: string;
	name: string;
	/** `local`, `wsl`, `container`, `devcontainer`, `codespace` or `ci`. */
	type: string;
}

export interface UsageSyncFile {
	version: typeof USAGE_SYNC_VERSION;
	environment: UsageSyncEnvironment;
	/** `yyyy-mm`. */
	month: string;
	updatedAt: string;
	rows: UsageSyncRow[];
}

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-\d{2}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function sha256Hex(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

/**
 * An ID that is the same when one session is read from two places, such as `~/.claude` on the
 * host and the same folder mounted in a container under another user. It is hashed, because a
 * path can hold user and project names.
 *
 * Most tools name the session file or its folder after a UUID, so the path from that UUID on
 * identifies the session (a sub-agent's log keeps an ID of its own). Without one, the path below
 * the home folder is used.
 */
export function syncSessionId(sessionFile: string, homeDir: string): string {
	return sha256Hex(sessionIdentity(sessionFile, homeDir)).slice(0, 24);
}

/** Tools that keep one session as a file or as a database row, with the patterns of both. */
const TWO_FORM_SESSIONS: ReadonlyArray<[tool: string, pattern: RegExp]> = [
	// Older Copilot CLI versions wrote one flat file; the current forms are handled in sessionIdentity().
	['copilot-cli', new RegExp(`/session-state/(${UUID.source})\\.jsonl?$`, 'i')],
	['codex', new RegExp(`(?:/rollout-[^/]*-|/state_\\d+\\.sqlite#)(${UUID.source})(?:\\.jsonl)?$`, 'i')],
	['opencode', /(?:\/storage\/session\/(?:[^/]+\/)*|\/opencode\.db#)(ses_[a-z0-9]+)(?:\.json)?$/i],
];

/** The home folder of a WSL distro as Windows sees it, so its logs get the ID they have inside WSL. */
const WSL_HOME = /^\/\/wsl(?:\$|\.localhost)\/[^/]+\/(?:home\/[^/]+|root)\//i;

function sessionIdentity(sessionFile: string, homeDir: string): string {
	// First, as path functions only split on backslashes on Windows, and the ID must not depend on that.
	const slashed = sessionFile.replace(/\\/g, '/');
	// One Copilot CLI session can be read from its events.jsonl or from session-store.db.
	const copilotCli = extractCopilotCliSessionId(slashed);
	if (copilotCli) { return `copilot-cli:${copilotCli.toLowerCase()}`; }
	for (const [tool, pattern] of TWO_FORM_SESSIONS) {
		const id = pattern.exec(slashed)?.[1];
		if (id) { return `${tool}:${tool === 'opencode' ? id : id.toLowerCase()}`; }
	}
	const home = `${homeDir.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
	const relative = home.length > 1 && slashed.toLowerCase().startsWith(home.toLowerCase()) ? slashed.slice(home.length) : slashed.replace(WSL_HOME, '');
	// The last one: a folder above the log can have a UUID in its name too, and differs per machine.
	const uuid = [...relative.matchAll(new RegExp(UUID.source, 'gi'))].pop();
	// VS Code rewrote its chat sessions from <uuid>.json to <uuid>.jsonl, so the extension is left out.
	return uuid ? relative.slice(uuid.index).toLowerCase().replace(/^([^/]+)\.jsonl?$/, '$1') : relative;
}

const SUB_AGENT_LOG = new RegExp(`^(.*[\\\\/]${UUID.source})[\\\\/]subagents[\\\\/]`, 'i');

/** The ID of the session a sub-agent's transcript (`<session>/subagents/**`) belongs to. */
export function syncParentSessionId(sessionFile: string, homeDir: string): string | undefined {
	const parent = SUB_AGENT_LOG.exec(sessionFile)?.[1];
	return parent ? syncSessionId(`${parent}.jsonl`, homeDir) : undefined;
}

const MAX_TITLE_LENGTH = 120;

/** A title as it is stored: one line without control characters, of limited length. */
export function syncTitle(title: string | undefined): string | undefined {
	const characters = [...sanitizeForDisplay(title ?? '')];
	return (characters.length > MAX_TITLE_LENGTH ? `${characters.slice(0, MAX_TITLE_LENGTH - 1).join('')}…` : characters.join('')) || undefined;
}

/** The rows of one session with its details on the last day, so a new turn does not change older months. */
export function withSessionDetails(rows: readonly UsageSyncRow[], details: UsageSyncSessionDetails): UsageSyncRow[] {
	const lastDay = rows.reduce((last, row) => (row.day > last ? row.day : last), '');
	const known = Object.fromEntries(Object.entries(details).filter(([, value]) => value));
	return rows.map(row => (row.day === lastDay ? { ...row, ...known } : row));
}

/**
 * A folder name for an environment: readable, safe in a URL path, and distinct per name.
 * `distinct` tells environments with the same name apart.
 */
export function syncEnvironmentId(name: string, distinct = ''): string {
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
	return `${slug || 'environment'}-${sha256Hex(distinct ? `${name}\n${distinct}` : name).slice(0, 8)}`;
}

export function usageSyncPath(environmentId: string, month: string): string {
	return `usage/v${USAGE_SYNC_VERSION}/${environmentId}/${month}.json`;
}

/** Whether a value is a `yyyy-mm` month, and so safe in a file path. */
export function isUsageMonth(value: string): boolean {
	return MONTH.test(value);
}

/** The months that have a file, from the file names in an environment's folder. */
export function usageSyncMonths(fileNames: readonly string[]): string[] {
	return fileNames.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length)).filter(isUsageMonth);
}

export function monthOf(day: string): string {
	return day.slice(0, 7);
}

/**
 * Split a whole `total` in proportion to `weights`, so the parts add up to it exactly. The day
 * split of a session gives each day at least one turn, which can add up to more than it had.
 * Weights that were rounded can all be 0 for a small total: `fallback` then decides, or else
 * every part counts the same, so the total is never lost.
 */
export function apportion(total: number, weights: readonly number[], fallback?: readonly number[]): number[] {
	const sum = weights.reduce((a, b) => a + b, 0);
	if (sum <= 0) {
		if (total <= 0 || weights.length === 0) { return weights.map(() => 0); }
		return apportion(total, fallback ?? weights.map(() => 1));
	}
	const shares = weights.map(weight => weight * total / sum);
	const parts = shares.map(Math.floor);
	const byRemainder = shares.map((share, i) => ({ i, rest: share - parts[i] })).sort((a, b) => b.rest - a.rest || a.i - b.i);
	const missing = Math.round(total) - parts.reduce((a, b) => a + b, 0);
	for (const { i } of byRemainder.slice(0, Math.max(0, missing))) { parts[i]++; }
	return parts;
}

/** Collapse rows for the same session and day (one session found in two places), keeping the highest count. */
export function dedupeUsageRows(rows: Iterable<UsageSyncRow>): UsageSyncRow[] {
	const byKey = new Map<string, UsageSyncRow>();
	for (const row of rows) {
		const key = `${row.session}\0${row.day}`;
		const kept = byKey.get(key);
		if (!kept || (row.tokens - kept.tokens || row.interactions - kept.interactions || row.costUsd - kept.costUsd) > 0) { byKey.set(key, row); }
	}
	return [...byKey.values()].sort((a, b) => a.day.localeCompare(b.day) || a.session.localeCompare(b.session));
}

/**
 * The rows of one month after a sync. A session this machine still has usage for replaces
 * everything stored for it, so a re-attributed day leaves nothing behind. Any other stored
 * session is kept: transcripts are cleaned up and a rebuilt container starts empty, but the
 * usage happened. `local` holds the rows of every month.
 */
export function mergeUsageRows(stored: readonly UsageSyncRow[], local: readonly UsageSyncRow[], month: string): UsageSyncRow[] {
	const localSessions = new Set(local.map(row => row.session));
	// The repository can no longer be looked up once its folder is gone, so a known one is kept.
	const knownRepository = new Map(stored.filter(row => row.repository).map(row => [row.session, row.repository]));
	return dedupeUsageRows([
		...stored.filter(row => !localSessions.has(row.session)),
		...local.filter(row => monthOf(row.day) === month).map(row => {
			const repository = row.repository ?? knownRepository.get(row.session);
			return repository ? { ...row, repository } : row;
		}),
	]);
}

/** One row per line, so the repository's history shows which sessions changed. */
export function serializeUsageSyncFile(file: UsageSyncFile): string {
	const { rows, ...head } = file;
	const lines = rows.map(row => `  ${JSON.stringify(row)}`).join(',\n');
	return `${JSON.stringify(head).slice(0, -1)},"rows":[${lines ? `\n${lines}\n` : ''}]}\n`;
}

/** Throws when the file is not one this version can safely rewrite, so it is never overwritten. */
export function parseUsageSyncFile(text: string): UsageSyncFile {
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { throw new Error('the stored usage file is not valid JSON'); }
	const file = parsed as Partial<Omit<UsageSyncFile, 'version'>> & { version?: unknown } | null;
	if (typeof file?.version === 'number' && file.version > USAGE_SYNC_VERSION) {
		throw new Error('the stored usage file was written by a newer version; update this CLI');
	}
	if (file?.version !== USAGE_SYNC_VERSION || typeof file.month !== 'string' || !MONTH.test(file.month) || !Array.isArray(file.rows)
		|| !file.rows.every(row => isUsageRow(row) && monthOf(row.day) === file.month)) {
		throw new Error('the stored usage file has an unknown format');
	}
	return file as UsageSyncFile;
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isSyncModel(value: unknown): value is UsageSyncModel {
	const model = value as Partial<UsageSyncModel> | null;
	return typeof model === 'object' && model !== null
		&& isCount(model.inputTokens) && isCount(model.outputTokens)
		&& [model.cachedReadTokens, model.cacheCreationTokens, model.cacheCreation1hTokens].every(count => count === undefined || isCount(count));
}

function isText(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

function isCountMap(value: unknown): value is Record<string, number> {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isCount);
}

function hasValidActivity({ tasks, tools, lines }: Partial<UsageSyncRow>): boolean {
	return [tasks, tools].every(counts => counts === undefined || isCountMap(counts))
		&& (lines === undefined || (isCountMap(lines) && isCount(lines.added) && isCount(lines.removed)));
}

function hasValidNumbers(row: Partial<UsageSyncRow>): boolean {
	return [row.tokens, row.interactions, row.costUsd, row.thinkingTokens ?? 0].every(isCount)
		&& typeof row.models === 'object' && row.models !== null && !Array.isArray(row.models)
		&& Object.values(row.models).every(isSyncModel);
}

function isUsageRow(value: unknown): value is UsageSyncRow {
	if (typeof value !== 'object' || value === null) { return false; }
	const row = value as Partial<UsageSyncRow>;
	return isText(row.session) && isText(row.editor) && isText(row.day) && DAY.test(row.day)
		&& [row.repository, row.title, row.lastActivity, row.parent].every(text => text === undefined || isText(text))
		&& hasValidNumbers(row) && hasValidActivity(row);
}
