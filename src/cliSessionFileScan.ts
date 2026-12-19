/**
 * Reads a Copilot CLI session file that is too large to load (see utils/safeFileRead.ts) as a
 * stream, for the exact usage it holds: a long session's token count does not depend on its
 * message text, so the session can still be counted without the file ever being in memory.
 *
 * Node-only (it opens files). The pure accumulators it feeds live in cliUsageRecords.ts, which
 * the webview bundles also pull in through the token estimator and so cannot import `fs`.
 */
import * as fs from 'fs';
import type { ModelUsage } from './types';
import { applyCliShutdownMetrics, createCliShutdownAccumulator, type CliShutdownAccumulator, type CliShutdownModelMetricsEntry } from './cliShutdownMetrics';
import {
	applyCliUsageRecord,
	createCliUsageRecordAccumulator,
	inFileUsageWins,
	pickCliInFileUsage,
	type CliInFileUsage,
	type CliInFileUsageSource,
	type CliUsageRecordAccumulator,
	type DailyExactUsage,
} from './cliUsageRecords';
import { toLocalDayKey } from './utils/dayKeys';

/** What a streamed pass over a session file found. */
export interface CliSessionFileScan {
	/** The file's own exact usage (shutdown totals or usage records), or null when it has neither. */
	inFile: CliInFileUsage | null;
	/** Exact billing found in the file: the larger of the summed usage records and the last shutdown's running total. */
	nanoAiu: number;
	/** Tokens per local day from the usage records; empty when the file has none. */
	dailyActualTokens: Record<string, number>;
	/** Exact usage per local day from the usage records (models, tokens, cache reads, nano-AIU); empty when the file has none. */
	dailyExactUsage: Record<string, DailyExactUsage>;
	/** Number of `user.message` events. */
	userMessages: number;
	/** `user.message` events per local day, from their timestamps (messages without one are left out). */
	dailyUserMessages: Record<string, number>;
	/** Successful `session.compaction_complete` events, and `session.truncation` events that removed messages. */
	compactions: number;
	truncations: number;
}

/**
 * Lines longer than this are not parsed. Usage records and shutdowns are a few KB (a shutdown with
 * many sub-agents, tens of KB); the cap keeps a file that is one endless line from being buffered.
 */
export const CLI_SCAN_MAX_LINE_BYTES = 8 * 1024 * 1024;

/** Every event line starts with `{"type":"<type>"`, so a line's type can be told from its first bytes. */
const LINE_HEAD_BYTES = 64;
const USER_MESSAGE_HEAD = Buffer.from('"type":"user.message"');
const USAGE_RECORD_HINT = Buffer.from('"session.usage_record"');
const SHUTDOWN_HINT = Buffer.from('"session.shutdown"');
const COMPACTION_HINT = Buffer.from('"session.compaction_complete"');
const TRUNCATION_HINT = Buffer.from('"session.truncation"');
const NEWLINE = 0x0a;

/** Running totals of a scan. */
interface CliScanState {
	shutdown: CliShutdownAccumulator | null;
	records: CliUsageRecordAccumulator | null;
	shutdownNanoAiu: number;
	userMessages: number;
	dailyUserMessages: Record<string, number>;
	compactions: number;
	truncations: number;
}

/** Counts a user message, under its local day when its timestamp can be read. */
function countUserMessage(line: Buffer, state: CliScanState): void {
	state.userMessages++;
	let timestamp: unknown;
	try { timestamp = (JSON.parse(line.toString('utf8')) as Record<string, unknown>).timestamp; } catch { return; }
	const at = typeof timestamp === 'string' ? new Date(timestamp) : null;
	if (!at || Number.isNaN(at.getTime())) { return; }
	const day = toLocalDayKey(at);
	state.dailyUserMessages[day] = (state.dailyUserMessages[day] ?? 0) + 1;
}

function isUserMessageLine(line: Buffer): boolean {
	return line.subarray(0, LINE_HEAD_BYTES).includes(USER_MESSAGE_HEAD);
}

/** Folds a parsed `session.shutdown` event into the scan: its running billing total and its model metrics. */
function scanShutdown(event: Record<string, unknown>, state: CliScanState): void {
	const data = typeof event.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : undefined;
	// A running total for the whole session, so the latest shutdown replaces the earlier ones.
	if (typeof data?.totalNanoAiu === 'number' && data.totalNanoAiu > 0) { state.shutdownNanoAiu = data.totalNanoAiu; }
	if (!data?.modelMetrics) { return; }
	state.shutdown ??= createCliShutdownAccumulator();
	applyCliShutdownMetrics(state.shutdown, data.modelMetrics as Record<string, CliShutdownModelMetricsEntry>);
}

/** Counts a successful compaction or a truncation that removed messages (the same rules as the full parser). */
function scanContextEvent(line: Buffer, state: CliScanState): void {
	let event: Record<string, unknown>;
	try { event = JSON.parse(line.toString('utf8')) as Record<string, unknown>; } catch { return; }
	const data = typeof event.data === 'object' && event.data !== null ? event.data as Record<string, unknown> : undefined;
	if (event.type === 'session.compaction_complete' && data?.success === true) { state.compactions++; }
	if (event.type === 'session.truncation' && typeof data?.messagesRemovedDuringTruncation === 'number' && data.messagesRemovedDuringTruncation > 0) { state.truncations++; }
}

/** Counts a user message from the line's head; parses the line only when it can be a shutdown or a usage record. */
function scanLine(line: Buffer, state: CliScanState): void {
	if (isUserMessageLine(line)) { countUserMessage(line, state); return; }
	const head = line.subarray(0, LINE_HEAD_BYTES);
	if (head.includes(COMPACTION_HINT) || head.includes(TRUNCATION_HINT)) { scanContextEvent(line, state); return; }
	if (!line.includes(USAGE_RECORD_HINT) && !line.includes(SHUTDOWN_HINT)) { return; }
	let event: Record<string, unknown>;
	try { event = JSON.parse(line.toString('utf8')) as Record<string, unknown>; } catch { return; }
	if (event.type === 'session.usage_record') {
		state.records ??= createCliUsageRecordAccumulator();
		applyCliUsageRecord(state.records, event);
	} else if (event.type === 'session.shutdown') {
		scanShutdown(event, state);
	}
}

/**
 * Splits a byte stream into lines without ever holding more than one line of `maxLineBytes`.
 * A longer line is dropped up to its newline; `onOverlong` sees the bytes buffered when it
 * outgrew the limit (its start), which is enough to tell what kind of line it was.
 */
class BoundedLineSplitter {
	private carry: Buffer | null = null;
	/** True while inside a line that already outgrew the limit. */
	private skipping = false;

	constructor(
		private readonly maxLineBytes: number,
		private readonly onLine: (line: Buffer) => void,
		private readonly onOverlong: (head: Buffer) => void,
	) {}

	push(chunk: Buffer): void {
		let from = 0;
		let newline = chunk.indexOf(NEWLINE, from);
		while (newline !== -1) {
			this.endLine(chunk.subarray(from, newline));
			from = newline + 1;
			newline = chunk.indexOf(NEWLINE, from);
		}
		if (from < chunk.length) { this.keep(chunk.subarray(from)); }
	}

	/** The file's last line, when it did not end with a newline. */
	end(): void {
		if (this.carry) { this.onLine(this.carry); }
		this.carry = null;
	}

	private endLine(tail: Buffer): void {
		if (!this.skipping) { this.onLine(this.carry ? Buffer.concat([this.carry, tail]) : tail); }
		this.carry = null;
		this.skipping = false;
	}

	private keep(partial: Buffer): void {
		if (this.skipping) { return; }
		// Copied: a subarray would keep the whole read chunk alive for as long as the line is carried.
		const line = this.carry ? Buffer.concat([this.carry, partial]) : Buffer.from(partial);
		if (line.length <= this.maxLineBytes) { this.carry = line; return; }
		this.onOverlong(line);
		this.carry = null;
		this.skipping = true;
	}
}

/**
 * Reads a Copilot CLI events.jsonl as a stream and returns its exact usage and its user-message
 * count. Memory stays bounded by one read chunk plus one line of at most `maxLineBytes`, whatever
 * the file's size, and nothing is estimated from message text. An over-long line is skipped,
 * apart from telling a user message from its first bytes. Rejects when the file cannot be read.
 */
export async function scanCliSessionFile(file: string, maxLineBytes: number = CLI_SCAN_MAX_LINE_BYTES): Promise<CliSessionFileScan> {
	const state: CliScanState = { shutdown: null, records: null, shutdownNanoAiu: 0, userMessages: 0, dailyUserMessages: {}, compactions: 0, truncations: 0 };
	const splitter = new BoundedLineSplitter(
		maxLineBytes,
		(line) => scanLine(line, state),
		(head) => { if (isUserMessageLine(head)) { state.userMessages++; } },
	);
	for await (const chunk of fs.createReadStream(file) as AsyncIterable<Buffer>) { splitter.push(chunk); }
	splitter.end();
	return {
		inFile: pickCliInFileUsage(state.shutdown, state.records),
		nanoAiu: Math.max(state.shutdownNanoAiu, state.records?.nanoAiu ?? 0),
		dailyActualTokens: state.records?.dailyActualTokens ?? {},
		dailyExactUsage: state.records?.dailyUsage ?? {},
		userMessages: state.userMessages,
		dailyUserMessages: state.dailyUserMessages,
		compactions: state.compactions,
		truncations: state.truncations,
	};
}

/** Exact usage looked up outside the session file (billing table / OTel export), as getCopilotCliExactUsage() returns it. */
export interface CliLookedUpUsage {
	modelUsage: ModelUsage;
	actualTokens: number;
	cacheReadTokens: number;
	nanoAiu: number;
}

/** A session's exact usage after weighing its own file against the looked-up records. */
export interface CliResolvedExactUsage {
	source: CliInFileUsageSource | 'external';
	modelUsage: ModelUsage;
	actualTokens: number;
	cacheReadTokens: number;
	nanoAiu: number;
}

/**
 * Chooses between a scanned file's exact usage and the looked-up usage with the rule the token
 * pipeline uses everywhere (inFileUsageWins): the looked-up usage unless the file's is higher.
 * Billing follows the chosen source and falls back to the other one's when it has none. Null when
 * neither has any tokens.
 */
export function resolveCliExactUsage(scan: Pick<CliSessionFileScan, 'inFile' | 'nanoAiu'>, lookedUp: CliLookedUpUsage | null): CliResolvedExactUsage | null {
	const inFile = scan.inFile && scan.inFile.actualTokens > 0 ? scan.inFile : null;
	if (inFile && (!lookedUp || inFileUsageWins(inFile.actualTokens, lookedUp.actualTokens))) {
		return { source: inFile.source, modelUsage: inFile.modelUsage, actualTokens: inFile.actualTokens, cacheReadTokens: inFile.cacheReadTokens, nanoAiu: scan.nanoAiu || (lookedUp?.nanoAiu ?? 0) };
	}
	if (!lookedUp || lookedUp.actualTokens <= 0) { return null; }
	return { source: 'external', modelUsage: lookedUp.modelUsage, actualTokens: lookedUp.actualTokens, cacheReadTokens: lookedUp.cacheReadTokens, nanoAiu: lookedUp.nanoAiu || scan.nanoAiu };
}
