import * as fs from 'fs';
import { PRIVATE_FILE_MODE, restrictFileToOwner } from './privateFs';

/** Bytes of serialized JSON gathered before they are handed to the file. */
const DEFAULT_CHUNK_CHARS = 256 * 1024;
/** Longest stretch of serializing before the event loop gets a turn. */
const DEFAULT_SLICE_MS = 8;

export interface IncrementalJsonWriteOptions {
	/** Serialize at most this long before yielding to the event loop. Default 8 ms. */
	sliceMs?: number;
	/** Characters buffered before a write. Default 256 Ki. */
	chunkChars?: number;
	/** Clock, injectable for tests. */
	now?: () => number;
	/** How to yield to the event loop. Default `setImmediate`. */
	yieldToEventLoop?: () => Promise<void>;
}

/** What {@link writeJsonEnvelopeIncrementally} wrote. */
export interface IncrementalJsonWriteResult {
	/** File modification time once written and closed. */
	mtimeMs: number;
	/** File size in bytes. */
	size: number;
}

const defaultYield = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * Write `{ ...head, [field]: entries }` to `filePath` as JSON without blocking the event loop for
 * the whole document. `JSON.stringify` of a large object, and the UTF-8 conversion of the resulting
 * string, each run in one synchronous step: for a cache snapshot of tens of megabytes that froze
 * the extension host for several hundred milliseconds per save. Here each entry is serialized on
 * its own, written in chunks, and the event loop gets a turn at least every `sliceMs`. Total CPU is
 * the same; it just no longer arrives as one long tick.
 *
 * The output is byte-for-byte what `JSON.stringify({ ...head, [field]: entries })` produces
 * (properties in the same order, `undefined` values and functions skipped, `toJSON` honored), so
 * readers need no change. `head` must not contain `field`, and `entries` must not be mutated
 * while the write is in progress.
 *
 * The file is created owner-only (`0o600`, DA-01): its only caller writes the session-cache
 * snapshot, which holds workspace paths and session titles.
 */
export async function writeJsonEnvelopeIncrementally(
	filePath: string,
	head: Record<string, unknown>,
	field: string,
	entries: Record<string, unknown>,
	options: IncrementalJsonWriteOptions = {},
): Promise<IncrementalJsonWriteResult> {
	if (Object.prototype.hasOwnProperty.call(head, field)) { throw new Error(`head must not contain "${field}"`); }
	const sliceMs = options.sliceMs ?? DEFAULT_SLICE_MS;
	const chunkChars = options.chunkChars ?? DEFAULT_CHUNK_CHARS;
	const now = options.now ?? Date.now;
	const yieldToEventLoop = options.yieldToEventLoop ?? defaultYield;
	const handle = await fs.promises.open(filePath, 'w', PRIVATE_FILE_MODE);
	try {
		await restrictFileToOwner(filePath);
		let buffer = '';
		let sliceStart = now();
		const flush = async (): Promise<void> => {
			if (buffer) { await handle.write(buffer, null, 'utf8'); buffer = ''; }
		};
		const append = async (text: string): Promise<void> => {
			buffer += text;
			if (buffer.length >= chunkChars) { await flush(); }
			if (now() - sliceStart >= sliceMs) { await yieldToEventLoop(); sliceStart = now(); }
		};
		// The head is small: serialize it whole, then open the entries object in its place.
		const headJson = JSON.stringify(head);
		await append(headJson === '{}' ? '{' : `${headJson.slice(0, -1)},`);
		await append(`${JSON.stringify(field)}:{`);
		let first = true;
		for (const key of Object.keys(entries)) {
			const value = JSON.stringify(entries[key]);
			if (value === undefined) { continue; } // what JSON.stringify does for undefined and functions
			await append(`${first ? '' : ','}${JSON.stringify(key)}:${value}`);
			first = false;
		}
		buffer += '}}';
		await flush();
	} finally {
		await handle.close();
	}
	// Stat after closing: some file systems only settle the modification time on close.
	const stat = await fs.promises.stat(filePath);
	return { mtimeMs: stat.mtimeMs, size: stat.size };
}

