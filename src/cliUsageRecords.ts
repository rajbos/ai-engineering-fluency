/**
 * Exact per-call usage a Copilot CLI session keeps in its own `events.jsonl`.
 *
 * Two event types carry it:
 *
 * - `session.usage_record` (CLI ~1.0.93+, late September 2026 onwards): one event per LLM API
 *   call, with the model that served it, exact input/output/cache tokens and the call's
 *   `totalNanoAiu`. It covers what the session-level sources each miss somewhere: sub-agent
 *   calls, every leg of a Copilot Fusion (`hydrafusion`) turn, and sessions that never wrote a
 *   shutdown. Verified against local sessions: the summed records equal the session's rows in
 *   `session-store.db`'s `assistant_usage_events` table.
 * - `session.shutdown` `modelMetrics`: per-model totals, folded by cliShutdownMetrics.ts. Older
 *   CLIs only have this one, and on long, often-resumed sessions it can fall far short of the
 *   calls actually made.
 *
 * Both only ever under-count, so whichever is higher is used.
 */
import type { ModelUsage } from './types';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { toLocalDayKey } from './utils/dayKeys';
import { applyCliShutdownMetrics, createCliShutdownAccumulator, getCliShutdownTotals, type CliShutdownAccumulator, type CliShutdownModelMetricsEntry } from './cliShutdownMetrics';

/** One local day's exact usage, summed from the `session.usage_record` events dated that day. */
export interface DailyExactUsage {
	modelUsage: ModelUsage;
	/** Input + output tokens. */
	actualTokens: number;
	cacheReadTokens: number;
	nanoAiu: number;
}

/** Running totals over a session's `session.usage_record` events. */
export interface CliUsageRecordAccumulator {
	modelUsage: ModelUsage;
	/** Input + output tokens (input already includes cache reads and writes). */
	actualTokens: number;
	cacheReadTokens: number;
	nanoAiu: number;
	/** Input + output tokens per local day, from each record's own timestamp. */
	dailyActualTokens: Record<string, number>;
	/** Exact usage per local day (models, tokens, cache reads, nano-AIU), from each record's own timestamp. */
	dailyUsage: Record<string, DailyExactUsage>;
	/** `accounting.usageId`s already counted, so a replayed record is not counted twice. */
	seen: Set<string>;
}

export function createCliUsageRecordAccumulator(): CliUsageRecordAccumulator {
	return { modelUsage: {}, actualTokens: 0, cacheReadTokens: 0, nanoAiu: 0, dailyActualTokens: {}, dailyUsage: {}, seen: new Set() };
}

function num(v: unknown): number {
	return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
	return typeof v === 'object' && v !== null ? v as Record<string, unknown> : undefined;
}

/** True when the record was already counted (by its `accounting.usageId`); records without an id always count. */
function alreadyCounted(acc: CliUsageRecordAccumulator, usage: Record<string, unknown>): boolean {
	const usageId = asRecord(usage.accounting)?.usageId;
	if (typeof usageId !== 'string' || !usageId) { return false; }
	if (acc.seen.has(usageId)) { return true; }
	acc.seen.add(usageId);
	return false;
}

/** The `data.usage` block of a `session.usage_record` event that has not been counted yet, with its model; null otherwise. */
function readUncountedUsage(acc: CliUsageRecordAccumulator, event: Record<string, unknown>): { usage: Record<string, unknown>; model: string } | null {
	if (event.type !== 'session.usage_record') { return null; }
	const usage = asRecord(asRecord(event.data)?.usage);
	if (!usage) { return null; }
	const model = typeof usage.model === 'string' && usage.model ? usage.model : 'unknown';
	// Untrusted `model` string from parsed session JSONL — see protoGuard.ts.
	if (isUnsafeObjectKey(model) || alreadyCounted(acc, usage)) { return null; }
	return { usage, model };
}

/** Adds one call's tokens to its model's entry (created on first use). */
function addToModel(modelUsage: ModelUsage, model: string, input: number, output: number, cacheRead: number, cacheWrite: number): void {
	if (!Object.hasOwn(modelUsage, model)) { modelUsage[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
	const entry = modelUsage[model];
	entry.inputTokens += input;
	entry.outputTokens += output;
	if (cacheRead > 0) { entry.cachedReadTokens = (entry.cachedReadTokens ?? 0) + cacheRead; }
	if (cacheWrite > 0) { entry.cacheCreationTokens = (entry.cacheCreationTokens ?? 0) + cacheWrite; }
}

/** The local day of a record's timestamp, or null when it has no usable one. */
function recordDayKey(timestamp: unknown): string | null {
	if (!timestamp) { return null; }
	const date = new Date(String(timestamp));
	return isNaN(date.getTime()) ? null : toLocalDayKey(date);
}

/** One call's tokens, as applyCliUsageRecord read them. */
interface RecordTokens { input: number; output: number; cacheRead: number; cacheWrite: number; nanoAiu: number }

/** Adds one call's usage to the local day of its timestamp; a call without a usable timestamp is in the total only. */
function addToDay(acc: CliUsageRecordAccumulator, timestamp: unknown, model: string, t: RecordTokens): void {
	const tokens = t.input + t.output;
	if (tokens <= 0 && t.nanoAiu <= 0) { return; }
	const dayKey = recordDayKey(timestamp);
	if (!dayKey) { return; }
	if (tokens > 0) { acc.dailyActualTokens[dayKey] = (acc.dailyActualTokens[dayKey] || 0) + tokens; }
	if (!Object.hasOwn(acc.dailyUsage, dayKey)) { acc.dailyUsage[dayKey] = { modelUsage: {}, actualTokens: 0, cacheReadTokens: 0, nanoAiu: 0 }; }
	const day = acc.dailyUsage[dayKey];
	addToModel(day.modelUsage, model, t.input, t.output, t.cacheRead, t.cacheWrite);
	day.actualTokens += tokens;
	day.cacheReadTokens += t.cacheRead;
	day.nanoAiu += t.nanoAiu;
}

/** Fold one parsed `session.usage_record` event into the accumulator; anything else is ignored. */
export function applyCliUsageRecord(acc: CliUsageRecordAccumulator, event: Record<string, unknown>): void {
	const record = readUncountedUsage(acc, event);
	if (!record) { return; }
	const { usage, model } = record;
	const input = num(usage.inputTokens);
	const output = num(usage.outputTokens);
	const cacheRead = num(usage.cacheReadTokens);
	const cacheWrite = num(usage.cacheWriteTokens);
	const nanoAiu = num(asRecord(usage.copilotUsage)?.totalNanoAiu);

	addToModel(acc.modelUsage, model, input, output, cacheRead, cacheWrite);
	acc.actualTokens += input + output;
	acc.cacheReadTokens += cacheRead;
	acc.nanoAiu += nanoAiu;
	addToDay(acc, event.timestamp, model, { input, output, cacheRead, cacheWrite, nanoAiu });
}

/** Share of a session's chosen exact total its dated usage records must cover before their per-day split is used. */
export const USAGE_RECORDS_COVERAGE = 0.99;

/**
 * Whether a session's dated usage records account for its chosen exact total, so their per-day
 * split can place that total on its days. True when the records are the chosen source, and also
 * when billing found outside the file won with the same total; false when the records cover only
 * part of it (they start with Copilot CLI ~1.0.93), which would misplace the earlier usage.
 */
export function usageRecordsSplitTheTotal(dailyUsage: Record<string, { actualTokens: number }> | undefined, actualTokens: number): boolean {
	const recorded = Object.values(dailyUsage ?? {}).reduce((sum, d) => sum + d.actualTokens, 0);
	return recorded > 0 && actualTokens > 0 && recorded >= actualTokens * USAGE_RECORDS_COVERAGE;
}

/** Which in-file event type a session's exact usage was read from. */
export type CliInFileUsageSource = 'shutdown' | 'usage-records';

/** Exact usage read from a session's own events.jsonl. */
export interface CliInFileUsage {
	source: CliInFileUsageSource;
	modelUsage: ModelUsage;
	actualTokens: number;
	cacheReadTokens: number;
}

function summarize(source: CliInFileUsageSource, modelUsage: ModelUsage): CliInFileUsage {
	let actualTokens = 0;
	let cacheReadTokens = 0;
	for (const u of Object.values(modelUsage)) {
		actualTokens += u.inputTokens + u.outputTokens;
		cacheReadTokens += u.cachedReadTokens ?? 0;
	}
	return { source, modelUsage, actualTokens, cacheReadTokens };
}

/**
 * The exact usage a session's own file holds: the usage records when they add up to more than
 * the folded shutdown totals, the shutdown totals otherwise, or null when the file has neither.
 */
export function pickCliInFileUsage(shutdown: CliShutdownAccumulator | null, records: CliUsageRecordAccumulator | null): CliInFileUsage | null {
	const fromShutdown = shutdown ? summarize('shutdown', getCliShutdownTotals(shutdown)) : null;
	const fromRecords = records && records.actualTokens > 0 ? summarize('usage-records', records.modelUsage) : null;
	if (fromRecords && (!fromShutdown || fromRecords.actualTokens > fromShutdown.actualTokens)) { return fromRecords; }
	return fromShutdown;
}

/**
 * Whether a session file's own exact total is reported instead of usage looked up outside the
 * file (billing table / OTel export): only when it is strictly higher. The one place this rule
 * is written down; the token total, the per-model breakdown and the diagnostics tab all ask it.
 */
export function inFileUsageWins(inFileTokens: number, lookedUpTokens: number): boolean {
	return inFileTokens > lookedUpTokens;
}

/**
 * Reads only a session's exact in-file usage, without estimating anything: lines that cannot be
 * a shutdown or a usage record are skipped before JSON.parse, so this is cheap next to a full parse.
 */
export function readCliInFileUsage(lines: string[]): CliInFileUsage | null {
	let shutdown: CliShutdownAccumulator | null = null;
	let records: CliUsageRecordAccumulator | null = null;
	for (const line of lines) {
		if (!line.includes('"session.usage_record"') && !line.includes('"session.shutdown"')) { continue; }
		let event: Record<string, unknown>;
		try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
		if (event.type === 'session.usage_record') {
			records ??= createCliUsageRecordAccumulator();
			applyCliUsageRecord(records, event);
		} else if (event.type === 'session.shutdown') {
			const modelMetrics = asRecord(event.data)?.modelMetrics;
			if (!modelMetrics) { continue; }
			shutdown ??= createCliShutdownAccumulator();
			applyCliShutdownMetrics(shutdown, modelMetrics as Record<string, CliShutdownModelMetricsEntry>);
		}
	}
	return pickCliInFileUsage(shutdown, records);
}
