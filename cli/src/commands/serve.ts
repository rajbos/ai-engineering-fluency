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
	return {
		lastParse: now,
		files,
		detailedStats,
		usageStats,
		stats: files.length === 0 ? {} : createStatsPayload(summary),
		details: files.length === 0 ? {} : createDetailsPayload(detailedStats),
		chart: files.length === 0 ? createEmptyChartPayload(now) : buildChartPayload(dailyStats),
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
	private refreshInFlight: Promise<RefreshResult> | null = null;
	private lastRefreshStartedAt = 0;
	lastParse: Date | null = null;
	lastError: string | null = null;

	constructor(private readonly minRefreshIntervalMs: number) {}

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
	const match = /^Bearer\s+(.+)$/i.exec(header.trim());
	if (!match) { return false; }
	const presented = Buffer.from(match[1].trim(), 'utf8');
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

function sendEnvelope(res: http.ServerResponse, store: ServeDataStore, data: unknown): void {
	sendJson(res, 200, {
		generatedAt: new Date().toISOString(),
		lastParse: store.lastParse ? store.lastParse.toISOString() : null,
		cache: { ...getCacheStats() },
		data,
	});
}

function healthBody(store: ServeDataStore, version: string): Record<string, unknown> {
	return {
		status: store.lastError ? 'error' : 'ok',
		version,
		lastParse: store.lastParse ? store.lastParse.toISOString() : null,
		parseError: store.lastError,
		generatedAt: new Date().toISOString(),
		endpoints: [
			'GET /health', 'GET /stats', 'GET /usage', 'GET /fluency', 'GET /environmental',
			'GET /work-items', 'GET /chart', 'GET /usage-analysis', 'GET /sessions/recent?limit=N',
			'POST /refresh',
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

async function handleRequest(
	req: http.IncomingMessage,
	res: http.ServerResponse,
	store: ServeDataStore,
	token: string,
	version: string,
): Promise<void> {
	// Every request — even unknown routes — must present the bearer token.
	if (!isAuthorized(req, token)) {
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
		await handleRefresh(res, store, method);
		return;
	}
	if (method !== 'GET') {
		sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
		return;
	}
	if (pathname === '/health') {
		sendJson(res, 200, healthBody(store, version));
		return;
	}

	try {
		sendEnvelope(res, store, await routeData(pathname, url, store));
	} catch (err) {
		if (err instanceof HttpError) {
			sendJson(res, err.status, { generatedAt: new Date().toISOString(), error: err.message, ...err.extra });
		} else {
			sendJson(res, 500, {
				generatedAt: new Date().toISOString(),
				error: 'failed to build payload',
				detail: err instanceof Error ? err.message : String(err),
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

export async function startServeServer(options: ServeServerOptions = {}): Promise<ServeServerHandle> {
	const host = options.host ?? DEFAULT_SERVE_HOST;
	if (!isLoopbackHost(host) && options.allowRemote !== true) {
		throw new ServeHostRefusedError(host);
	}
	const token = options.token ?? generateToken();
	const store = new ServeDataStore(options.minRefreshIntervalMs ?? DEFAULT_MIN_REFRESH_INTERVAL_MS);
	const version = packageJson.version;

	const server = http.createServer((req, res) => {
		handleRequest(req, res, store, token, version).catch((err: unknown) => {
			// Safety net: never leave a request unanswered (e.g. the socket died mid-write).
			try {
				sendJson(res, 500, { error: 'internal error', detail: err instanceof Error ? err.message : String(err) });
			} catch { /* socket already gone */ }
		});
	});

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

interface ServeCommandOptions {
	port?: number;
	host?: string;
	token?: string;
	allowRemote?: boolean;
}

export const serveCommand = new Command('serve')
	.description('Serve the CLI payloads as JSON over a localhost HTTP API (bearer-token auth) for external tools such as widgets and dashboards')
	.option('-p, --port <port>', `Port to listen on (default: ${DEFAULT_SERVE_PORT}; 0 picks a free port)`, parsePort)
	.option('--host <host>', `Address to bind (default: ${DEFAULT_SERVE_HOST}); a non-loopback host requires --allow-remote`)
	.option('--token <token>', 'Bearer token required on every request (default: randomly generated and printed once on start)')
	.option('--allow-remote', 'Allow binding a non-loopback --host (the data is sensitive; requests still require the token)')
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
