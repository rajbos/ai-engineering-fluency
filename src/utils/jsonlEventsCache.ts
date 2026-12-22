/**
 * Short-lived cache of parsed JSONL session events.
 *
 * One session is asked for its tokens, interactions, model usage, daily split, analysis and
 * metadata through separate calls, and each used to read and JSON-parse the whole transcript
 * again: on a large history that was the single largest CPU cost of a cold CLI run. Entries are
 * keyed by path, mtime and size, shared while a read is in flight, bounded in total file size
 * and dropped after a few idle seconds, so a long-lived host does not keep transcripts in memory.
 *
 * Callers must treat the returned events as read-only.
 */
import * as fs from 'fs';

/** Total size on disk of the transcripts kept parsed. */
const MAX_CACHED_BYTES = 48 * 1024 * 1024;
const IDLE_RELEASE_MS = 5_000;

interface Entry {
	stamp: string;
	bytes: number;
	/** Read through the size/temp-dir guard, so a guarded caller may be served from it. */
	guarded: boolean;
	events: Promise<unknown[]>;
}

const entries = new Map<string, Entry>();
let cachedBytes = 0;
let releaseTimer: NodeJS.Timeout | undefined;

/** Parses JSONL content, skipping blank and malformed lines. */
export function parseJsonlEvents(content: string): unknown[] {
	const events: unknown[] = [];
	for (const line of content.trim().split('\n')) {
		if (!line.trim()) { continue; }
		try {
			events.push(JSON.parse(line));
		} catch { /* skip malformed lines */ }
	}
	return events;
}

function forget(filePath: string): void {
	const entry = entries.get(filePath);
	if (!entry) { return; }
	cachedBytes -= entry.bytes;
	entries.delete(filePath);
}

/** Drops every cached transcript (tests, and the idle timer). */
export function clearJsonlEventsCache(): void {
	entries.clear();
	cachedBytes = 0;
}

function scheduleRelease(): void {
	if (releaseTimer) { releaseTimer.refresh(); return; }
	releaseTimer = setTimeout(clearJsonlEventsCache, IDLE_RELEASE_MS);
	releaseTimer.unref?.();
}

/**
 * The events of a transcript, from the cache when this version of the file was already read.
 *
 * `read` returns the file's content, or `undefined` when it refuses the file. It may throw;
 * a failed or refused read is never cached. Pass `guarded: true` when `read` applies the
 * size/temp-directory guard: such a caller is never served a result of an unguarded read.
 */
export async function readJsonlEventsCached(
	filePath: string,
	guarded: boolean,
	read: () => Promise<string | undefined>,
): Promise<unknown[]> {
	let stats: fs.Stats;
	try {
		stats = await fs.promises.stat(filePath);
	} catch {
		const content = await read();
		return content === undefined ? [] : parseJsonlEvents(content);
	}
	const stamp = `${stats.mtimeMs}:${stats.size}`;
	const hit = entries.get(filePath);
	if (hit && hit.stamp === stamp && (hit.guarded || !guarded)) {
		// Most recently used goes last, so the size bound evicts the oldest.
		entries.delete(filePath);
		entries.set(filePath, hit);
		scheduleRelease();
		return hit.events;
	}

	forget(filePath);
	let refused = false;
	const events = read().then(content => {
		refused = content === undefined;
		return content === undefined ? [] : parseJsonlEvents(content);
	});
	if (stats.size > MAX_CACHED_BYTES) { return events; }

	const entry: Entry = { stamp, bytes: stats.size, guarded, events };
	entries.set(filePath, entry);
	cachedBytes += entry.bytes;
	for (const oldest of entries.keys()) {
		if (cachedBytes <= MAX_CACHED_BYTES) { break; }
		forget(oldest);
	}
	scheduleRelease();
	const drop = () => { if (entries.get(filePath) === entry) { forget(filePath); } };
	events.then(() => { if (refused) { drop(); } }, drop);
	return events;
}
