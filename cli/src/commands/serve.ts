/**
 * `serve` command — a localhost HTTP API that exposes the CLI's JSON payloads, so external
 * tools (Stream Deck buttons, custom widgets, CI steps, Hammerspoon/Alfred scripts, internal
 * dashboards) can poll them instead of shelling out to the CLI per call. See
 * docs/features/LOCAL-API.md.
 *
 * The server is plain node:http (no new dependencies) and every endpoint is a thin wrapper
 * over the same payload builders the CLI commands use (cli/src/commands/payloads.ts over the
 * shared src/ modules) — nothing is reimplemented here.
 *
 * Security model:
 *  - binds 127.0.0.1 by default; a non-loopback --host is refused unless --allow-remote is
 *    passed (with a printed warning), because the data is sensitive;
 *  - every request must send `Authorization: Bearer <token>` — the token is generated randomly
 *    and printed once on start, or set with --token; missing/wrong token → 401;
 *  - no CORS headers are ever sent (no `Access-Control-Allow-Origin`): local/same-origin
 *    tools only;
 *  - read-only over local data: the only mutating endpoint is POST /refresh, which re-parses
 *    local session files (rate-limited). Nothing is ever uploaded anywhere.
 *
 * On top of the polling endpoints, `GET /events` is a Server-Sent Events stream that pushes a
 * `parse` event to every connected client whenever a (re-)parse finishes, and a `session`
 * event when a known session file changes on disk between re-parses, so widgets can refresh
 * live instead of polling. `?fields=a.b,c` on any data endpoint selects just those
 * dot-separated paths out of the payload, for smaller responses.
 */
import { Command, InvalidArgumentError } from 'commander';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import chalk from 'chalk';
import type { ChartDataPayload, DetailedStats, UsageAnalysisStats } from '../../../src/types';
import {
	discoverSessionFiles,
	calculateDetailedStats,
	calculateDailyStats,
	calculateUsageAnalysisStats,
	buildChartPayload,
	recentAnalysisCutoff,
	getCacheStats,
} from '../helpers';
import {
	collectStatsSummary,
	createStatsPayload,
	createDetailsPayload,
	createEmptyChartPayload,
	createEnvironmentalPayload,
	buildFluencyPayload,
	buildUsageAnalysisPayload,
	buildWorkItemsPayload,
} from './payloads';
import { createTranslator } from '../l10n';
import { statSessionFile } from '../sessionProcessing';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const packageJson = require('../../package.json') as { version: string };

/** Default bind address: loopback only, the data is sensitive. */
export const DEFAULT_SERVE_HOST = '127.0.0.1';
export const DEFAULT_SERVE_PORT = 4770;
/** Minimum time between two POST /refresh re-parses. */
export const DEFAULT_MIN_REFRESH_INTERVAL_MS = 5_000;
export const DEFAULT_RECENT_SESSIONS_LIMIT = 10;
export const MAX_RECENT_SESSIONS_LIMIT = 200;
/** Request bodies are never used; anything larger than this is refused. */
const MAX_BODY_BYTES = 1024;
/** SSE keepalive comment interval, so proxies and clients do not drop idle streams. */
const SSE_KEEPALIVE_MS = 25_000;
/** SSE reconnect hint sent to clients (milliseconds). */
const SSE_RETRY_MS = 3_000;
/** How often discovered session files are re-stat'ed for `session` SSE events. 0 disables. */
export const DEFAULT_WATCH_INTERVAL_MS = 10_000;
/** Cap on the file paths listed in one `session` event. */
const MAX_SESSION_EVENT_FILES = 20;

/** Thrown when a non-loopback host is requested without --allow-remote. */
export class ServeHostRefusedError extends Error {
	constructor(readonly host: string) {
		super(`refusing to bind non-loopback host "${host}" without --allow-remote`);
		this.name = 'ServeHostRefusedError';
	}
}

/** True for hosts only this machine can reach: 127.0.0.0/8, ::1 and localhost. */
export function isLoopbackHost(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
	return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

/** Random bearer token, printed once on start and never persisted. */
export function generateToken(): string {
	return crypto.randomBytes(24).toString('base64url');
}

// ── Data snapshot ───────────────────────────────────────────────────────────

/** mtime+size of a session file at the last parse, the watcher's change baseline. */
export interface FileStamp {
	mtimeMs: number;
	size: number;
}

/**
 * One parse of the local session files: the payloads the cheap endpoints serve directly plus
 * the raw stats the lazily-built endpoints (fluency, usage-analysis, work-items) draw on.
 */
interface CoreSnapshot {
	lastParse: Date;
	files: string[];
	detailedStats: DetailedStats;
	usageStats: UsageAnalysisStats;
	/** `stats --json` payload ({} when no files, like the command). */
	stats: unknown;
	/** `usage --json` payload ({} when no files, like the command). */
	details: unknown;
	chart: ChartDataPayload;
	/** File stamps recorded during this parse, baseline for the `session` SSE watcher. */
	fileStamps: ReadonlyMap<string, FileStamp>;
}

async function computeCoreSnapshot(): Promise<CoreSnapshot> {
	const now = new Date();
	const files = await discoverSessionFiles();
	// Same computations the `all` command runs in parallel; the in-memory CLI session cache
	// means each file is parsed once even though all of them iterate the same file list.
	const [summary, detailedStats, usageStats, dailyStats] = await Promise.all([
		collectStatsSummary(files),
		calculateDetailedStats(files),
		calculateUsageAnalysisStats(files),
		calculateDailyStats(files, false, { enrichSince: recentAnalysisCutoff() }),
	]);
	// One stat per file (DB virtual paths resolved through their adapter), recorded as the
	// watcher's baseline. The parse itself already stats every file several times.
	const fileStamps = new Map<string, FileStamp>();
	await Promise.all(files.map(async file => {
		try {
			const stats = await statSessionFile(file);
			fileStamps.set(file, { mtimeMs: stats.mtimeMs, size: stats.size });
		} catch { /* unreadable now; the watcher reports it as changed on its next tick */ }
	}));
	return {
		lastParse: now,
		files,
		detailedStats,
		usageStats,
		stats: files.length === 0 ? {} : createStatsPayload(summary),
		details: files.length === 0 ? {} : createDetailsPayload(detailedStats),
		chart: files.length === 0 ? createEmptyChartPayload(now) : buildChartPayload(dailyStats),
		fileStamps,
	};
}

export type RefreshResult =
	| { status: 'ok'; lastParse: string }
	| { status: 'in-progress' }
	| { status: 'rate-limited'; retryAfterMs: number }
	| { status: 'error'; error: string };

/**
 * Holds the current snapshot. Computing it is single-flight, so every endpoint polling at
 * once shares one parse; POST /refresh recomputes it (rate-limited) and drops the lazily
 * built payloads.
 */
class ServeDataStore {
	private corePromise: Promise<CoreSnapshot> | null = null;
	private readonly lazy = new Map<string, Promise<unknown>>();
	private readonly eventListeners = new Set<(event: string, data: unknown) => void>();
	private refreshInFlight: Promise<RefreshResult> | null = null;
	private lastRefreshStartedAt = 0;
	private stamps = new Map<string, FileStamp>();
	lastParse: Date | null = null;
	lastError: string | null = null;

	constructor(private readonly minRefreshIntervalMs: number) {}

	/** Subscribe to SSE events (`parse`, `session`) — the /events hub uses this to push frames. */
	onEvent(listener: (event: string, data: unknown) => void): void {
		this.eventListeners.add(listener);
	}

	offEvent(listener: (event: string, data: unknown) => void): void {
		this.eventListeners.delete(listener);
	}

	/** Broadcast an SSE event to every subscriber; a broken client never breaks the others. */
	emitEvent(event: string, data: unknown): void {
		for (const listener of [...this.eventListeners]) {
			try {
				listener(event, data);
			} catch { /* ignore */ }
		}
	}

	/** The file stamps of the current snapshot — the watcher's baseline. */
	currentStamps(): ReadonlyMap<string, FileStamp> {
		return this.stamps;
	}

	/**
	 * Re-stat every known session file and report which changed (or disappeared) since the
	 * last report. Each change is reported once: the baseline advances to the new stat, and a
	 * POST /refresh resets it to the freshly parsed snapshot. New files are not discovered
	 * here; the next POST /refresh picks them up.
	 */
	async checkForSessionChanges(): Promise<{ changed: string[]; checked: number }> {
		const changed: string[] = [];
		const stamps = this.stamps;
		const checked = stamps.size;
		await Promise.all([...stamps.entries()].map(async ([file, stamp]) => {
			try {
				const stats = await statSessionFile(file);
				if (stats.mtimeMs !== stamp.mtimeMs || stats.size !== stamp.size) {
					changed.push(file);
					stamps.set(file, { mtimeMs: stats.mtimeMs, size: stats.size });
				}
			} catch {
				changed.push(file); // unreadable or deleted since the last report
				stamps.delete(file);
			}
		}));
		return { changed, checked };
	}

	snapshot(): Promise<CoreSnapshot> {
		return this.corePromise ?? this.startCompute();
	}

	/** Resolves once the initial parse has settled (either way), so callers can wait for it. */
	whenReady(): Promise<void> {
		return this.snapshot().then(() => undefined, () => undefined);
	}

	/** Memoized per-endpoint payload (fluency, usage-analysis, work-items); dropped on refresh. */
	async lazyPayload<T>(key: string, build: (core: CoreSnapshot) => Promise<T>): Promise<T> {
		const core = await this.snapshot();
		let pending = this.lazy.get(key) as Promise<T> | undefined;
		if (!pending) {
			pending = build(core);
			this.lazy.set(key, pending);
			pending.catch(() => {
				if (this.lazy.get(key) === pending) { this.lazy.delete(key); }
			});
		}
		return pending;
	}

	private startCompute(): Promise<CoreSnapshot> {
		const promise = computeCoreSnapshot().then(core => {
			if (this.corePromise === promise) {
				this.lastParse = core.lastParse;
				this.lazy.clear();
				this.stamps = new Map(core.fileStamps);
				this.emitEvent('parse', {
					lastParse: core.lastParse.toISOString(),
					files: core.files.length,
					generatedAt: new Date().toISOString(),
				});
			}
			this.lastError = null;
			return core;
		}).catch((err: unknown) => {
			if (this.corePromise === promise) { this.corePromise = null; }
			this.lastError = err instanceof Error ? err.message : String(err);
			throw err;
		});
		this.corePromise = promise;
		return promise;
	}

	/** Re-discover and re-parse the local session files. Rate-limited; single-flight. */
	refresh(): Promise<RefreshResult> {
		if (this.refreshInFlight) { return Promise.resolve({ status: 'in-progress' }); }
		const now = Date.now();
		const elapsed = now - this.lastRefreshStartedAt;
		if (this.lastRefreshStartedAt > 0 && elapsed < this.minRefreshIntervalMs) {
			return Promise.resolve({ status: 'rate-limited', retryAfterMs: this.minRefreshIntervalMs - elapsed });
		}
		this.lastRefreshStartedAt = now;
		this.refreshInFlight = (async (): Promise<RefreshResult> => {
			try {
				const core = await this.startCompute();
				return { status: 'ok', lastParse: core.lastParse.toISOString() };
			} catch (err) {
				return { status: 'error', error: err instanceof Error ? err.message : String(err) };
			} finally {
				this.refreshInFlight = null;
			}
		})();
		return this.refreshInFlight;
	}
}

// ── HTTP plumbing ───────────────────────────────────────────────────────────

/** An error that maps to a specific HTTP status in the route handler. */
class HttpError extends Error {
	constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
		super(message);
		this.name = 'HttpError';
	}
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(payload),
		// The data is sensitive: no caching, no MIME sniffing — and deliberately NO
		// Access-Control-Allow-Origin, so no wildcard CORS (local/same-origin tools only).
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		...extraHeaders,
	});
	res.end(payload);
}

/** Bearer-token check, constant-time so the token length is not leaked by timing. */
function isAuthorized(req: http.IncomingMessage, token: string): boolean {
	const header = req.headers.authorization;
	if (typeof header !== 'string') { return false; }
	// Plain string ops instead of a regex on the raw header: no backtracking on user input.
	const trimmed = header.trim();
	const prefix = 'bearer ';
	if (trimmed.length <= prefix.length || trimmed.slice(0, prefix.length).toLowerCase() !== prefix) { return false; }
	const presented = Buffer.from(trimmed.slice(prefix.length).trim(), 'utf8');
	const expected = Buffer.from(token, 'utf8');
	return presented.length === expected.length && crypto.timingSafeEqual(presented, expected);
}

/** Bodies are never read; drain (bounded) so keep-alive sockets can be reused. */
async function drainBody(req: http.IncomingMessage): Promise<boolean> {
	let size = 0;
	try {
		for await (const chunk of req) {
			size += (chunk as Buffer).length;
			if (size > MAX_BODY_BYTES) { return false; }
		}
	} catch {
		// Client went away mid-body; the response below still goes out
	}
	return true;
}

function normalizePathname(pathname: string): string {
	if (pathname.length > 1) { return pathname.replace(/\/+$/, ''); }
	return pathname;
}

function parseRecentLimit(raw: string | null): number {
	if (raw === null || raw === '') { return DEFAULT_RECENT_SESSIONS_LIMIT; }
	if (!/^\d+$/.test(raw)) { throw new HttpError(400, 'invalid limit', { limit: raw }); }
	const value = Number(raw);
	if (value < 1) { throw new HttpError(400, 'invalid limit', { limit: raw }); }
	return Math.min(value, MAX_RECENT_SESSIONS_LIMIT);
}

// ── ?fields= payload filter ─────────────────────────────────────────────────

/**
 * Selects dot-separated paths out of a payload, e.g. `?fields=today.tokens,last30Days.tokens`
 * turns the `/usage` payload into `{ today: { tokens }, last30Days: { tokens } }`. Numeric
 * segments index arrays (`sessions.0.totalTokens`). Unknown paths are ignored (so a newer
 * payload field name never breaks an older widget); non-object payloads pass through
 * unchanged. Exported for tests.
 */
export function applyFields(data: unknown, fieldsParam: string): unknown {
	const paths = fieldsParam.split(',').map(p => p.trim()).filter(p => p.length > 0);
	if (paths.length === 0) { throw new HttpError(400, 'invalid fields', { fields: fieldsParam }); }
	// Validate every segment before any computed write: safe charset + no prototype keys.
	// Negative lookahead: provably cannot match __proto__/constructor/prototype,
	// which makes the regex a recognised sanitizer for computed property writes.
	const SAFE_SEGMENT = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]{1,64}$/;
	for (const path of paths) {
		for (const segment of path.split('.')) {
			if (!SAFE_SEGMENT.test(segment) || isUnsafeKey(segment)) {
				throw new HttpError(400, 'invalid fields', { fields: fieldsParam });
			}
		}
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) { return data; }
	const out: Record<string, unknown> = {};
	for (const path of paths) {
		const segments = path.split('.');
		const value = getPath(data, segments);
		if (value !== undefined) { setPath(out, segments, value); }
	}
	return out;
}

/** True for property names that would mutate or traverse an object's prototype. Literal
 * comparisons (not a Set lookup) so static analysis recognises them as sanitizers. */
function isUnsafeKey(segment: string): boolean {
	return segment === '__proto__' || segment === 'constructor' || segment === 'prototype';
}

function getPath(value: unknown, segments: string[]): unknown {
	let current = value;
	for (const segment of segments) {
		if (current === null || typeof current !== 'object') { return undefined; }
		if (isUnsafeKey(segment)) { return undefined; }
		current = Array.isArray(current)
			? (/^\d+$/.test(segment) ? current[Number(segment)] : undefined)
			: (current as Record<string, unknown>)[segment];
	}
	return current;
}

function setPath(target: Record<string, unknown>, segments: string[], value: unknown): void {
	let current: Record<string, unknown> | unknown[] = target;
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i];
		const existing = childOf(current, segment);
		if (existing === undefined || existing === null || typeof existing !== 'object') {
			const child: Record<string, unknown> | unknown[] = /^\d+$/.test(segments[i + 1]) ? [] : {};
			setChild(current, segment, child);
			current = child;
		} else {
			current = existing as Record<string, unknown> | unknown[];
		}
	}
	setChild(current, segments[segments.length - 1], value);
}

function childOf(container: Record<string, unknown> | unknown[], segment: string): unknown {
	if (isUnsafeKey(segment)) { return undefined; }
	return Array.isArray(container) ? container[Number(segment)] : container[segment];
}

function setChild(container: Record<string, unknown> | unknown[], segment: string, value: unknown): void {
	if (Array.isArray(container)) {
		const index = Number(segment);
		while (container.length <= index) { container.push(undefined); }
		container[index] = value;
	} else {
		// defineProperty (unlike `obj[key] = v`) never triggers the __proto__ setter, so a
		// hostile segment cannot pollute Object.prototype even if it slips past validation.
		Object.defineProperty(container, segment, { value, writable: true, enumerable: true, configurable: true });
	}
}

function sendEnvelope(res: http.ServerResponse, store: ServeDataStore, data: unknown): void {
	sendJson(res, 200, {
		generatedAt: new Date().toISOString(),
		lastParse: store.lastParse ? store.lastParse.toISOString() : null,
		cache: { ...getCacheStats() },
		data,
	});
}

function healthBody(store: ServeDataStore, version: string, watchIntervalMs: number): Record<string, unknown> {
	return {
		status: store.lastError ? 'error' : 'ok',
		version,
		lastParse: store.lastParse ? store.lastParse.toISOString() : null,
		parseError: store.lastError,
		generatedAt: new Date().toISOString(),
		watch: { enabled: watchIntervalMs > 0, intervalMs: watchIntervalMs },
		endpoints: [
			'GET /health', 'GET /stats', 'GET /usage', 'GET /fluency', 'GET /environmental',
			'GET /work-items', 'GET /chart', 'GET /usage-analysis', 'GET /sessions/recent?limit=N',
			'GET /events (SSE)', 'POST /refresh',
		],
	};
}

// ── Endpoints (thin wrappers over the shared payload builders) ──────────────

async function fluencyData(store: ServeDataStore): Promise<unknown> {
	const core = await store.snapshot();
	// `fluency --json` prints {} when no session files were found; keep that empty payload.
	if (core.files.length === 0) { return {}; }
	return store.lazyPayload('fluency', c => buildFluencyPayload(c.files, c.usageStats));
}

function recentSessionsData(core: CoreSnapshot, url: URL): unknown {
	const limit = parseRecentLimit(url.searchParams.get('limit'));
	const all = core.usageStats.recentSessions?.last30 ?? [];
	const sessions = [...all].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)).slice(0, limit);
	return { sessions, total: all.length, limit };
}

async function routeData(pathname: string, url: URL, store: ServeDataStore): Promise<unknown> {
	switch (pathname) {
		case '/stats':
			return (await store.snapshot()).stats;
		case '/usage':
			// Same payload as `usage --json`; like the CLI, the JSON form always includes the
			// per-model and cost breakdowns, so ?models&cost are accepted for parity.
			return (await store.snapshot()).details;
		case '/chart':
			return (await store.snapshot()).chart;
		case '/environmental':
			return createEnvironmentalPayload((await store.snapshot()).detailedStats);
		case '/fluency':
			return fluencyData(store);
		case '/usage-analysis':
			// No repeated-tasks report: it carries prompt text.
			return store.lazyPayload('usage-analysis', core => buildUsageAnalysisPayload(core.files, core.usageStats));
		case '/work-items':
			return store.lazyPayload('work-items', core => buildWorkItemsPayload(core.files));
		case '/sessions/recent':
			return recentSessionsData(await store.snapshot(), url);
		default:
			throw new HttpError(404, 'not found', { path: pathname });
	}
}

async function handleRefresh(res: http.ServerResponse, store: ServeDataStore, method: string): Promise<void> {
	if (method !== 'POST') {
		sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
		return;
	}
	const result = await store.refresh();
	const status = result.status === 'ok' ? 200
		: result.status === 'in-progress' ? 202
			: result.status === 'rate-limited' ? 429
				: 500;
	sendJson(res, status, { generatedAt: new Date().toISOString(), ...result });
}

// ── SSE stream: GET /events ─────────────────────────────────────────────────

/** Everything the request handler needs, bundled so signatures stay short. */
interface ServeContext {
	store: ServeDataStore;
	token: string;
	version: string;
	/** Open SSE response streams; the keepalive timer writes a comment to each. */
	sseClients: Set<http.ServerResponse>;
	/** Session-file watch interval in ms (0 = disabled); reported by /health. */
	watchIntervalMs: number;
}

/** Writes one SSE frame; a dead socket is ignored, never thrown. */
function writeSseEvent(res: http.ServerResponse, event: string, data: unknown): void {
	if (res.writableEnded || res.destroyed) { return; }
	try {
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	} catch { /* socket died mid-write */ }
}

/**
 * `GET /events` — Server-Sent Events. Sends a `hello` event immediately, then a `parse` event
 * to every connected client each time a (re-)parse finishes, and a `session` event whenever
 * the file watcher sees a known session file change on disk, so widgets refresh live instead
 * of polling. Auth is the same bearer header as every other endpoint (browser `EventSource`
 * cannot send it — and there is no CORS — so this stream is for local tools that can set
 * headers: curl -N, fetch, Hammerspoon, ...).
 */
function handleEvents(req: http.IncomingMessage, res: http.ServerResponse, ctx: ServeContext): void {
	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		// Same posture as the JSON endpoints: no caching, no sniffing, and deliberately NO
		// Access-Control-Allow-Origin.
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
		'Connection': 'keep-alive',
	});
	res.flushHeaders();
	res.write(`retry: ${SSE_RETRY_MS}\n\n`);
	writeSseEvent(res, 'hello', {
		status: ctx.store.lastError ? 'error' : 'ok',
		version: ctx.version,
		lastParse: ctx.store.lastParse ? ctx.store.lastParse.toISOString() : null,
		watch: { enabled: ctx.watchIntervalMs > 0, intervalMs: ctx.watchIntervalMs },
		generatedAt: new Date().toISOString(),
	});

	const listener = (event: string, data: unknown): void => {
		writeSseEvent(res, event, data);
	};
	ctx.store.onEvent(listener);
	ctx.sseClients.add(res);
	const cleanup = (): void => {
		ctx.store.offEvent(listener);
		ctx.sseClients.delete(res);
	};
	req.on('close', cleanup);
	res.on('close', cleanup);
}

async function handleRequest(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	ctx: ServeContext,
): Promise<void> {
	// Every request — even unknown routes — must present the bearer token.
	if (!isAuthorized(req, ctx.token)) {
		sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="ai-engineering-fluency"' });
		return;
	}

	let url: URL;
	try {
		url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
	} catch {
		sendJson(res, 400, { error: 'bad request' });
		return;
	}
	const pathname = normalizePathname(url.pathname);

	if (!(await drainBody(req))) {
		sendJson(res, 413, { error: 'payload too large' }, { Connection: 'close' });
		return;
	}

	const method = req.method ?? 'GET';
	if (pathname === '/refresh') {
		await handleRefresh(res, ctx.store, method);
		return;
	}
	if (method !== 'GET') {
		sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
		return;
	}
	if (pathname === '/health') {
		sendJson(res, 200, healthBody(ctx.store, ctx.version, ctx.watchIntervalMs));
		return;
	}
	if (pathname === '/events') {
		handleEvents(req, res, ctx);
		return;
	}

	try {
		let data = await routeData(pathname, url, ctx.store);
		const fields = url.searchParams.get('fields');
		if (fields !== null) { data = applyFields(data, fields); }
		sendEnvelope(res, ctx.store, data);
	} catch (err) {
		if (err instanceof HttpError) {
			sendJson(res, err.status, { generatedAt: new Date().toISOString(), error: err.message, ...err.extra });
		} else {
			// Log the real error server-side; never send err.message/stack to the client.
			console.error('[serve] failed to build payload:', err);
			sendJson(res, 500, {
				generatedAt: new Date().toISOString(),
				error: 'failed to build payload',
			});
		}
	}
}

// ── Server factory (exported for tests) ─────────────────────────────────────

export interface ServeServerOptions {
	/** Bind address; default 127.0.0.1. Non-loopback requires allowRemote. */
	host?: string;
	/** Port; default 4770. 0 picks a free (ephemeral) port. */
	port?: number;
	/** Bearer token; default randomly generated. */
	token?: string;
	/** Must be true to bind a non-loopback host. */
	allowRemote?: boolean;
	/** Minimum milliseconds between two POST /refresh re-parses. */
	minRefreshIntervalMs?: number;
	/**
	 * Milliseconds between session-file change checks that drive `session` SSE events.
	 * Default 10000; 0 disables the watcher.
	 */
	watchIntervalMs?: number;
}

export interface ServeServerHandle {
	server: http.Server;
	host: string;
	/** The actually bound port (differs from the requested one when port 0 was used). */
	port: number;
	token: string;
	url: string;
	lastParse(): Date | null;
	refresh(): Promise<RefreshResult>;
	/** Resolves once the initial parse has settled (either way). */
	whenReady(): Promise<void>;
	close(): Promise<void>;
}

/**
 * Session-file watcher: re-stat the files of the last parse every `watchIntervalMs` and
 * broadcast a `session` SSE event when any changed (or disappeared). New files are only
 * picked up by a POST /refresh. Ticks never overlap. Returns the timer (0 disables).
 */
function startSessionWatcher(store: ServeDataStore, watchIntervalMs: number): NodeJS.Timeout | null {
	if (watchIntervalMs <= 0) { return null; }
	let running = false;
	const timer = setInterval(() => {
		if (running) { return; }
		running = true;
		store.checkForSessionChanges()
			.then(({ changed, checked }) => {
				if (changed.length === 0) { return; }
				store.emitEvent('session', {
					changed: changed.length,
					files: changed.slice(0, MAX_SESSION_EVENT_FILES),
					checked,
					lastParse: store.lastParse ? store.lastParse.toISOString() : null,
					generatedAt: new Date().toISOString(),
				});
			})
			.catch(() => { /* a failed tick is skipped; the next one retries */ })
			.finally(() => { running = false; });
	}, watchIntervalMs);
	timer.unref();
	return timer;
}

export async function startServeServer(options: ServeServerOptions = {}): Promise<ServeServerHandle> {
	const host = options.host ?? DEFAULT_SERVE_HOST;
	if (!isLoopbackHost(host) && options.allowRemote !== true) {
		throw new ServeHostRefusedError(host);
	}
	const token = options.token ?? generateToken();
	const store = new ServeDataStore(options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS);
	const version = packageJson.version;
	const watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
	const sseClients = new Set<http.ServerResponse>();
	const ctx: ServeContext = { store, token, version, sseClients, watchIntervalMs };

	const server = http.createServer((req, res) => {
		handleRequest(req, res, ctx).catch((err: unknown) => {
			// Safety net: never leave a request unanswered (e.g. the socket died mid-write).
			try {
				sendJson(res, 500, { error: 'internal error', detail: err instanceof Error ? err.message : String(err) });
			} catch { /* socket already gone */ }
		});
	});

	// SSE keepalive: a comment frame every SSE_KEEPALIVE_MS so idle streams are not dropped.
	const keepAlive = setInterval(() => {
		for (const res of sseClients) {
			if (!res.writableEnded && !res.destroyed) {
				try { res.write(': ping\n\n'); } catch { /* socket died mid-write */ }
			}
		}
	}, SSE_KEEPALIVE_MS);
	keepAlive.unref();

	// Session-file watcher driving `session` SSE events (null when disabled).
	const watchTimer = startSessionWatcher(store, watchIntervalMs);

	const requestedPort = options.port ?? DEFAULT_SERVE_PORT;
	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => { reject(err); };
		server.once('error', onError);
		server.listen(requestedPort, host, () => {
			server.off('error', onError);
			resolve();
		});
	});
	const address = server.address();
	const port = typeof address === 'object' && address !== null ? address.port : requestedPort;

	// Parse once in the background right away; requests await the same single-flight promise.
	void store.whenReady();

	return {
		server,
		host,
		port,
		token,
		url: `http://${host}:${port}`,
		lastParse: () => store.lastParse,
		refresh: () => store.refresh(),
		whenReady: () => store.whenReady(),
		close: () => new Promise<void>((resolve, reject) => {
			clearInterval(keepAlive);
			if (watchTimer) { clearInterval(watchTimer); }
			for (const res of sseClients) {
				try { res.end(); } catch { /* already gone */ }
			}
			sseClients.clear();
			server.closeIdleConnections();
			server.close(err => (err ? reject(err) : resolve()));
		}),
	};
}

// ── Command ─────────────────────────────────────────────────────────────────

function parsePort(value: string): number {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new InvalidArgumentError(`port must be an integer between 0 and 65535, got "${value}"`);
	}
	return port;
}

function parseIntervalMs(value: string): number {
	const ms = Number(value);
	if (!Number.isInteger(ms) || ms < 0) {
		throw new InvalidArgumentError(`interval must be a non-negative integer of milliseconds, got "${value}"`);
	}
	return ms;
}

interface ServeCommandOptions {
	port?: number;
	host?: string;
	token?: string;
	allowRemote?: boolean;
	watchInterval?: number;
}

export const serveCommand = new Command('serve')
	.description('Serve the CLI payloads as JSON over a localhost HTTP API (bearer-token auth) for external tools such as widgets and dashboards')
	.option('-p, --port <port>', `Port to listen on (default: ${DEFAULT_SERVE_PORT}; 0 picks a free port)`, parsePort)
	.option('--host <host>', `Address to bind (default: ${DEFAULT_SERVE_HOST}); a non-loopback host requires --allow-remote`)
	.option('--token <token>', 'Bearer token required on every request (default: randomly generated and printed once on start)')
	.option('--allow-remote', 'Allow binding a non-loopback --host (the data is sensitive; requests still require the token)')
	.option('--watch-interval <ms>', `Re-stat discovered session files every <ms> and push SSE "session" events on GET /events (default: ${DEFAULT_WATCH_INTERVAL_MS}; 0 disables)`, parseIntervalMs)
	.action(async (options: ServeCommandOptions) => {
		const t = createTranslator(Intl.DateTimeFormat().resolvedOptions().locale);
		const host = options.host ?? DEFAULT_SERVE_HOST;
		if (!isLoopbackHost(host) && options.allowRemote !== true) {
			process.stderr.write(`${chalk.yellow(t('serve.hostRefused', host))}\n`);
			process.exitCode = 1;
			return;
		}

		let handle: ServeServerHandle;
		try {
			handle = await startServeServer({
				host,
				port: options.port,
				token: options.token,
				allowRemote: options.allowRemote === true,
				watchIntervalMs: options.watchInterval,
			});
		} catch (err) {
			process.stderr.write(`${chalk.red(err instanceof Error ? err.message : String(err))}\n`);
			process.exitCode = 1;
			return;
		}

		if (!isLoopbackHost(host)) {
			process.stderr.write(`${chalk.yellow(t('serve.remoteWarning', host))}\n`);
		}
		console.log(chalk.bold.cyan(t('serve.banner.listening', handle.url)));
		console.log(chalk.dim(t('serve.banner.token', handle.token)));
		console.log(chalk.dim(t('serve.banner.endpoints')));
		console.log(chalk.dim(t('serve.banner.docs', handle.url)));
		// The HTTP server keeps the process alive; Ctrl+C/SIGTERM save the parse cache and exit
		// through the program's signal hooks.
	});
