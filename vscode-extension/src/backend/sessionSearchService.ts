/**
 * Cross-session search service for the VS Code extension host (issue #2808).
 *
 * Owns the extension's local search index (`search-index.json` in the extension's
 * globalStorage folder) and runs queries through the shared modules in src/
 * (sessionSearchIndex.ts / sessionSearch.ts) — no search logic lives here, and no
 * `vscode` import: every host service is injected through {@link SessionSearchServiceDeps},
 * so the class is unit-testable with a plain temp directory.
 *
 * The index builds lazily on the first search and updates incrementally afterwards:
 * only session files whose fingerprint changed are re-parsed. The index and the
 * queries are 100% local — nothing is ever added to an upload/sharing payload.
 */
import * as fs from 'fs';
import * as path from 'path';
import { findWorkspacePathForDiscoveredPath, getEcosystemDisplayName, type IEcosystemAdapter } from '../../../src/ecosystemAdapter';
import { createSessionAttributesCache, resolveSessionAttributes, type SessionAttributesCache } from '../../../src/sessionRepository';
import { MAX_SESSION_FILE_BYTES } from '../../../src/utils/safeFileRead';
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
	type SearchIndexUpdateStats,
	type SessionFingerprint,
} from '../../../src/sessionSearchIndex';
import { searchIndex, type SessionSearchQuery, type SessionSearchResponse } from '../../../src/sessionSearch';

/** Host services the search service needs; injected so the class never imports `vscode`. */
export interface SessionSearchServiceDeps {
	/** Folder for the on-disk index (the extension passes context.globalStorageUri.fsPath). */
	storageDir: string;
	/** All currently discovered session file paths (may include virtual DB paths). */
	getSessionFiles: () => Promise<string[]>;
	/** The host's ecosystem adapters. */
	ecosystems: () => IEcosystemAdapter[];
	/** Stat a session file, resolving virtual DB paths (the host's statSessionFile). */
	statFile: (file: string) => Promise<fs.Stats>;
	/** The owning adapter's cheap per-session last-activity time, when it has one. */
	getLastActivity: (file: string) => Promise<Date | null>;
	/** Editor display-name fallback for files no adapter handles. */
	detectEditor: (file: string) => string;
	/** Optional log sink. */
	log?: (msg: string) => void;
}

/** Bounded-concurrency map; the CLI has its own copy in cli/src/analysis.ts. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | undefined)[]> {
	const results: (R | undefined)[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			try { results[i] = await fn(items[i]); } catch { results[i] = undefined; }
		}
	});
	await Promise.all(workers);
	return results;
}

function firstText(...values: (string | null | undefined)[]): string | undefined {
	for (const value of values) {
		if (value) { return value; }
	}
	return undefined;
}

function restoreIndexedOrigin(index: SearchIndex, file: string, host: CopilotRuntimeHost | null | undefined): void {
	const knownHost = indexedRuntimeHost(index, file);
	if (host === undefined && knownHost) { noteCopilotRuntimeHost(file, knownHost); }
}

export class SessionSearchService {
	private index: SearchIndex | undefined;
	private indexLoaded = false;
	private updatePromise: Promise<SearchIndexUpdateStats> | undefined;

	constructor(private readonly deps: SessionSearchServiceDeps) {}

	private indexPath(): string {
		return path.join(this.deps.storageDir, 'search-index.json');
	}

	/** The fingerprint a session file is indexed under: its own stat, plus the adapter's last-activity for DB-backed (virtual) sessions. */
	private async fingerprintFor(file: string, ecosystems: IEcosystemAdapter[]): Promise<SessionFingerprint | null> {
	try {
		const stats = await this.deps.statFile(file);
		const eco = ecosystems.find(e => e.handles(file));
		if (eco && eco.getBackingPath(file) !== file) {
			// Virtual DB session: the shared database's stat moves for every session in it.
			const last = await this.deps.getLastActivity(file);
			return { mtimeMs: stats.mtimeMs, size: stats.size, ...(last ? { activityMs: last.getTime() } : {}) };
		}
		return { mtimeMs: stats.mtimeMs, size: stats.size };
	} catch {
		return null; // vanished between discovery and stat
	}
	}

	/**
	 * Load the index from disk (once) and bring it up to date: stat every discovered
	 * session file, re-parse only the ones whose fingerprint changed, prune the ones
	 * that disappeared, then save. Concurrent callers share one in-flight update.
	 */
	async updateIndex(force = false): Promise<SearchIndexUpdateStats> {
		if (this.updatePromise && !force) { return this.updatePromise; }
		const run = this.runUpdate(force);
		this.updatePromise = run;
		try {
			return await run;
		} finally {
			if (this.updatePromise === run) { this.updatePromise = undefined; }
		}
	}

	private async runUpdate(force: boolean): Promise<SearchIndexUpdateStats> {
		if (!this.indexLoaded) {
			this.index = await loadSearchIndexFromDisk(this.indexPath());
			this.indexLoaded = true;
		}
		const index = this.index!;
		const ecosystems = this.deps.ecosystems();
		const attrsCache = createSessionAttributesCache();
		const files = await this.deps.getSessionFiles();

		const stamps = await mapLimit(files, 8, async (file) => ({
			file,
			fingerprint: await this.fingerprintFor(file, ecosystems),
			runtimeHost: await primeCopilotRuntimeHost(file),
		}));
		const liveFiles: string[] = [];
		const changed: { file: string; fingerprint: SessionFingerprint }[] = [];
		let skippedUnchanged = 0;
		for (const entry of stamps) {
			if (!entry || !entry.fingerprint) { continue; }
			liveFiles.push(entry.file);
			const key = fingerprintKey(entry.fingerprint);
			const originChanged = runtimeHostChanged(index, entry.file, entry.runtimeHost);
			if (!force && !originChanged && !sessionNeedsReindex(index, entry.file, key)) { skippedUnchanged++; continue; }
			restoreIndexedOrigin(index, entry.file, entry.runtimeHost);
			changed.push({ file: entry.file, fingerprint: entry.fingerprint });
		}

		const sources = (await mapLimit(changed, 8, async (entry) =>
			this.extractSource(entry.file, fingerprintKey(entry.fingerprint), ecosystems, attrsCache)
		)).filter((s): s is SearchIndexSource => s !== undefined);

		const stats = updateSearchIndex(index, sources, { pruneFiles: liveFiles });
		// Only changed files are extracted and passed in, so fold the fingerprint-skipped count in.
		stats.unchanged += skippedUnchanged;
		if (stats.indexed > 0 || stats.removed > 0) {
			try {
				await saveSearchIndexToDisk(index, this.indexPath());
			} catch (err) {
				this.deps.log?.(`session search: could not save index: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return stats;
	}

	/**
	 * Read a text session file with the read-then-verify pattern (never stat-then-read,
	 * which races with a writer between the size check and the read), capped at the
	 * shared session-file size limit. Returns undefined when unreadable or oversized.
	 */
	private async readContentVerified(file: string): Promise<string | undefined> {
		let content = '';
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				content = await fs.promises.readFile(file, 'utf8');
				const stats = await fs.promises.stat(file);
				if (stats.size > MAX_SESSION_FILE_BYTES) { return undefined; }
				if (Buffer.byteLength(content, 'utf8') === stats.size) { return content; }
			} catch {
				return undefined;
			}
		}
		return content;
	}

	/** Messages for one session: the owning adapter's turns, else the generic content extractor. */
	private async extractMessagesForSource(file: string, eco: IEcosystemAdapter | undefined): Promise<{ messages: SearchIndexSource['messages']; content?: string }> {
		if (eco?.buildTurns) {
			try {
				return { messages: messagesFromTurns((await eco.buildTurns(file)).turns) };
			} catch {
				return { messages: [] }; // adapter failed: index the session empty, keep going
			}
		}
		if (eco) {
			// Adapters without buildTurns (Copilot Chat paths, JetBrains msgpack, Windsurf
			// protobuf) degrade to zero messages.
			return { messages: [] };
		}
		// Generic formats owned by no adapter (VS Code chatSessions, Copilot CLI events.jsonl, ...).
		const content = await this.readContentVerified(file);
		if (content === undefined) { return { messages: [] }; }
		const messages = await extractMessagesFromSessionContent(file, content);
		return { messages, content };
	}

	/** Repository, title, workspace and last-activity for one session, adapter metadata first. */
	private async resolveSourceMeta(
		file: string,
		eco: IEcosystemAdapter | undefined,
		ecosystems: IEcosystemAdapter[],
		content: string | undefined,
		attrsCache: SessionAttributesCache,
	): Promise<Pick<SearchIndexSource, 'workspacePath' | 'repository' | 'title' | 'lastInteraction'>> {
		let meta: Awaited<ReturnType<IEcosystemAdapter['getMeta']>> | null = null;
		if (eco) {
			try { meta = await eco.getMeta(file); } catch { meta = null; }
		}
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

	/** Extract one session's indexable messages plus display metadata. Never throws. */
	private async extractSource(
		file: string,
		fingerprint: string,
		ecosystems: IEcosystemAdapter[],
		attrsCache: SessionAttributesCache,
	): Promise<SearchIndexSource | undefined> {
		try {
			const eco = ecosystems.find(e => e.handles(file));
			const { messages, content } = await this.extractMessagesForSource(file, eco);
			const editor = eco ? getEcosystemDisplayName(eco, file) : this.deps.detectEditor(file);
			const editorId = eco?.id ?? editor.toLowerCase().replace(/[^a-z0-9]+/g, '');
			return {
				file,
				fingerprint,
				editor,
				editorId,
				...await this.resolveSourceMeta(file, eco, ecosystems, content, attrsCache),
				messages,
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * Run a cross-session query. The first call builds/updates the index; an empty
	 * query short-circuits without touching the index.
	 */
	async search(query: SessionSearchQuery): Promise<SessionSearchResponse> {
		if (query.text.trim()) {
			await this.updateIndex();
		}
		const index = this.index ?? createEmptyIndex();
		return searchIndex(index, query);
	}
}
