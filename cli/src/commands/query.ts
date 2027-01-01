/**
 * `query` command — cross-session full-text search (issue #2808).
 *
 * `ai-engineering-fluency query "<text>" [--editor X] [--repo Y] [--since 30d]
 * [--role user|assistant] [--limit N] [--json] [--reindex]` searches the message
 * text of every discovered agent session and prints matching sessions with
 * snippets, newest first; `--json` emits the same results for scripting.
 *
 * All search logic lives in the shared src/ modules (sessionSearchIndex.ts builds
 * the incremental on-disk index, sessionSearch.ts runs ranked queries) — this file
 * only discovers session files, feeds them to the index and formats the response.
 * The index is a local JSON file next to cli-cache.json; nothing is uploaded
 * anywhere. With the global --no-cache the on-disk index is neither read nor
 * written (the index is built in memory for the run).
 */
import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { discoverSessionFiles, getSessionMeta, sessionVersion } from '../helpers';
import { getEditorSourceFromPath, runWithConcurrency } from '../analysis';
import { getEcosystems, modelPricing, statSessionFile } from '../sessionProcessing';
import { getCachePath, getCacheStats } from '../cliCache';
import { shouldOutputJson } from '../commandUtils';
import type { IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import { findWorkspacePathForDiscoveredPath, getEcosystemDisplayName } from '../../../src/ecosystemAdapter';
import { createSessionAttributesCache, resolveSessionAttributes, type SessionAttributesCache } from '../../../src/sessionRepository';
import { MAX_SESSION_FILE_BYTES } from '../../../src/utils/safeFileRead';
import { sanitizeForDisplay } from '../../../src/utils/terminalSanitize';
import type { CopilotRuntimeHost } from '../../../src/copilotCliStore';
import { noteCopilotRuntimeHost, primeCopilotRuntimeHost } from '../../../src/workspaceHelpers';
import {
	createEmptyIndex,
	extractMessagesFromSessionContent,
	fingerprintKey,
	indexedRuntimeHost,
	loadSearchIndexFromDisk,
	messagesFromTurns,
	runtimeHostChanged,
	saveSearchIndexToDisk,
	sessionNeedsReindex,
	updateSearchIndex,
	type SearchIndex,
	type SearchIndexSource,
} from '../../../src/sessionSearchIndex';
import {
	parseSinceValue,
	searchIndex,
	type SearchHit,
	type SessionSearchQuery,
	type SessionSearchResponse,
} from '../../../src/sessionSearch';

/** Options the `query` command registers (Commander passes them through as strings/booleans). */
export interface QueryCommandOptions {
	json?: boolean;
	editor?: string;
	repo?: string;
	since?: string;
	role?: string;
	limit?: string;
	reindex?: boolean;
	[key: string]: unknown;
}

/** The on-disk search index lives next to cli-cache.json in ~/.ai-engineering-fluency/. */
export function getSearchIndexPath(): string {
	return path.join(path.dirname(getCachePath()), 'search-index.json');
}

/** Validate and normalize the command's options into a shared search query. Throws on bad input. */
export function buildQueryFromOptions(text: string, options: QueryCommandOptions): SessionSearchQuery {
	const role = options.role?.toLowerCase();
	if (role !== undefined && role !== 'user' && role !== 'assistant') {
		throw new Error(`Invalid --role "${options.role}": expected "user" or "assistant".`);
	}
	let limit: number | undefined;
	if (options.limit !== undefined) {
		limit = Number(options.limit);
		if (!Number.isInteger(limit) || limit < 1) {
			throw new Error(`Invalid --limit "${options.limit}": expected a positive integer.`);
		}
	}
	if (options.since !== undefined && parseSinceValue(options.since) === null) {
		throw new Error(`Invalid --since "${options.since}": use e.g. 24h, 30d, 4w or a YYYY-MM-DD / ISO date.`);
	}
	return {
		text,
		...(options.editor ? { editor: options.editor } : {}),
		...(options.repo ? { repo: options.repo } : {}),
		...(options.since ? { since: options.since } : {}),
		...(role ? { role: role as 'user' | 'assistant' } : {}),
		...(limit !== undefined ? { limit } : {}),
	};
}

export interface CollectSearchSourcesOptions {
	index: SearchIndex;
	/** Re-extract every file, ignoring stored fingerprints (--reindex). */
	force?: boolean;
	concurrency?: number;
}

export interface CollectedSearchSources {
	/** Sources for the files that need (re-)indexing. */
	sources: SearchIndexSource[];
	/** Every discovered file, for pruning deleted sessions from the index. */
	liveFiles: string[];
	/** Files whose fingerprint matched the index, so no re-parse was needed. */
	skippedUnchanged: number;
}

/**
 * Stat every discovered session file, keep the ones whose fingerprint changed (or
 * all of them with `force`), and extract indexable messages only for those. Two
 * bounded-concurrency passes, so the cheap fingerprint check gates the expensive
 * parse. Adapters with buildTurns() supply the messages; files no adapter owns
 * (VS Code chatSessions, Copilot CLI events.jsonl, ...) go through the shared
 * generic content extractor; anything unreadable is indexed with zero messages.
 */
export async function collectSearchSources(files: readonly string[], opts: CollectSearchSourcesOptions): Promise<CollectedSearchSources> {
	const ecosystems = getEcosystems();
	const attrsCache = createSessionAttributesCache();
	interface FileStamp { file: string; fingerprint: string; runtimeHost: CopilotRuntimeHost | null | undefined }
	const stamps = await runWithConcurrency([...files], async (file): Promise<FileStamp | null> => {
		try {
			const stats = await statSessionFile(file);
			const version = await sessionVersion(file, { mtimeMs: stats.mtimeMs, size: stats.size });
			return { file, fingerprint: fingerprintKey(version), runtimeHost: await primeCopilotRuntimeHost(file) };
		} catch {
			return null; // vanished between discovery and stat: not live, not changed
		}
	}, opts.concurrency ?? 8);

	const liveFiles: string[] = [];
	const changed: FileStamp[] = [];
	let skippedUnchanged = 0;
	for (const entry of stamps) {
		if (!entry) { continue; }
		liveFiles.push(entry.file);
		const originChanged = runtimeHostChanged(opts.index, entry.file, entry.runtimeHost);
		if (!opts.force && !originChanged && !sessionNeedsReindex(opts.index, entry.file, entry.fingerprint)) {
			skippedUnchanged++;
			continue;
		}
		const knownHost = indexedRuntimeHost(opts.index, entry.file);
		if (entry.runtimeHost === undefined && knownHost) { noteCopilotRuntimeHost(entry.file, knownHost); }
		changed.push(entry);
	}

	const sources = (await runWithConcurrency(changed, async (entry: FileStamp) =>
		extractSearchSource(entry.file, entry.fingerprint, ecosystems, attrsCache)
	, opts.concurrency ?? 8)).filter((s): s is SearchIndexSource => s !== undefined);
	return { sources, liveFiles, skippedUnchanged };
}

/** Messages for one session file: the owning adapter's turns, else the generic content extractor. */
async function extractMessagesForFile(file: string, eco: IEcosystemAdapter | undefined): Promise<{ messages: SearchIndexSource['messages']; content?: string }> {
	if (eco?.buildTurns) {
		try {
			return { messages: messagesFromTurns((await eco.buildTurns(file)).turns) };
		} catch {
			return { messages: [] }; // adapter failed: index the session empty, keep going
		}
	}
	if (eco) {
		// Adapters without buildTurns (e.g. Copilot Chat, JetBrains msgpack) degrade to zero messages.
		return { messages: [] };
	}
	// Generic formats owned by no adapter: read with the same size cap as the parsers.
	// Read first, then verify with a stat AFTER the read (never stat-then-read, which races
	// with a writer touching the file between the check and the read); retry once on change.
	let content = '';
	for (let attempt = 0; attempt < 2; attempt++) {
		content = await fs.promises.readFile(file, 'utf8');
		const stats = await fs.promises.stat(file);
		if (stats.size > MAX_SESSION_FILE_BYTES) { return { messages: [] }; }
		if (Buffer.byteLength(content, 'utf8') === stats.size) { break; }
	}
	const messages = await extractMessagesFromSessionContent(file, content, { modelPricing });
	return { messages, content };
}

/** First non-empty value, or undefined. */
function firstText(...values: (string | null | undefined)[]): string | undefined {
	for (const value of values) {
		if (value) { return value; }
	}
	return undefined;
}

/** Repository, title, workspace and last-activity for one session, adapter metadata first. */
async function resolveSearchMeta(
	file: string,
	ecosystems: IEcosystemAdapter[],
	content: string | undefined,
	attrsCache: SessionAttributesCache,
): Promise<Pick<SearchIndexSource, 'workspacePath' | 'repository' | 'title' | 'lastInteraction'>> {
	const meta = await getSessionMeta(file);
	const attrs = await resolveSessionAttributes(ecosystems, file, content, attrsCache);
	const workspacePath = firstText(meta?.workspacePath, await findWorkspacePathForDiscoveredPath(ecosystems, file));
	const repository = firstText(meta?.repository, attrs?.repository);
	const title = firstText(meta?.title, attrs?.title);
	return {
		...(workspacePath ? { workspacePath } : {}),
		...(repository ? { repository } : {}),
		...(title ? { title } : {}),
		lastInteraction: meta?.lastInteraction ?? null,
	};
}

/** Extract one session's indexable messages plus its display metadata. Never throws. */
async function extractSearchSource(
	file: string,
	fingerprint: string,
	ecosystems: IEcosystemAdapter[],
	attrsCache: SessionAttributesCache,
): Promise<SearchIndexSource | undefined> {
	try {
		const eco = ecosystems.find(e => e.handles(file));
		const { messages, content } = await extractMessagesForFile(file, eco);
		const editor = eco ? getEcosystemDisplayName(eco, file) : getEditorSourceFromPath(file);
		const editorId = eco?.id ?? editor.toLowerCase().replace(/[^a-z0-9]+/g, '');
		return {
			file,
			fingerprint,
			editor,
			editorId,
			...await resolveSearchMeta(file, ecosystems, content, attrsCache),
			messages,
		};
	} catch {
		return undefined;
	}
}

/** The `query --json` payload: the shared response shape, verbatim (all hosts consume the same results). */
export function createQueryPayload(response: SessionSearchResponse): SessionSearchResponse {
	return response;
}

function newestHitTime(hits: readonly SearchHit[]): number {
	let newest = 0;
	for (const hit of hits) {
		const time = Date.parse(hit.timestamp ?? hit.lastInteraction ?? '');
		if (!Number.isNaN(time)) { newest = Math.max(newest, time); }
	}
	return newest;
}

function formatQueryHeader(response: SessionSearchResponse, update?: { indexed: number; unchanged: number; removed: number }): string[] {
	const q = response.query;
	const filters = [
		q.editor ? `editor=${q.editor}` : '',
		q.repo ? `repo=${q.repo}` : '',
		q.since ? `since=${q.since}` : '',
		q.role ? `role=${q.role}` : '',
	].filter(Boolean).join(' · ');
	return [
		'',
		`🔍 Search: ${JSON.stringify(q.text)}${filters ? ` (${filters})` : ''} — ${response.sessionsMatched} session(s), ${response.totalMatchingMessages} matching message(s)`,
		`   index: ${response.indexStats.sessions} session(s) · ${response.indexStats.messages} message(s) · ${response.indexStats.terms} term(s)`
			+ (update ? ` · this run: ${update.indexed} indexed, ${update.unchanged} unchanged, ${update.removed} removed` : ''),
	];
}

function formatHitLine(hit: SearchHit): string[] {
	const when = hit.timestamp ?? 'no timestamp';
	const model = hit.model ?? 'unknown model';
	return [
		`  turn ${hit.turnNumber} · ${hit.role} · ${sanitizeForDisplay(when)} · ${sanitizeForDisplay(model)} · score ${hit.score}`,
		`  ${sanitizeForDisplay(hit.snippet)}`,
	];
}

/** One session's block: header line, file path, then each hit. */
function formatSessionBlock(file: string, hits: readonly SearchHit[]): string[] {
	const first = hits[0];
	const where = first.repository ?? first.workspacePath ?? 'unknown location';
	const title = first.title ? ` · “${sanitizeForDisplay(first.title)}”` : '';
	return [
		'',
		`${first.editor} · ${sanitizeForDisplay(where)}${title}`,
		chalk.dim(`  ${sanitizeForDisplay(file)}`),
		...hits.flatMap(formatHitLine),
	];
}

/** Human-readable report: matching sessions newest first, each with its ranked hits and snippets. */
export function formatQueryResults(response: SessionSearchResponse, update?: { indexed: number; unchanged: number; removed: number }): string {
	const lines = formatQueryHeader(response, update);
	if (response.hits.length === 0) {
		lines.push('', response.indexStats.sessions === 0
			? 'No matches — the search index is empty (no session files were found or indexed yet).'
			: 'No matches.');
		return lines.join('\n');
	}
	const bySession = new Map<string, SearchHit[]>();
	for (const hit of response.hits) {
		const list = bySession.get(hit.sessionFile) ?? [];
		list.push(hit);
		bySession.set(hit.sessionFile, list);
	}
	const sessions = [...bySession.entries()].sort((a, b) => newestHitTime(b[1]) - newestHitTime(a[1]));
	for (const [file, hits] of sessions) {
		lines.push(...formatSessionBlock(file, hits));
	}
	return lines.join('\n');
}

export const queryCommand = new Command('query')
	.description('Search message text across all discovered agent sessions (local index, nothing uploaded)')
	.argument('<text>', 'Search text; wrap a phrase in "quotes" for an exact match')
	.option('--editor <name>', 'Only sessions from this editor (id or name, e.g. claudecode, "Claude Code")')
	.option('--repo <name>', 'Only sessions whose repository or workspace path contains this text')
	.option('--since <time>', 'Only messages since this time: 24h, 30d, 4w, or a YYYY-MM-DD / ISO date')
	.option('--role <role>', 'Only user or assistant messages')
	.option('--limit <n>', 'Maximum number of hits to show (default 50)')
	.option('--json', 'Output raw JSON (for machine consumption)')
	.option('--reindex', 'Rebuild the whole search index, ignoring stored fingerprints')
	.action(async (text: string, options: QueryCommandOptions) => {
		const searchQuery = buildQueryFromOptions(text, options);
		const files = await discoverSessionFiles();
		// --no-cache disables cli-cache.json; the search index file follows the same switch. The path
		// is resolved only when used: resolving it migrates the pre-rename cache folder.
		const useDiskIndex = getCacheStats().enabled;
		const indexPath = useDiskIndex ? getSearchIndexPath() : '';
		const index = useDiskIndex ? await loadSearchIndexFromDisk(indexPath) : createEmptyIndex();
		const collected = await collectSearchSources(files, { index, force: options.reindex === true });
		const update = updateSearchIndex(index, collected.sources, { pruneFiles: collected.liveFiles });
		if (useDiskIndex) {
			await saveSearchIndexToDisk(index, indexPath).catch(() => undefined); // best-effort, like cli-cache
		}
		const response = searchIndex(index, searchQuery);
		if (shouldOutputJson(options)) {
			process.stdout.write(JSON.stringify(createQueryPayload(response)));
		} else {
			process.stdout.write(formatQueryResults(response, {
				indexed: update.indexed,
				unchanged: update.unchanged + collected.skippedUnchanged,
				removed: update.removed,
			}));
		}
	});
