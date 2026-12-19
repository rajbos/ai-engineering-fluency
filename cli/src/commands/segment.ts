/**
 * `segment` command - Output a compact token usage string for oh-my-posh.
 *
 * Maintains its own short-lived file cache (~/.ai-engineering-fluency/omp-segment-cache.json)
 * so that repeated prompt renders return immediately without re-parsing session files.
 * The session file cache (cli-cache.json) is loaded automatically via the preAction hook
 * in cli.ts, so a cache miss here still benefits from the parsed-session cache.
 *
 * When the cached value has expired, the stale value is printed right away and a single
 * detached background process recomputes it. A lock file keeps prompts and statuslines that
 * refresh every few seconds from each starting their own full re-parse while one is running.
 *
 * Optional API mode: when AI_ENGINEERING_FLUENCY_API_URL/_TOKEN point at a running `serve`
 * instance, the segment is fetched from its slim /usage endpoint (short timeout) instead, with
 * the local path above as fallback on any error — see the "API mode" section below.
 */
import { Command, Option } from 'commander';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { discoverSessionFiles, calculateDetailedStats, formatTokens } from '../helpers';
import { writeFileAtomic } from '../cliCache';
import { mkdirPrivateSync } from '../privateFsSync';
import { getBudgetConfig } from '../config';
import { getCacheDir } from '../dataDir';
import { computeBudgetStatus, formatBudgetProgress, type BudgetStatus } from '../../../src/budgets';

// Resolved on use, not at import: resolving runs the legacy-folder migration, and program.ts
// imports this module before options and test home-directory overrides apply.
const segmentCacheDir = (): string => getCacheDir();
const segmentCachePath = (): string => path.join(segmentCacheDir(), 'omp-segment-cache.json');
const segmentLockPath = (): string => path.join(segmentCacheDir(), 'omp-segment-refresh.lock');
const DEFAULT_TTL_MINUTES = 5;
/**
 * A refresh lock is abandoned once its owner process has exited. This upper bound only guards
 * against a reused PID; a full first-time scan of a large session history can take many minutes.
 */
export const REFRESH_LOCK_MAX_AGE_MS = 60 * 60_000;

export interface SegmentCacheFile {
	updatedAt: string;
	formatted: string;
	todayTokens: number;
	thisMonthTokens: number;
	last30DaysTokens: number;
	/** Active monthly budget from the CLI config, or null when none is configured. Absent in caches written before budgets existed. */
	budget?: BudgetStatus | null;
}

export interface SegmentCacheRead {
	entry: SegmentCacheFile;
	fresh: boolean;
}

/** Read the segment output cache. Returns null on miss or corrupt data; expired entries are returned with fresh=false. */
export function readSegmentCache(ttlMinutes: number, cachePath: string = segmentCachePath(), now: number = Date.now()): SegmentCacheRead | null {
	try {
		if (!fs.existsSync(cachePath)) { return null; }
		const data: SegmentCacheFile = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));

		// Validate shape before trusting any values
		if (
			typeof data.formatted !== 'string' ||
			typeof data.updatedAt !== 'string' ||
			typeof data.todayTokens !== 'number' ||
			typeof data.thisMonthTokens !== 'number' ||
			typeof data.last30DaysTokens !== 'number' ||
			(data.budget !== undefined && data.budget !== null && typeof data.budget !== 'object')
		) {
			return null;
		}

		const updatedMs = Date.parse(data.updatedAt);
		if (!Number.isFinite(updatedMs)) { return null; }

		const ageMs = now - updatedMs;
		// Negative ages (clock skew) count as expired so the value gets recomputed
		const fresh = ageMs >= 0 && ageMs <= ttlMinutes * 60_000;

		return { entry: data, fresh };
	} catch {
		return null;
	}
}

/** Persist the segment output to the cache file. Best-effort — never throws. */
function writeSegmentCache(entry: SegmentCacheFile): void {
	try {
		mkdirPrivateSync(segmentCacheDir());
		writeFileAtomic(segmentCachePath(), JSON.stringify(entry));
	} catch {
		// Best-effort: cache write failures must not crash the prompt
	}
}

/** True when a process with this PID is running. EPERM means it exists but belongs to someone else. */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) { return false; }
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

interface LockSnapshot {
	content: string;
	mtimeMs: number;
}

function readLock(lockPath: string): LockSnapshot | null {
	let fd: number | undefined;
	try {
		fd = fs.openSync(lockPath, 'r');
		const { mtimeMs } = fs.fstatSync(fd);
		return { content: fs.readFileSync(fd, 'utf-8'), mtimeMs };
	} catch {
		return null;
	} finally {
		if (fd !== undefined) { fs.closeSync(fd); }
	}
}

/**
 * A lock is abandoned when the PID it names is no longer running, or when it is older than
 * maxAgeMs (guards against PID reuse). A lock without a readable PID (still being written)
 * only counts as abandoned once it is older than a few seconds.
 */
function isLockAbandoned(lock: LockSnapshot, maxAgeMs: number, now: number, isAlive: (pid: number) => boolean): boolean {
	const ageMs = now - lock.mtimeMs;
	if (ageMs > maxAgeMs) { return true; }
	const pid = Number.parseInt(lock.content, 10);
	if (!Number.isInteger(pid) || pid <= 0) { return ageMs > 5_000; }
	return !isAlive(pid);
}

/**
 * Remove an abandoned lock so that exactly one caller can take it over. The lock is first
 * renamed to a unique name (only one rename of the same file succeeds), and the renamed file
 * is checked to still be the lock judged abandoned; if a fresh lock was renamed by mistake it
 * is put back with linkSync, which fails rather than overwrite a lock created in the meantime.
 */
function removeAbandonedLock(lockPath: string, judged: LockSnapshot): boolean {
	const claimed = `${lockPath}.${process.pid}.${Date.now()}.stale`;
	try {
		fs.renameSync(lockPath, claimed);
	} catch {
		return false;
	}
	const renamed = readLock(claimed);
	if (!renamed || renamed.content !== judged.content || renamed.mtimeMs !== judged.mtimeMs) {
		try { fs.linkSync(claimed, lockPath); } catch { /* a newer lock exists; leave it */ }
		fs.rmSync(claimed, { force: true });
		return false;
	}
	fs.rmSync(claimed, { force: true });
	return true;
}

export interface LockOptions {
	maxAgeMs?: number;
	now?: number;
	isAlive?: (pid: number) => boolean;
	ownerPid?: number;
}

/**
 * Atomically create the refresh lock, recording ownerPid in it. Returns false when another
 * live refresh holds it. Abandoned locks (owner process gone, or older than maxAgeMs) are taken over.
 */
export function tryAcquireRefreshLock(lockPath: string = segmentLockPath(), options: LockOptions = {}): boolean {
	const maxAgeMs = options.maxAgeMs ?? REFRESH_LOCK_MAX_AGE_MS;
	const isAlive = options.isAlive ?? isProcessAlive;
	const ownerPid = options.ownerPid ?? process.pid;
	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	} catch {
		return false;
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			fs.writeFileSync(lockPath, String(ownerPid), { flag: 'wx' });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { return false; }
		}
		const lock = readLock(lockPath);
		if (lock && !isLockAbandoned(lock, maxAgeMs, options.now ?? Date.now(), isAlive)) { return false; }
		if (lock && !removeAbandonedLock(lockPath, lock)) { return false; }
	}
	return false;
}

/** Hand a held lock over to another process (e.g. the detached refresh worker). */
function transferRefreshLock(newOwnerPid: number, lockPath: string = segmentLockPath()): void {
	try {
		fs.writeFileSync(lockPath, String(newOwnerPid));
	} catch {
		// If this fails the lock still names our PID and is taken over once we exit
	}
}

/** Remove the refresh lock if it is still owned by ownerPid. Best-effort — never throws. */
export function releaseRefreshLock(lockPath: string = segmentLockPath(), ownerPid: number = process.pid): void {
	try {
		if (fs.readFileSync(lockPath, 'utf-8').trim() !== String(ownerPid)) { return; }
		fs.rmSync(lockPath, { force: true });
	} catch {
		// Best-effort: a leftover lock is taken over once its owner process is gone
	}
}

/**
 * Start a detached `segment --background-refresh` process that recomputes the cache and then
 * releases the lock. The caller must already hold the lock; ownership moves to the child.
 * Returns false if spawning failed.
 */
function spawnBackgroundRefresh(globalArgs: string[]): boolean {
	try {
		const child = spawn(process.execPath, [process.argv[1], ...globalArgs, 'segment', '--background-refresh'], {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
		});
		if (child.pid === undefined) { return false; }
		transferRefreshLock(child.pid);
		child.unref();
		return true;
	} catch {
		return false;
	}
}

/** Lower this process's CPU priority so a background refresh yields to interactive work. */
function lowerOwnPriority(): void {
	try {
		os.setPriority(os.constants.priority.PRIORITY_LOW);
	} catch {
		// Not permitted on some systems; the refresh still runs at normal priority
	}
}

/** Structured JSON payload emitted by `--json`. Same fields whether served from cache or freshly computed. */
export function buildJsonPayload(entry: SegmentCacheFile, cached: boolean): string {
	return JSON.stringify({
		today: entry.todayTokens,
		month: entry.thisMonthTokens,
		last30Days: entry.last30DaysTokens,
		todayFormatted: formatTokens(entry.todayTokens),
		monthFormatted: formatTokens(entry.thisMonthTokens),
		last30DaysFormatted: formatTokens(entry.last30DaysTokens),
		formatted: entry.formatted,
		budget: entry.budget ?? null,
		updatedAt: entry.updatedAt,
		cached,
	});
}

interface SegmentOptions {
	ttl?: string;
	refresh?: boolean;
	hideZero?: boolean;
	json?: boolean;
	backgroundRefresh?: boolean;
}

/** Write the final segment output (JSON or formatted string), unless --hide-zero suppresses it. */
function emitSegment(entry: SegmentCacheFile, options: SegmentOptions, cached: boolean): void {
	if (options.hideZero && entry.todayTokens === 0 && entry.last30DaysTokens === 0) {
		return;
	}
	process.stdout.write(options.json ? buildJsonPayload(entry, cached) : entry.formatted);
}

// ── Optional API mode: read the segment from a running `serve` instance ─────
//
// When AI_ENGINEERING_FLUENCY_API_URL and AI_ENGINEERING_FLUENCY_API_TOKEN point at a running
// `ai-engineering-fluency serve` instance (see docs/features/LOCAL-API.md), `segment` asks it for
// the slim `/usage?fields=…` payload instead of parsing session files in this short-lived process.
// The fetch has a short timeout and ANY failure falls back to the local path below — the prompt
// must never break because the API is down, slow or misconfigured.

export const SEGMENT_API_URL_ENV = 'AI_ENGINEERING_FLUENCY_API_URL';
export const SEGMENT_API_TOKEN_ENV = 'AI_ENGINEERING_FLUENCY_API_TOKEN';
export const SEGMENT_API_TIMEOUT_MS_ENV = 'AI_ENGINEERING_FLUENCY_API_TIMEOUT_MS';
/** Default fetch timeout: the segment runs on the prompt path, so it must never hang. */
export const DEFAULT_SEGMENT_API_TIMEOUT_MS = 1_500;
/**
 * The slim `/usage?fields=` the segment asks for. `lastUpdated` distinguishes "the server has a
 * parsed snapshot" from the documented empty-machine payload (`/usage` returns `{}` when no
 * session files exist, which the segment maps to zeros); `budget` is taken whole so the formatted
 * string can append `spent / budget`.
 */
export const SEGMENT_API_FIELDS = 'today.tokens,month.tokens,last30Days.tokens,lastUpdated,budget';

/** Where to reach a running `serve` instance, plus the bearer token and fetch timeout. */
export interface SegmentApiSource {
	url: string;
	token: string;
	timeoutMs: number;
}

/**
 * Reads the API mode config from the environment. Returns null when API mode is off (either var
 * missing) or the URL is not a usable http(s) URL — in both cases the segment uses the local path.
 */
export function segmentApiSourceFromEnv(env: NodeJS.ProcessEnv = process.env): SegmentApiSource | null {
	const rawUrl = env[SEGMENT_API_URL_ENV]?.trim();
	const token = env[SEGMENT_API_TOKEN_ENV]?.trim();
	if (!rawUrl || !token) { return null; }
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') { return null; }
	const rawTimeout = Number(env[SEGMENT_API_TIMEOUT_MS_ENV]);
	const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
		? Math.min(rawTimeout, 60_000)
		: DEFAULT_SEGMENT_API_TIMEOUT_MS;
	// No trailing slash, so `${url}/usage` below joins correctly.
	return { url: parsed.toString().replace(/\/+$/, ''), token, timeoutMs };
}

/** Builds the cache entry (formatted string + budget suffix) from the three token totals. */
function buildSegmentEntry(todayTokens: number, thisMonthTokens: number, last30DaysTokens: number, budget: BudgetStatus | null, updatedAt: string): SegmentCacheFile {
	const base = `${formatTokens(todayTokens)} today · ${formatTokens(thisMonthTokens)} month · ${formatTokens(last30DaysTokens)} 30d`;
	return {
		updatedAt,
		formatted: budget ? `${base} · ${formatBudgetProgress(budget)}` : base,
		todayTokens,
		thisMonthTokens,
		last30DaysTokens,
		budget,
	};
}

/** Coerces a `?fields=` value to a finite, non-negative token count; undefined when absent/invalid. */
function apiTokenCount(value: unknown): number | undefined {
	if (value === undefined || value === null) { return undefined; }
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The `tokens` field of one period object in the filtered /usage payload. */
function apiPeriodTokens(data: Record<string, unknown>, period: string): number | undefined {
	const p = data[period];
	if (typeof p !== 'object' || p === null || Array.isArray(p)) { return undefined; }
	return apiTokenCount((p as Record<string, unknown>).tokens);
}

/** The token totals + budget + timestamp extracted from one filtered /usage envelope. */
interface ApiUsageValues {
	todayTokens: number;
	monthTokens: number;
	last30DaysTokens: number;
	budget: BudgetStatus | null;
	updatedAt: string;
}

/**
 * Validates one `/usage?fields=…` envelope and extracts the values the segment needs. Throws on a
 * malformed body; the documented empty-machine payload (`data: {}`) maps to zeros.
 */
function parseApiUsageEnvelope(envelope: unknown): ApiUsageValues {
	if (typeof envelope !== 'object' || envelope === null) {
		throw new Error('serve API response is not an object');
	}
	const { generatedAt, data } = envelope as { generatedAt?: unknown; data?: unknown };
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		throw new Error('serve API response has no data object');
	}
	const record = data as Record<string, unknown>;
	// Re-serialized rather than copied, so only a well-formed timestamp reaches the cache file.
	const generatedMs = typeof generatedAt === 'string' ? Date.parse(generatedAt) : Number.NaN;
	const updatedAt = new Date(Number.isNaN(generatedMs) ? Date.now() : generatedMs).toISOString();

	// Documented empty-machine payload: /usage returns {} when no session files were found.
	if (Object.keys(record).length === 0) {
		return { todayTokens: 0, monthTokens: 0, last30DaysTokens: 0, budget: null, updatedAt };
	}
	if (typeof record.lastUpdated !== 'string') {
		throw new Error('serve API /usage payload is missing lastUpdated');
	}
	const todayTokens = apiPeriodTokens(record, 'today');
	const monthTokens = apiPeriodTokens(record, 'month');
	const last30DaysTokens = apiPeriodTokens(record, 'last30Days');
	if (todayTokens === undefined || monthTokens === undefined || last30DaysTokens === undefined) {
		throw new Error('serve API /usage payload is missing period token counts');
	}
	// A budget that fails validation (e.g. a value a newer server added) is dropped, not fatal:
	// the token totals are still good, so the segment just shows them without the budget suffix.
	let budget: BudgetStatus | null = null;
	if (record.budget !== undefined && record.budget !== null) {
		try {
			budget = parseApiBudget(record.budget);
		} catch {
			budget = null;
		}
	}
	return { todayTokens, monthTokens, last30DaysTokens, budget, updatedAt };
}

/** Picks one of the allowed string values, or throws: the API value is never copied as-is. */
function apiEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
	const match = allowed.find((candidate) => candidate === value);
	if (match === undefined) { throw new Error(`serve API budget field ${field} is malformed`); }
	return match;
}

/** A finite number from the API, or throws. */
function apiNumber(value: unknown, field: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) { throw new Error(`serve API budget field ${field} is malformed`); }
	return value;
}

/**
 * Rebuilds the budget from the known BudgetStatus fields only. The entry is persisted to the
 * segment cache file, so a server response must not put unchecked values or extra keys on disk.
 */
function parseApiBudget(value: unknown): BudgetStatus {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('serve API budget field is malformed');
	}
	const b = value as Record<string, unknown>;
	const monthKey = typeof b.monthKey === 'string' ? /^(\d{4})-(\d{2})$/.exec(b.monthKey) : null;
	if (!monthKey) { throw new Error('serve API budget field monthKey is malformed'); }
	return {
		kind: apiEnum(b.kind, ['tokens', 'cost'] as const, 'kind'),
		unit: apiEnum(b.unit, ['tokens', 'USD'] as const, 'unit'),
		limit: apiNumber(b.limit, 'limit'),
		spent: apiNumber(b.spent, 'spent'),
		pct: apiNumber(b.pct, 'pct'),
		state: apiEnum(b.state, ['ok', 'warning', 'exceeded'] as const, 'state'),
		warningThresholdPct: apiNumber(b.warningThresholdPct, 'warningThresholdPct'),
		exceededThresholdPct: apiNumber(b.exceededThresholdPct, 'exceededThresholdPct'),
		period: apiEnum(b.period, ['month'] as const, 'period'),
		monthKey: `${monthKey[1]}-${monthKey[2]}`,
	};
}

/**
 * Fetches the slim `/usage` payload from a running `serve` instance and maps it to a segment cache
 * entry. Throws on any HTTP error, timeout, malformed body or missing field — callers fall back to
 * the local path, so this never needs to be caught for the prompt's sake (see
 * tryFetchSegmentEntryFromApi).
 */
export async function fetchSegmentEntryFromApi(source: SegmentApiSource, fetchImpl: typeof fetch = fetch): Promise<SegmentCacheFile> {
	const target = `${source.url}/usage?fields=${encodeURIComponent(SEGMENT_API_FIELDS)}`;
	const res = await fetchImpl(target, {
		headers: { Authorization: `Bearer ${source.token}` },
		signal: AbortSignal.timeout(source.timeoutMs),
	});
	if (!res.ok) { throw new Error(`serve API responded with HTTP ${res.status}`); }
	const values = parseApiUsageEnvelope(await res.json());
	return buildSegmentEntry(values.todayTokens, values.monthTokens, values.last30DaysTokens, values.budget, values.updatedAt);
}

/**
 * Tries the API source once: resolves to the entry on success and to null on ANY failure (HTTP
 * error, timeout, malformed payload, network error). Never rejects — the segment must never break
 * the prompt because the API is unreachable.
 */
export async function tryFetchSegmentEntryFromApi(source: SegmentApiSource, fetchImpl: typeof fetch = fetch): Promise<SegmentCacheFile | null> {
	try {
		return await fetchSegmentEntryFromApi(source, fetchImpl);
	} catch {
		return null;
	}
}

/** Discover session files and compute today/month/30d token totals plus the budget state (cache-miss path). */
async function computeSegmentEntry(): Promise<SegmentCacheFile> {
	const files = await discoverSessionFiles();
	let todayTokens = 0;
	let thisMonthTokens = 0;
	let last30DaysTokens = 0;
	let budget: BudgetStatus | null = null;

	if (files.length > 0) {
		const stats = await calculateDetailedStats(files);
		todayTokens = stats.today.tokens;
		thisMonthTokens = stats.month.tokens;
		last30DaysTokens = stats.last30Days.tokens;
		budget = computeBudgetStatus(getBudgetConfig(), {
			monthTokens: stats.month.tokens,
			monthCostUsd: stats.month.estimatedCostCopilot ?? 0,
			monthModelUsage: stats.month.modelUsage,
		});
	} else {
		budget = computeBudgetStatus(getBudgetConfig(), { monthTokens: 0, monthCostUsd: 0 });
	}

	return buildSegmentEntry(todayTokens, thisMonthTokens, last30DaysTokens, budget, new Date().toISOString());
}

/** Detached worker: recompute the cache at low priority, then release the lock it was handed. */
async function runBackgroundRefresh(): Promise<void> {
	lowerOwnPriority();
	try {
		writeSegmentCache(await computeSegmentEntry());
	} finally {
		releaseRefreshLock();
	}
}

/** Recompute in this process, emit, and update the cache. */
async function computeAndEmit(options: SegmentOptions): Promise<void> {
	const entry = await computeSegmentEntry();
	writeSegmentCache(entry);
	emitSegment(entry, options, false);
}

/** Normal prompt path: never more than one full scan at a time across all terminals. */
async function serveSegment(options: SegmentOptions, ttl: number, globalArgs: string[]): Promise<void> {
	const cached = readSegmentCache(ttl);
	if (cached) {
		// Serve the cached value right away, even when expired; an expired value is
		// recomputed by one detached process instead of blocking every prompt render
		emitSegment(cached.entry, options, true);
		if (!cached.fresh && tryAcquireRefreshLock() && !spawnBackgroundRefresh(globalArgs)) {
			releaseRefreshLock();
		}
		return;
	}

	// No cached value yet: compute it here unless another refresh is already doing so
	if (!tryAcquireRefreshLock()) { return; }
	try {
		await computeAndEmit(options);
	} finally {
		releaseRefreshLock();
	}
}

export const segmentCommand = new Command('segment')
	.description('Output a compact token usage string for use in oh-my-posh prompt segments. When AI_ENGINEERING_FLUENCY_API_URL and AI_ENGINEERING_FLUENCY_API_TOKEN point at a running `serve` instance, the values are read from its /usage endpoint instead, falling back to the local computation on any error')
	.option('--ttl <minutes>', `Segment cache TTL in minutes (default: ${DEFAULT_TTL_MINUTES})`, `${DEFAULT_TTL_MINUTES}`)
	.option('--refresh', 'Force refresh — bypass the segment output cache')
	.option('--hide-zero', 'Output nothing when both today and 30-day token counts are zero')
	.option('--json', 'Output structured JSON (today/month/30d token counts) instead of the formatted string. Uses the same fast cache as the default output — recommended for custom prompt hooks (e.g. the PowerShell pre-prompt hook) instead of the uncached `usage --json` command.')
	// Internal: run by the detached process that refreshes an expired cache
	.addOption(new Option('--background-refresh').hideHelp())
	.action(async (options: SegmentOptions, command: Command) => {
		if (options.backgroundRefresh) {
			await runBackgroundRefresh();
			return;
		}
		if (options.refresh) {
			// (The preAction hook in cli.ts has already loaded the session file cache)
			await computeAndEmit(options);
			return;
		}

		const parsedTtl = Number(options.ttl);
		const ttl = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : DEFAULT_TTL_MINUTES;
		const globalArgs = command.parent?.opts().cache === false ? ['--no-cache'] : [];

		// Optional API mode: when pointed at a running `serve` instance, read the slim /usage
		// payload from it instead of parsing session files in this process. Any error or timeout
		// falls through to the local path below — the prompt must never break because the API is
		// down, slow or misconfigured. `--refresh` stays local on purpose: it explicitly asks for
		// a local recompute.
		const apiSource = segmentApiSourceFromEnv();
		if (apiSource) {
			const entry = await tryFetchSegmentEntryFromApi(apiSource);
			if (entry) {
				// Keep the on-disk cache warm, so the local fallback still has fresh values if
				// `serve` stops between two prompt renders.
				writeSegmentCache(entry);
				emitSegment(entry, options, true);
				return;
			}
		}

		await serveSegment(options, ttl, globalArgs);
	});
