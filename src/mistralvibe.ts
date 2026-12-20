/**
 * Mistral Vibe data access layer.
 * Handles reading session data from Mistral Vibe's JSON/JSONL session directories.
 *
 * Mistral Vibe (https://github.com/mistralai/mistral-vibe) is a terminal-based coding agent;
 * the same agent also runs as the local Vibe Desktop app, which writes unified-store sessions
 * with `runtime_path: "session_api"` in meta.json (labelled "Mistral Vibe Desktop" in the UI).
 * Sessions are stored as individual directories under ~/.vibe/logs/session/
 *
 * Two on-disk layouts are supported:
 *
 * 1. Legacy layout — one directory per session directly under logs/session/:
 *      session_<YYYYMMDD>_<HHMMSS>_<session_id[:8]>/
 *    containing:
 *      - meta.json: session metadata including stats (token counts, of which session_cached_tokens is
 *        the cache-read portion already counted inside session_prompt_tokens), config (active_model),
 *        timestamps
 *      - messages.jsonl: one JSON object per line (LLMMessage objects)
 *
 * 2. Unified session store (store_format "mistral.vibe.unified-session-store/v1") — one directory
 *    per session under logs/session/unified/<session_uuid>/ containing:
 *      - meta.json: same identity fields (start_time/end_time/title/config.active_model) but NO
 *        stats block and NO messages.jsonl
 *      - CURRENT: pointer to the active generation
 *      - journal/<sequence>.jsonl: append-only event journal; token usage lives in the
 *        `set_envelope` ops of projection_delta records (state.session.tokenUsage is cumulative;
 *        state.session.contextUsage is only the current context-window fill),
 *        and the conversation lives in `append_entry` ops of projection_delta records
 *      - chunks/*.json: checkpointed projection entries (arrays of the same entry objects)
 *      - generations/<n>/: manifests/checkpoints referencing the chunks; projection-state.json
 *        holds snapshot.session.{tokenUsage,contextUsage} as of that generation
 *      - listing-summary.json: entry.session.{tokenUsage,contextUsage}
 *    A logs/session/unified/.session-index.json catalog also carries per-session
 *    session.{tokenUsage,contextUsage} and metadata.active_model.
 *
 * Session path format: <log dir>/<session dir>/meta.json — the meta.json path is used as the
 * session file path throughout the pipeline for both layouts.
 *
 * Storage location:
 *   - Windows: %USERPROFILE%\.vibe\
 *   - Linux/macOS: ~/.vibe/
 *   Overridable via VIBE_HOME environment variable.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ModelUsage } from './types';
import { toLocalDayKey } from './utils/dayKeys';
import { buildVibeProjectSources, extractVibeUnifiedSessionId, vibeStartLinks, type VibeProjectSources } from './vibeProjects';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { completeDailyTurns } from './exactDailyRollups';
import { normalizePathForComparison } from './utils/pathUtils';

/** The few fs.promises calls Vibe session discovery needs; injectable so tests can observe every path touched. */
export interface VibeDiscoveryFs {
	readdir(dir: string, options: { withFileTypes: true }): Promise<{ name: string; isDirectory(): boolean }[]>;
	access(p: string): Promise<void>;
}

/**
 * Collect the meta.json of every session under one Vibe root (a `.vibe` home or an AoE sandbox store):
 * legacy `logs/session/session_*` directories and unified-store `logs/session/unified/<uuid>` directories.
 */
export async function discoverVibeSessionsInRoot(root: string, fsApi: VibeDiscoveryFs = fs.promises): Promise<string[]> {
	const sessions: string[] = [];
	const collect = async (dir: string): Promise<void> => {
		try {
			for (const entry of await fsApi.readdir(dir, { withFileTypes: true })) {
				if (!entry.isDirectory()) { continue; }
				const metaPath = path.join(dir, entry.name, 'meta.json');
				try {
					await fsApi.access(metaPath);
					sessions.push(metaPath);
				} catch {
					// meta.json missing — skip
				}
			}
		} catch {
			// directory missing — nothing to collect
		}
	};
	const sessionDir = path.join(root, 'logs', 'session');
	await collect(sessionDir);
	await collect(path.join(sessionDir, 'unified'));
	return sessions;
}

/**
 * Agent of Empires (AoE) sandbox stores under a Vibe home: `<home>/sandbox-v2/<aoe-session-id>/`.
 * Each is bind-mounted as `/root/.vibe` in a container, so it has the same `logs/session/...` layout as a Vibe home.
 */
export async function findVibeSandboxRoots(vibeHome: string, fsApi: VibeDiscoveryFs = fs.promises): Promise<string[]> {
	const base = path.join(vibeHome, 'sandbox-v2');
	try {
		return (await fsApi.readdir(base, { withFileTypes: true }))
			.filter(e => e.isDirectory())
			.map(e => path.join(base, e.name));
	} catch {
		return [];
	}
}

/** Matches a Vibe session meta.json path in a Vibe home or an AoE sandbox store (forward-slash, lower-case input). */
const VIBE_SESSION_PATH_RE = /\/\.vibe\/(?:sandbox-v2\/[^/]+\/)?logs\/session\//;

/**
 * Numeric session statistics from meta.json `stats`, beyond the token totals.
 * Every field is `undefined` when the key is absent or not a finite non-negative number
 * (an absent stat is never reported as 0). Numeric only: nothing from system_prompt,
 * title or messages.jsonl.
 */
export interface VibeSessionStats {
	/** Vendor-reported generation speed (`stats.tokens_per_second`). */
	tokensPerSecond?: number;
	/** Duration of the last turn in ms (`stats.last_turn_duration` is in seconds). */
	lastTurnDurationMs?: number;
	/** Vendor-reported session cost in dollars (`stats.session_cost`). Cross-check only; cost stays on calculateEstimatedCost. */
	sessionCostReported?: number;
	steps?: number;
	toolCallsSucceeded?: number;
	toolCallsFailed?: number;
	toolCallsRejected?: number;
	toolCallsAgreed?: number;
	toolCallsHookDenied?: number;
}

/** The value at `keys` inside parsed JSON, or undefined when any step is not an object. */
function jsonPath(value: unknown, ...keys: string[]): unknown {
	let current = value;
	for (const key of keys) {
		if (!current || typeof current !== 'object') { return undefined; }
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

/** A finite, non-negative number, otherwise undefined. */
function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Token usage as recorded in a unified store's `tokenUsage` (cumulative) or `contextUsage`
 * (current context-window fill); both share this shape.
 */
interface VibeUnifiedContextUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedInputTokens?: number;
	totalTokens?: number;
}

/** One projection entry (message / reasoning / effect) in a unified-store session. */
interface VibeUnifiedEntry {
	id: string;
	type: string;
	role?: string;
	source?: string;
	createdAt?: unknown;
	/** Checkpoint entries: `compaction`, `resumed`, `model_change`, `agent_change`, ... */
	kind?: unknown;
	content?: unknown;
	detail?: { kind?: unknown; toolName?: unknown; input?: unknown; display?: { settledMessage?: unknown } };
	state?: { outputText?: unknown; output?: unknown; error?: unknown };
}

/** One op in a projection_delta journal record of a unified-store session. */
interface VibeUnifiedDeltaOp {
	op?: string;
	entry?: VibeUnifiedEntry;
	state?: { session?: { tokenUsage?: unknown; contextUsage?: unknown } };
}

/** A `core_input` record's command (user_message carries the turn text in content[] parts). */
interface VibeUnifiedCoreCommand {
	type?: string;
	content?: unknown;
	mode?: string;
	turn_id?: string;
}

/** One parsed line of a unified-store journal segment. */
interface VibeUnifiedJournalRecord {
	type?: string;
	payload?: {
		delta?: VibeUnifiedDeltaOp[];
		client_command_id?: unknown;
		params?: { injected?: unknown };
		input?: {
			input_id?: unknown;
			command?: VibeUnifiedCoreCommand;
			determinism?: { time_unix_ms?: unknown };
		};
	};
}

/**
 * A session's identity and links. `startedBySessionId` / `startedSessionIds` are the desktop app's
 * coordinator links (`started_by_session_id`, `started_session_ids`; see vibeProjects.ts), kept
 * apart from the sub-session `parent_session_id` / `child_sessions` links.
 */
export interface VibeSessionIdentity {
	sessionId?: string;
	parentSessionId?: string;
	childSessionIds: string[];
	startedBySessionId?: string;
	startedSessionIds?: string[];
}

/** Entries per local day, by their `createdAt` (ms); entries without one are left out. */
function dayCounts(entries: readonly { createdAt?: unknown }[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const e of entries) {
		const at = nonNegativeNumber(e.createdAt);
		if (at === undefined || at === 0) { continue; }
		const day = toLocalDayKey(new Date(at));
		counts[day] = (counts[day] ?? 0) + 1;
	}
	return counts;
}

/** Counts as shares of their total (empty when there are none). */
function shares(counts: Record<string, number>): Record<string, number> {
	const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
	const out: Record<string, number> = {};
	if (total <= 0) { return out; }
	for (const [day, n] of Object.entries(counts)) { out[day] = n / total; }
	return out;
}

/** A synthesized message in the legacy messages.jsonl shape the adapter consumes. */
interface VibeUnifiedMessage {
	role: string;
	content?: string;
	injected?: boolean;
	tool_calls?: { id?: string; function: { name: string; arguments?: string } }[];
}

/** How long a project membership snapshot is reused by the per-session gate (ms). */
const PROJECT_SNAPSHOT_TTL_MS = 60_000;

/** Per-local-day split of a project session: token shares, turns and compactions. */
export interface VibeProjectDaySplit {
	fractions: Record<string, number>;
	interactions: Record<string, number>;
	compactions: Record<string, number>;
}

const EMPTY_DAY_SPLIT: VibeProjectDaySplit = { fractions: {}, interactions: {}, compactions: {} };
/** Sessions whose day split is kept (oldest dropped first). */
const DAY_SPLIT_CACHE_LIMIT = 500;

/** Project sources and the session ids they were built from, with the time the build started. */
interface ProjectSnapshot {
	at: number;
	build: Promise<{ sources: VibeProjectSources; ids: ReadonlySet<string> }>;
}

/** One scan of a foreign (WSL) Vibe home; see `MistralVibeDataAccess.includeSessionHome`. */
interface ForeignRootScan {
	scan: Promise<void>;
	at: number;
	done: boolean;
	ids: Set<string>;
}

export class MistralVibeDataAccess {

/** Unified-store meta.json files the host discovered outside this Vibe home (running WSL distros). */
private readonly extraSessionFiles = new Set<string>();
/**
 * Foreign Vibe homes by normalized path: the latest scan (shared by concurrent parses until it
 * ends), when it started, and the session ids it found.
 */
private readonly foreignRootScans = new Map<string, ForeignRootScan>();
/** The last project sources built, reused by the per-session gate for a short while. */
private projectSnapshot: ProjectSnapshot | undefined;
/**
 * Day splits by session directory, with the chunk and journal file stamps they were read at:
 * getDailyFractions and getDailyEventCounts ask for the same split, so a long coordinator log is
 * read and sorted once per change, not once per hook.
 */
private readonly daySplitCache = new Map<string, { version: string; split: VibeProjectDaySplit }>();

/**
 * Get the Mistral Vibe home directory.
 * Respects the VIBE_HOME environment variable; defaults to ~/.vibe/
 */
getVibeHomeDir(): string {
const vibeHome = process.env.VIBE_HOME;
if (vibeHome) {
return path.resolve(vibeHome.replace(/^~/, os.homedir()));
}
return path.join(os.homedir(), '.vibe');
}

/**
 * Get the session log directory where sessions are stored.
 * Path: <VIBE_HOME>/logs/session/
 */
getSessionLogDir(): string {
return path.join(this.getVibeHomeDir(), 'logs', 'session');
}

/**
 * Get the unified session store directory (newer Vibe layout).
 * Path: <VIBE_HOME>/logs/session/unified/
 */
getUnifiedSessionLogDir(): string {
return path.join(this.getSessionLogDir(), 'unified');
}

/**
 * Check if a file path belongs to a Mistral Vibe session.
 * Session files are meta.json files under <VIBE_HOME>/logs/session/ — the default
 * ~/.vibe/ or a $VIBE_HOME whose folder name differs.
 */
isVibeSessionFile(filePath: string): boolean {
const normalized = normalizePathForComparison(filePath);
if (!normalized.endsWith('/meta.json')) { return false; }
if (VIBE_SESSION_PATH_RE.test(normalized)) { return true; }
if (normalized.startsWith(normalizePathForComparison(this.getSessionLogDir()) + '/')) { return true; }
// An AoE sandbox store under a relocated $VIBE_HOME whose folder is not named .vibe.
const sandboxBase = normalizePathForComparison(path.join(this.getVibeHomeDir(), 'sandbox-v2')) + '/';
return normalized.startsWith(sandboxBase) && /^[^/]+\/logs\/session\//.test(normalized.slice(sandboxBase.length));
}

/**
 * Get the session directory from a meta.json session file path.
 */
getSessionDir(metaJsonPath: string): string {
return path.dirname(metaJsonPath);
}

/**
 * Discover all Mistral Vibe sessions by scanning the session log directory.
 * Covers both layouts: legacy session_* directories directly under logs/session/ and
 * unified-store <uuid> directories under logs/session/unified/.
 * Also scans AoE sandbox stores at <home>/sandbox-v2/<aoe-session-id>/ as extra roots.
 * Returns an array of meta.json paths, one per session.
 */
async discoverSessions(): Promise<string[]> {
const home = this.getVibeHomeDir();
const roots = [home, ...await findVibeSandboxRoots(home)];
const perRoot = await Promise.all(roots.map(root => discoverVibeSessionsInRoot(root)));
return perRoot.flat();
}

/**
 * Whether a session directory uses the unified session store layout (a journal/ subdirectory
 * next to meta.json), as opposed to the legacy messages.jsonl layout.
 */
private async isUnifiedSession(sessionDir: string): Promise<boolean> {
try {
return (await fs.promises.stat(path.join(sessionDir, 'journal'))).isDirectory();
} catch {
return false;
}
}

/** Normalized token usage from a unified store tokenUsage / contextUsage object. */
private normalizeContextUsage(c: unknown): VibeUnifiedContextUsage | undefined {
if (!c || typeof c !== 'object') { return undefined; }
const rec = c as Record<string, unknown>;
const out: VibeUnifiedContextUsage = {
inputTokens: nonNegativeNumber(rec.inputTokens),
outputTokens: nonNegativeNumber(rec.outputTokens),
cachedInputTokens: nonNegativeNumber(rec.cachedInputTokens),
totalTokens: nonNegativeNumber(rec.totalTokens),
};
return Object.values(out).some(v => v !== undefined) ? out : undefined;
}

/** The delta ops of one journal line when it is a projection_delta record, else none. */
private projectionDeltaOps(line: string): VibeUnifiedDeltaOp[] {
let rec: VibeUnifiedJournalRecord;
try { rec = JSON.parse(line); } catch { return []; }
return rec?.type === 'projection_delta' && Array.isArray(rec.payload?.delta) ? rec.payload.delta : [];
}

/**
 * Latest non-null set_envelope `tokenUsage` and `contextUsage` in one journal record, if any.
 * Pre-filtered as text so records without either key are not parsed.
 */
private envelopeUsageFromRecord(line: string): { tokenUsage?: VibeUnifiedContextUsage; contextUsage?: VibeUnifiedContextUsage } {
const out: { tokenUsage?: VibeUnifiedContextUsage; contextUsage?: VibeUnifiedContextUsage } = {};
const ops = line.includes('Usage"') ? this.projectionDeltaOps(line) : [];
for (let j = ops.length - 1; j >= 0 && !(out.tokenUsage && out.contextUsage); j--) {
const op = ops[j];
if (op?.op !== 'set_envelope') { continue; }
const session = op?.state?.session;
out.tokenUsage ??= this.normalizeContextUsage(session?.tokenUsage);
out.contextUsage ??= this.normalizeContextUsage(session?.contextUsage);
}
return out;
}

/**
 * Coordinator projects of the Vibe desktop app: sessions that started other sessions, with their
 * children (see vibeProjects.ts). Reads every unified-store meta.json in the Vibe home and AoE
 * sandbox stores, plus `hostSessionFiles` the host discovered elsewhere (Vibe homes inside running
 * WSL distros, found with the host's own stopped-distro safeguards); empty when there are none.
 * Those extra files are remembered for later calls, including the per-session day-split gate.
 */
async getProjectSources(hostSessionFiles: readonly string[] = []): Promise<VibeProjectSources> {
const vibeFiles = hostSessionFiles.filter(file => extractVibeUnifiedSessionId(file) !== null);
for (const file of vibeFiles) { this.extraSessionFiles.add(file); }
// Each supplied session's own home is read too, so a coordinator outside the host's analysis
// window (or a sibling meta a back-link needs) still resolves.
await Promise.all(vibeFiles.map(file => this.includeSessionHome(file, false)));
return (await this.refreshProjectSnapshot().build).sources;
}

private refreshProjectSnapshot(): ProjectSnapshot {
this.projectSnapshot = { at: Date.now(), build: this.buildProjectSources() };
return this.projectSnapshot;
}

private async buildProjectSources(): Promise<{ sources: VibeProjectSources; ids: ReadonlySet<string> }> {
let local: string[];
try { local = await this.discoverSessions(); } catch { local = []; }
// Deduplicated by session id: the same session can be reached through two spellings of its path.
const byId = new Map<string, string>();
for (const file of [...local, ...this.extraSessionFiles]) {
	const id = extractVibeUnifiedSessionId(file);
	if (id !== null && !byId.has(id)) { byId.set(id, file); }
}
const metas = await Promise.all([...byId.values()].map(async file => ({ file, meta: await this.readSessionMeta(file) })));
return { sources: buildVibeProjectSources(metas.filter(m => m.meta !== null)), ids: new Set(byId.keys()) };
}

/**
 * Whether a unified-store session belongs to a coordinator project, by the same bidirectional
 * resolution the project sources use: a coordinator known only from its children's back-links,
 * and a child known only from its coordinator's list, both count. The membership snapshot is
 * reused for a minute, so parsing many sessions reads the Vibe home's metas once. It is rebuilt
 * sooner for a session it does not know (created since) or whose meta.json changed since it was
 * taken (a coordinator that just started its first session): a parse that missed the membership
 * would otherwise cache single-day attribution under the session's new file stamp.
 */
private async isProjectMember(metaJsonPath: string): Promise<boolean> {
// Resolved from the project sources, as their memberships are: a session started by a coordinator
// is a member only when that coordinator is known (an orphan child of a deleted coordinator stays
// an ordinary session), and a session another sub-session parent owns is not this project's.
const id = extractVibeUnifiedSessionId(metaJsonPath);
if (id === null) { return false; }
await this.includeSessionHome(metaJsonPath);
try {
	const snapshot = this.projectSnapshot && Date.now() - this.projectSnapshot.at <= PROJECT_SNAPSHOT_TTL_MS
		? this.projectSnapshot
		: this.refreshProjectSnapshot();
	const { sources, ids } = await snapshot.build;
	if (sources.memberships.has(id)) { return true; }
	const writtenAt = await this.metaWrittenAt(metaJsonPath);
	if (ids.has(id) && writtenAt < snapshot.at) { return false; }
	// A rebuild a parse alongside started after this meta was written serves this one too.
	const current = this.projectSnapshot;
	const rebuilt = current && current !== snapshot && current.at > writtenAt ? current : this.refreshProjectSnapshot();
	return (await rebuilt.build).sources.memberships.has(id);
} catch {
	return false;
}
}

/** When the session's meta.json was last written (0 when unreadable). */
private async metaWrittenAt(metaJsonPath: string): Promise<number> {
try {
	return (await fs.promises.stat(metaJsonPath)).mtimeMs;
} catch {
	return 0;
}
}

/**
 * When a session lives in another Vibe home than this one (a WSL distro's, as the host discovered
 * it), add that home's unified-store sessions to the project sources once, so its links resolve in
 * whichever instance parses it (the CLI's adapters, the extension's analysis workers) without the
 * host having to seed each instance first. The home is the session's own path, already vetted by
 * the host's discovery; nothing else is scanned.
 */
private async includeSessionHome(metaJsonPath: string, refreshForUnseen = true): Promise<void> {
let root = metaJsonPath;
for (let i = 0; i < 5; i++) { root = path.dirname(root); } // meta.json → <id> → unified → session → logs → home
const key = normalizePathForComparison(root);
if (key === normalizePathForComparison(this.getVibeHomeDir())) { return; }
const id = extractVibeUnifiedSessionId(metaJsonPath);
const previous = this.foreignRootScans.get(key);
// Concurrent parses (the CLI's) await the same scan, so none resolves membership before it ends.
// A finished scan is reused while it is fresh and knows this session; a session created since,
// or an expired scan, reads the home again.
const reuse = previous && (!previous.done || (
	Date.now() - previous.at <= PROJECT_SNAPSHOT_TTL_MS && (!refreshForUnseen || id === null || previous.ids.has(id))
));
if (reuse) { await previous.scan; return; }
const entry: ForeignRootScan = { at: Date.now(), done: false, ids: new Set(), scan: Promise.resolve() };
entry.scan = this.scanForeignRoot(root, entry.ids).finally(() => { entry.done = true; });
this.foreignRootScans.set(key, entry);
await entry.scan;
}

private async scanForeignRoot(root: string, ids: Set<string>): Promise<void> {
try {
	for (const file of await discoverVibeSessionsInRoot(root)) {
		const id = extractVibeUnifiedSessionId(file);
		if (id !== null) { this.extraSessionFiles.add(file); ids.add(id); }
	}
} catch { /* unreadable home: only the host-provided files count */ }
this.projectSnapshot = undefined;
}

/**
 * Per-local-day split of a coordinator session or a session it started, for period slicing:
 * - `fractions`: token shares by model work (assistant messages, reasoning, tool effects) by
 *   `createdAt`, else by user turns. Vibe records no per-call token usage, so tokens follow the
 *   model work.
 * - `interactions`: genuine (non-injected) user turns per day, so one prompt answered across
 *   midnight stays one turn and a day with only a prompt keeps it.
 * - `compactions`: compaction checkpoints per day.
 * All empty (the host keeps its usual single-day attribution) for every other session and for
 * legacy sessions.
 */
async getProjectDaySplit(metaJsonPath: string): Promise<VibeProjectDaySplit> {
if (extractVibeUnifiedSessionId(metaJsonPath) === null) { return EMPTY_DAY_SPLIT; }
const meta = await this.readSessionMeta(metaJsonPath);
if (!meta || !await this.isProjectMember(metaJsonPath)) { return EMPTY_DAY_SPLIT; }
const sessionDir = this.getSessionDir(metaJsonPath);
const version = await this.unifiedFilesVersion(sessionDir);
const cached = this.daySplitCache.get(sessionDir);
if (cached && cached.version === version) { return cached.split; }
const split = this.daySplitFromEntries(await this.readUnifiedEntries(sessionDir));
if (this.daySplitCache.size >= DAY_SPLIT_CACHE_LIMIT) { this.daySplitCache.delete(this.daySplitCache.keys().next().value!); }
this.daySplitCache.set(sessionDir, { version, split });
return split;
}

private daySplitFromEntries(entries: VibeUnifiedEntry[]): VibeProjectDaySplit {
const isModelWork = (e: VibeUnifiedEntry) => e.type === 'reasoning' || e.type === 'effect' || (e.type === 'message' && e.role === 'assistant');
// The same rule countInteractions uses: steered/queued inputs are injected, not turns.
const isUserTurn = (e: VibeUnifiedEntry) => e.type === 'message' && e.role === 'user' && (!e.source || e.source === 'turn_start');
const work = dayCounts(entries.filter(isModelWork));
const userTurns = entries.filter(isUserTurn);
const dated = dayCounts(userTurns);
const fractions = shares(Object.keys(work).length > 0 ? work : dated);
return {
	fractions,
	// Turns without a timestamp are spread by the day shares, so the days add up to every turn.
	interactions: completeDailyTurns(dated, userTurns.length, fractions),
	compactions: dayCounts(entries.filter(e => e.type === 'checkpoint' && e.kind === 'compaction')),
};
}

/**
 * A stamp of the session's chunk and journal files (name, size, mtime): it changes whenever an
 * entry is added, so a cached day split is read again only then.
 */
private async unifiedFilesVersion(sessionDir: string): Promise<string> {
const parts: string[] = [];
for (const sub of ['chunks', 'journal']) {
	let names: string[] = [];
	try { names = (await fs.promises.readdir(path.join(sessionDir, sub))).sort(); } catch { /* none */ }
	for (const name of names) {
		try {
			const st = await fs.promises.stat(path.join(sessionDir, sub, name));
			parts.push(`${sub}/${name}:${st.size}:${st.mtimeMs}`);
		} catch { /* removed meanwhile */ }
	}
}
return parts.join('|');
}

/** The token shares of {@link getProjectDaySplit}. */
async getProjectDailyFractions(metaJsonPath: string): Promise<Record<string, number>> {
return (await this.getProjectDaySplit(metaJsonPath)).fractions;
}

/**
 * Automatic context compactions in a unified-store session: its `checkpoint` entries of kind
 * `compaction`. Files are pre-scanned as text, so sessions without one are not parsed again.
 */
async countCompactions(metaJsonPath: string): Promise<number> {
if (extractVibeUnifiedSessionId(metaJsonPath) === null) { return 0; }
const sessionDir = this.getSessionDir(metaJsonPath);
if (!await this.mentionsCompaction(sessionDir)) { return 0; }
return (await this.readUnifiedEntries(sessionDir)).filter(e => e.type === 'checkpoint' && e.kind === 'compaction').length;
}

/** Whether any chunk or journal file of the session contains a compaction checkpoint kind. */
private async mentionsCompaction(sessionDir: string): Promise<boolean> {
const pattern = /"kind"\s*:\s*"compaction"/;
const files: string[] = [];
try {
	files.push(...(await fs.promises.readdir(path.join(sessionDir, 'chunks'))).filter(f => f.endsWith('.json')).map(f => path.join(sessionDir, 'chunks', f)));
} catch { /* no chunks */ }
files.push(...(await this.journalFiles(path.join(sessionDir, 'journal'))).map(f => path.join(sessionDir, 'journal', f)));
for (const file of files) {
	try { if (pattern.test(await fs.promises.readFile(file, 'utf8'))) { return true; } } catch { /* unreadable */ }
}
return false;
}

/** Sorted journal segment file names of a unified-store session (empty when absent). */
private async journalFiles(journalDir: string): Promise<string[]> {
try {
	return (await fs.promises.readdir(journalDir)).filter(f => f.endsWith('.jsonl')).sort();
} catch {
return [];
}
}

/**
 * Read the cumulative session token usage of a unified-store session.
 *
 * The store keeps two usage objects side by side in `state.session`: `tokenUsage` is the
 * cumulative billed usage of every model call in the session, while `contextUsage` is only the
 * current context-window fill (the last call's prompt, equal to meta.json `context_tokens`), so
 * it shrinks after compaction and under-reports long sessions by orders of magnitude.
 * `tokenUsage` is read from, newest first: the journal's latest `set_envelope` (a running
 * session's live totals), the current generation's projection-state.json snapshot,
 * listing-summary.json, and the .session-index.json catalog. Older store layouts that write no
 * `tokenUsage` fall back to `contextUsage` from the journal, then the catalog.
 */
private async readUnifiedContextUsage(sessionDir: string): Promise<VibeUnifiedContextUsage | undefined> {
const journal = await this.readJournalEnvelopeUsage(sessionDir);
if (journal.tokenUsage) { return journal.tokenUsage; }
const perSession = (await this.readSnapshotTokenUsage(sessionDir))
?? this.normalizeContextUsage(jsonPath(await this.readJsonFile(path.join(sessionDir, 'listing-summary.json')), 'entry', 'session', 'tokenUsage'));
if (perSession) { return perSession; }
// The shared catalog covers every session, so it is only read when the session's own files have no totals.
const indexSession = await this.readIndexSession(sessionDir);
return this.normalizeContextUsage(indexSession?.tokenUsage)
?? journal.contextUsage
?? this.normalizeContextUsage(indexSession?.contextUsage);
}

/** Latest set_envelope `tokenUsage` and `contextUsage` across the journal, scanned newest-first. */
private async readJournalEnvelopeUsage(sessionDir: string): Promise<{ tokenUsage?: VibeUnifiedContextUsage; contextUsage?: VibeUnifiedContextUsage }> {
const found: { tokenUsage?: VibeUnifiedContextUsage; contextUsage?: VibeUnifiedContextUsage } = {};
const files = (await this.journalFiles(path.join(sessionDir, 'journal'))).reverse();
for (const file of files) {
let content: string;
try { content = await fs.promises.readFile(path.join(sessionDir, 'journal', file), 'utf8'); } catch { continue; }
const lines = content.split('\n');
for (let i = lines.length - 1; i >= 0; i--) {
const usage = this.envelopeUsageFromRecord(lines[i].trim());
found.contextUsage ??= usage.contextUsage;
// tokenUsage is cumulative, so the newest one wins and ends the scan.
if (usage.tokenUsage) { found.tokenUsage = usage.tokenUsage; return found; }
}
}
return found;
}

/** `snapshot.session.tokenUsage` of the generation the session's CURRENT pointer names. */
private async readSnapshotTokenUsage(sessionDir: string): Promise<VibeUnifiedContextUsage | undefined> {
const generation = jsonPath(await this.readJsonFile(path.join(sessionDir, 'CURRENT')), 'generation');
// Only a plain sequence number names a generation directory; anything else could escape the session dir.
if (typeof generation !== 'string' || !/^\d+$/.test(generation)) { return undefined; }
const state = await this.readJsonFile(path.join(sessionDir, 'generations', generation, 'projection-state.json'));
return this.normalizeContextUsage(jsonPath(state, 'snapshot', 'session', 'tokenUsage'));
}

/** The `session` object of this session's entry in the unified .session-index.json catalog. */
private async readIndexSession(sessionDir: string): Promise<{ tokenUsage?: unknown; contextUsage?: unknown } | undefined> {
const entries = jsonPath(await this.readJsonFile(path.join(this.getUnifiedSessionLogDir(), '.session-index.json')), 'entries');
const sessionId = path.basename(sessionDir);
for (const entry of Array.isArray(entries) ? entries : []) {
const session = jsonPath(entry, 'session');
if (jsonPath(entry, 'identity', 'session_id') === sessionId && session && typeof session === 'object') {
return session as { tokenUsage?: unknown; contextUsage?: unknown };
}
}
return undefined;
}

/** A parsed JSON file, or undefined when it is missing or unreadable. */
private async readJsonFile(filePath: string): Promise<unknown> {
try { return JSON.parse(await fs.promises.readFile(filePath, 'utf8')); } catch { return undefined; }
}

/**
 * Read all projection entries of a unified-store session: checkpointed entries from
 * chunks/*.json merged with journal projection_delta ops (append_entry / replace_entry)
 * and core_input user-message records, deduplicated by entry id and ordered by createdAt.
 * Entry types: message (user/assistant), reasoning, effect (tool calls).
 *
 * User turns deserve a note: in a live session they are journaled as `core_input`
 * `user_message` records and only become projection entries at checkpoint time (chunks),
 * so they are synthesized from `core_input` here. The checkpointed entry carries the same
 * id (`_meta.vibe_client_message_id`), which is what deduplicates the two.
 */
private async readUnifiedEntries(sessionDir: string): Promise<VibeUnifiedEntry[]> {
const byId = new Map<string, VibeUnifiedEntry>();
await this.collectChunkEntries(sessionDir, byId);
await this.collectJournalEntries(sessionDir, byId);
const entries = [...byId.values()];
entries.sort((a, b) => (nonNegativeNumber(a.createdAt) ?? 0) - (nonNegativeNumber(b.createdAt) ?? 0));
return entries;
}

/** A plausible projection entry: object with a string type and a string id. */
private isEntry(e: unknown): e is VibeUnifiedEntry {
return !!e && typeof e === 'object' && typeof (e as VibeUnifiedEntry).type === 'string' && typeof (e as VibeUnifiedEntry).id === 'string';
}

/** Checkpointed projection entries from chunks/*.json (each chunk is an array of entries). */
private async collectChunkEntries(sessionDir: string, byId: Map<string, VibeUnifiedEntry>): Promise<void> {
try {
for (const file of await fs.promises.readdir(path.join(sessionDir, 'chunks'))) {
if (!file.endsWith('.json')) { continue; }
try {
const chunk = JSON.parse(await fs.promises.readFile(path.join(sessionDir, 'chunks', file), 'utf8'));
const list = Array.isArray(chunk) ? chunk : [chunk];
for (const e of list) {
if (this.isEntry(e) && !byId.has(e.id)) { byId.set(e.id, e); }
}
} catch { /* skip malformed chunk */ }
}
} catch { /* no chunks directory */ }
}

/** The client message id a user_message command's content parts carry in `_meta`. */
private clientMessageId(content: unknown): string | undefined {
if (!Array.isArray(content)) { return undefined; }
for (const part of content) {
const id = (part as { _meta?: { vibe_client_message_id?: unknown } } | null)?._meta?.vibe_client_message_id;
if (typeof id === 'string' && id && !isUnsafeObjectKey(id)) { return id; }
}
return undefined;
}

/**
 * Synthesize the projection entry a `core_input` user_message record represents: a user
 * message whose id is the client message id, so a later checkpointed chunk entry with the
 * same id deduplicates it. Injected (steered/queued) turns are flagged by a matching
 * `command_reserved` record and get a non-turn_start source, which marks them injected
 * downstream.
 */
/** Fallback entry id for a core_input record whose content parts carry no client message id. */
private inputFallbackId(inputId: unknown): string | undefined {
return typeof inputId === 'number' || typeof inputId === 'string' ? `input-${String(inputId)}` : undefined;
}

private coreInputUserEntry(rec: VibeUnifiedJournalRecord, injectedByClientId: Map<string, boolean>): VibeUnifiedEntry | undefined {
const input = rec.payload?.input;
const command = input?.command;
if (command?.type !== 'user_message') { return undefined; }
const clientId = this.clientMessageId(command.content);
const id = clientId ?? this.inputFallbackId(input?.input_id);
if (!id) { return undefined; }
const injected = clientId !== undefined && injectedByClientId.get(clientId) === true;
return {
id,
type: 'message',
role: 'user',
source: injected ? 'steer' : 'turn_start',
createdAt: nonNegativeNumber(input?.determinism?.time_unix_ms),
content: command.content,
};
}

/** Apply one projection_delta op: append_entry adds when absent, replace_entry overwrites. */
private applyDeltaOp(op: VibeUnifiedDeltaOp, byId: Map<string, VibeUnifiedEntry>): void {
if (!this.isEntry(op?.entry)) { return; }
if (op.op === 'replace_entry' || (op.op === 'append_entry' && !byId.has(op.entry.id))) {
byId.set(op.entry.id, op.entry);
}
}

/** Remember which client commands a command_reserved record marked as injected. */
private noteReservedInjection(rec: VibeUnifiedJournalRecord, injectedByClientId: Map<string, boolean>): void {
const clientId = rec.payload?.client_command_id;
if (typeof clientId === 'string' && clientId && !isUnsafeObjectKey(clientId) && rec.payload?.params?.injected === true) {
injectedByClientId.set(clientId, true);
}
}

/** Apply one journal record to the entry map. */
private applyJournalRecord(rec: VibeUnifiedJournalRecord, byId: Map<string, VibeUnifiedEntry>, injectedByClientId: Map<string, boolean>): void {
if (rec?.type === 'projection_delta' && Array.isArray(rec.payload?.delta)) {
for (const op of rec.payload.delta) { this.applyDeltaOp(op, byId); }
} else if (rec?.type === 'command_reserved') {
this.noteReservedInjection(rec, injectedByClientId);
} else if (rec?.type === 'core_input') {
const entry = this.coreInputUserEntry(rec, injectedByClientId);
if (entry && !byId.has(entry.id)) { byId.set(entry.id, entry); }
}
}

/**
 * Apply journal records across all segments in sequence: projection_delta ops
 * (append_entry adds when absent, replace_entry overwrites — effects settle through
 * replace), command_reserved records (remember which client commands were injected),
 * and core_input user_message records (live user turns).
 */
private async collectJournalEntries(sessionDir: string, byId: Map<string, VibeUnifiedEntry>): Promise<void> {
const journalDir = path.join(sessionDir, 'journal');
const injectedByClientId = new Map<string, boolean>();
for (const file of await this.journalFiles(journalDir)) {
let content: string;
try { content = await fs.promises.readFile(path.join(journalDir, file), 'utf8'); } catch { continue; }
for (const line of content.split('\n')) {
const trimmed = line.trim();
if (!trimmed) { continue; }
let rec: VibeUnifiedJournalRecord;
try { rec = JSON.parse(trimmed); } catch { continue; }
this.applyJournalRecord(rec, byId, injectedByClientId);
}
}
}

/** Text content of a unified-store message entry: its content[] parts' text joined. */
private entryText(content: unknown): string {
if (!Array.isArray(content)) { return typeof content === 'string' ? content : ''; }
return content
.filter((p): p is { text: string } => !!p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string')
.map(p => p.text)
.join('\n');
}

/** Append a tool-effect entry to the synthesized message list (tool call + tool result). */
private appendToolEffect(messages: VibeUnifiedMessage[], e: VibeUnifiedEntry): void {
let last = messages[messages.length - 1];
if (!last || last.role !== 'assistant') {
last = { role: 'assistant', content: '', tool_calls: [] };
messages.push(last);
}
const toolName = typeof e.detail?.toolName === 'string' ? e.detail.toolName : 'tool';
last.tool_calls!.push({
id: e.id,
function: {
name: toolName,
arguments: e.detail?.input !== undefined ? JSON.stringify(e.detail.input) : undefined,
},
});
messages.push({ role: 'tool', content: this.effectOutputText(e) });
}

/**
 * The settled text of a tool-effect entry. The unified store writes it as
 * `state.outputText`, but desktop (session_api) sessions carry the real result in
 * `state.output` (an MCP-style `{content: [{text}], structured_content, error}` object)
 * once the effect settles via replace_entry — read content-part text first, then
 * structured_content (stdout/stderr, else JSON), then error, then the display fallback.
 */
/** Render an effect's `state.output.structured_content`: stdout/stderr, else JSON. */
private structuredOutputText(structured: unknown): string | undefined {
if (typeof structured === 'string' && structured) { return structured; }
if (!structured || typeof structured !== 'object') { return undefined; }
const scr = structured as Record<string, unknown>;
const stdout = typeof scr.stdout === 'string' ? scr.stdout : '';
const stderr = typeof scr.stderr === 'string' ? scr.stderr : '';
const joined = [stdout, stderr].filter(s => s).join('\n');
if (joined) { return joined; }
try { return JSON.stringify(structured); } catch { return undefined; }
}

/** Text of an effect's `state.output` object: content-part text, then structured_content, then error. */
private outputObjectText(output: unknown): string | undefined {
if (!output || typeof output !== 'object') { return undefined; }
const rec = output as Record<string, unknown>;
const text = this.entryText(rec.content) || this.structuredOutputText(rec.structured_content);
if (text) { return text; }
return typeof rec.error === 'string' && rec.error ? rec.error : undefined;
}

private effectOutputText(e: VibeUnifiedEntry): string | undefined {
const state = e.state;
if (typeof state?.outputText === 'string' && state.outputText) { return state.outputText; }
const fromOutput = this.outputObjectText(state?.output);
if (fromOutput) { return fromOutput; }
if (typeof state?.error === 'string' && state.error) { return state.error; }
const display = e.detail?.display?.settledMessage;
return typeof display === 'string' && display ? display : undefined;
}

/**
 * Convert unified-store projection entries into the legacy messages.jsonl shape the adapter
 * consumes: user/assistant messages with string content, tool calls on the assistant message
 * (tool_calls[]), and a following { role: 'tool' } message carrying the output text.
 */
private synthesizeMessagesFromEntries(entries: VibeUnifiedEntry[]): VibeUnifiedMessage[] {
const messages: VibeUnifiedMessage[] = [];
for (const e of entries) {
if (e.type === 'message' && (e.role === 'user' || e.role === 'assistant')) {
const text = this.entryText(e.content);
if (e.role === 'user') {
// Only genuine turn-start prompts count as interactions; steered/queued inputs are injected.
messages.push({ role: 'user', content: text, ...(e.source && e.source !== 'turn_start' ? { injected: true } : {}) });
} else {
messages.push({ role: 'assistant', content: text, tool_calls: [] });
}
} else if (e.type === 'effect' && e.detail?.kind === 'tool') {
this.appendToolEffect(messages, e);
}
}
return messages;
}

/**
 * Read session metadata from meta.json.
 * Returns the parsed object or null on failure.
 */
async readSessionMeta(metaJsonPath: string): Promise<any | null> {
try {
const content = await fs.promises.readFile(metaJsonPath, 'utf8');
return JSON.parse(content);
} catch {
return null;
}
}

/**
 * Read all messages for a session: messages.jsonl for legacy sessions, or the journal/chunk
 * projection entries (synthesized into the same shape) for unified-store sessions.
 * Returns an array of parsed message objects.
 */
async readSessionMessages(metaJsonPath: string): Promise<any[]> {
const sessionDir = this.getSessionDir(metaJsonPath);
if (await this.isUnifiedSession(sessionDir)) {
return this.synthesizeMessagesFromEntries(await this.readUnifiedEntries(sessionDir));
}
const messagesPath = path.join(sessionDir, 'messages.jsonl');
try {
const content = await fs.promises.readFile(messagesPath, 'utf8');
const lines = content.trim().split('\n');
const messages: any[] = [];
for (const line of lines) {
if (!line.trim()) { continue; }
try {
messages.push(JSON.parse(line));
} catch {
// Skip malformed lines
}
}
return messages;
} catch {
return [];
}
}

/**
 * Get actual token counts from a session's meta.json stats field (legacy layout) or, for
 * unified-store sessions whose meta.json has no stats, from the cumulative tokenUsage in
 * the journal / generation snapshot / listing summary / session index.
 * Mistral Vibe stores session_prompt_tokens and session_completion_tokens in stats.
 */
async getTokensFromSession(metaJsonPath: string): Promise<{ tokens: number; thinkingTokens: number }> {
const meta = await this.readSessionMeta(metaJsonPath);
const { promptTokens, completionTokens } = await this.sessionTokenTotals(meta, metaJsonPath);
return { tokens: promptTokens + completionTokens, thinkingTokens: 0 };
}

/**
 * Count user interactions (number of non-injected user-role messages) in a session.
 */
async countInteractions(metaJsonPath: string): Promise<number> {
const messages = await this.readSessionMessages(metaJsonPath);
return messages.filter(m => m.role === 'user' && m.injected !== true).length;
}

/**
 * Get per-model token usage for a session.
 * Mistral Vibe stores only session-level totals in meta.json.
 * The model is from config.active_model (single model per session).
 * We attribute all tokens to that model.
 */
/** Token totals of a session, from meta.json stats (legacy) or the unified journal/index. */
private async sessionTokenTotals(meta: { stats?: unknown } | null, metaJsonPath: string): Promise<{ promptTokens: number; completionTokens: number; cachedTokens: number }> {
if (meta?.stats && typeof meta.stats === 'object') {
	const stats = meta.stats as Record<string, unknown>;
	return {
		promptTokens: typeof stats.session_prompt_tokens === 'number' ? stats.session_prompt_tokens : 0,
		completionTokens: typeof stats.session_completion_tokens === 'number' ? stats.session_completion_tokens : 0,
		cachedTokens: typeof stats.session_cached_tokens === 'number' ? stats.session_cached_tokens : 0,
	};
}
// Unified-store meta.json carries no stats block; token usage comes from the journal/index.
const usage = await this.readUnifiedContextUsage(this.getSessionDir(metaJsonPath));
return {
	promptTokens: usage?.inputTokens ?? 0,
	completionTokens: usage?.outputTokens ?? 0,
	cachedTokens: usage?.cachedInputTokens ?? 0,
};
}

async getModelUsage(metaJsonPath: string): Promise<ModelUsage> {
const meta = await this.readSessionMeta(metaJsonPath);
if (!meta) {
return {};
}
const { promptTokens, completionTokens, cachedTokens } = await this.sessionTokenTotals(meta, metaJsonPath);
if (promptTokens + completionTokens === 0) {
return {};
}
// `session_cached_tokens` (legacy) / `cachedInputTokens` (unified) is the cache-read portion
// *already included* in session_prompt_tokens / inputTokens, so it maps to cachedReadTokens
// (which calculateEstimatedCost subtracts from inputTokens) rather than being added on top.
// Reporting it matters: Vibe discounts these heavily (0.15 vs 1.5 per million on Mistral
// Medium 3.5), so omitting it overstated cost by up to ~5x on cache-heavy sessions. Verified
// against Vibe's own `session_cost` — `(prompt - cached) * input + cached * cachedInput +
// completion * output` reproduces it exactly, and matches calculateEstimatedCost's formula.
// Models whose rates report no cached price (devstral-2, glm-5-2) have no
// cachedInputCostPerMillion entry, so the calculation falls back to the full input rate —
// which is what Vibe bills them at.
// Untrusted `active_model` string from parsed meta.json — treat unsafe object keys
// like a missing model (see protoGuard.ts).
const rawModel = meta.config?.active_model;
const model: string = rawModel && !isUnsafeObjectKey(rawModel) ? rawModel : 'devstral';
return {
[model]: {
inputTokens: promptTokens,
outputTokens: completionTokens,
// Clamp: a malformed meta.json reporting more cached than prompt tokens would otherwise
// drive uncachedInput negative (Math.max(0, …) in calculateEstimatedCost already floors
// it, but clamping here keeps the reported breakdown internally consistent too).
...(cachedTokens > 0 ? { cachedReadTokens: Math.max(0, Math.min(cachedTokens, promptTokens)) } : {}),
sessions: 0,
}
};
}

/**
 * Read the extra numeric stats (speed, cost, steps, tool-call outcomes) from meta.json.
 * Absent or malformed values are `undefined`, never 0. `last_turn_duration` is seconds in Vibe's
 * meta.json and is converted to milliseconds here.
 */
async getSessionStats(metaJsonPath: string): Promise<VibeSessionStats> {
const stats = (await this.readSessionMeta(metaJsonPath))?.stats;
if (!stats || typeof stats !== 'object') { return {}; }
const lastTurnSeconds = nonNegativeNumber(stats.last_turn_duration);
return {
tokensPerSecond: nonNegativeNumber(stats.tokens_per_second),
lastTurnDurationMs: lastTurnSeconds === undefined ? undefined : Math.round(lastTurnSeconds * 1000),
sessionCostReported: nonNegativeNumber(stats.session_cost),
steps: nonNegativeNumber(stats.steps),
toolCallsSucceeded: nonNegativeNumber(stats.tool_calls_succeeded),
toolCallsFailed: nonNegativeNumber(stats.tool_calls_failed),
toolCallsRejected: nonNegativeNumber(stats.tool_calls_rejected),
toolCallsAgreed: nonNegativeNumber(stats.tool_calls_agreed),
toolCallsHookDenied: nonNegativeNumber(stats.tool_calls_hook_denied),
};
}

/**
 * The writer of a session, from meta.json `runtime_path`: "session_api" for sessions
 * written by the Vibe desktop app's session API, absent for the CLI. Undefined when the
 * field is missing or unreadable.
 */
async getRuntimePath(metaJsonPath: string): Promise<string | undefined> {
const meta = await this.readSessionMeta(metaJsonPath);
const runtimePath = meta?.runtime_path;
return typeof runtimePath === 'string' && runtimePath && !isUnsafeObjectKey(runtimePath) ? runtimePath : undefined;
}

/** Whether the session was written by the Vibe desktop app (runtime_path "session_api"). */
async isDesktopSession(metaJsonPath: string): Promise<boolean> {
return (await this.getRuntimePath(metaJsonPath)) === 'session_api';
}

/**
 * Identity + hierarchy fields of one session from its meta.json, in both layouts:
 * `session_id`, `parent_session_id` (set on a subsession pointing at the session that
 * spawned it; null for root sessions) and `child_sessions` (the parent's own list —
 * only the unified store writes it; the legacy layout relies on the children's
 * `parent_session_id` instead). Untrusted strings are treated as absent (protoGuard).
 */
async getSessionIdentity(metaJsonPath: string): Promise<VibeSessionIdentity> {
const meta = await this.readSessionMeta(metaJsonPath);
const out: VibeSessionIdentity = { childSessionIds: [] };
if (!meta) { return out; }
const sessionId = meta.session_id;
if (typeof sessionId === 'string' && sessionId && !isUnsafeObjectKey(sessionId)) { out.sessionId = sessionId; }
const parent = meta.parent_session_id;
if (typeof parent === 'string' && parent && !isUnsafeObjectKey(parent)) { out.parentSessionId = parent; }
if (Array.isArray(meta.child_sessions)) {
out.childSessionIds = meta.child_sessions.filter((c: unknown): c is string => typeof c === 'string' && !!c && !isUnsafeObjectKey(c));
}
const links = vibeStartLinks(meta, metaJsonPath);
if (links?.startedBy) { out.startedBySessionId = links.startedBy; }
if (links && links.started.length > 0) { out.startedSessionIds = links.started; }
return out;
}

/**
 * Resolve the meta.json path of a session by its session_id, across the Vibe home and any
 * AoE sandbox stores: the unified store names the directory `<uuid>` directly, the legacy
 * layout names it `session_<YYYYMMDD>_<HHMMSS>_<session_id[:8]>`. Returns undefined when no
 * session with that id exists. The id is allow-listed to path-safe characters first, since
 * it comes from parsed (untrusted) meta.json. With `besideFile` (a unified-store session the host
 * discovered, such as one in a WSL distro's Vibe home), that session's own store is looked in first.
 */
async findSessionMetaById(sessionId: string, besideFile?: string): Promise<string | undefined> {
if (!sessionId || isUnsafeObjectKey(sessionId) || !/^[0-9a-z-]+$/i.test(sessionId)) { return undefined; }
if (besideFile && extractVibeUnifiedSessionId(besideFile) !== null) {
	const sibling = path.join(path.dirname(path.dirname(besideFile)), sessionId, 'meta.json');
	try { await fs.promises.access(sibling); return sibling; } catch { /* not in that store */ }
}
const home = this.getVibeHomeDir();
const roots = [home, ...await findVibeSandboxRoots(home)];
const id8 = sessionId.slice(0, 8).toLowerCase();
for (const root of roots) {
const unifiedMeta = await this.findUnifiedMetaById(root, sessionId);
if (unifiedMeta) { return unifiedMeta; }
const legacyMeta = await this.findLegacyMetaById(root, id8);
if (legacyMeta) { return legacyMeta; }
}
return undefined;
}

/** The unified store's meta.json for `sessionId` under one root, when it exists. */
private async findUnifiedMetaById(root: string, sessionId: string): Promise<string | undefined> {
const unifiedMeta = path.join(root, 'logs', 'session', 'unified', sessionId, 'meta.json');
try { await fs.promises.access(unifiedMeta); return unifiedMeta; } catch { return undefined; }
}

/** The legacy `session_*_<id8>` directory's meta.json under one root, when it exists. */
private async findLegacyMetaById(root: string, id8: string): Promise<string | undefined> {
let entries: { name: string; isDirectory(): boolean }[];
try {
entries = await fs.promises.readdir(path.join(root, 'logs', 'session'), { withFileTypes: true });
} catch { return undefined; }
for (const entry of entries) {
if (!entry.isDirectory() || !entry.name.toLowerCase().endsWith(`_${id8}`)) { continue; }
const metaPath = path.join(root, 'logs', 'session', entry.name, 'meta.json');
try { await fs.promises.access(metaPath); return metaPath; } catch { /* keep looking */ }
}
return undefined;
}

/**
 * Child-session counts keyed by parent session id, restricted to `candidateSessionIds`.
 * Mirrors HermesDataAccess.getChildCounts: scans every discovered session's meta.json
 * `parent_session_id` (recorded on the child in both layouts) and counts children per
 * parent. A parent listed in the candidates but whose children were deleted is absent
 * from the map. Errors are suppressed — optional enrichment only.
 */
async getChildCounts(candidateSessionIds: string[]): Promise<Map<string, number>> {
const counts = new Map<string, number>();
if (candidateSessionIds.length === 0) { return counts; }
const candidateSet = new Set(candidateSessionIds);
let sessionFiles: string[];
try {
sessionFiles = await this.discoverSessions();
} catch { return counts; }
await Promise.all(sessionFiles.map(async (metaPath) => {
try {
const identity = await this.getSessionIdentity(metaPath);
if (identity.parentSessionId && candidateSet.has(identity.parentSessionId)) {
counts.set(identity.parentSessionId, (counts.get(identity.parentSessionId) ?? 0) + 1);
}
} catch { /* skip unreadable sessions */ }
}));
return counts;
}

/**
 * Get session metadata: title, timestamps, model, workspace directory.
 * Timestamps are ISO 8601 strings in meta.json (no epoch conversion needed).
 * `workspacePath` is `environment.working_directory`, present in both layouts.
 */
async getSessionMeta(metaJsonPath: string): Promise<{
title: string | undefined;
firstInteraction: string | null;
lastInteraction: string | null;
model: string | undefined;
workspacePath: string | undefined;
}> {
const meta = await this.readSessionMeta(metaJsonPath);
if (!meta) {
return { title: undefined, firstInteraction: null, lastInteraction: null, model: undefined, workspacePath: undefined };
}
const workingDirectory = meta.environment?.working_directory;
return {
title: meta.title || undefined,
firstInteraction: meta.start_time || null,
lastInteraction: meta.end_time || null,
model: meta.config?.active_model || undefined,
workspacePath: typeof workingDirectory === 'string' && workingDirectory ? workingDirectory : undefined,
};
}

/**
 * Returns a unified session data object for backend sync.
 * Timestamp: derived from start_time (ISO 8601 string).
 * Token counts: actual values from stats in meta.json.
 * Model usage: attributed to config.active_model.
 * Interactions: count of non-injected user-role messages.
 */
async getSessionData(metaJsonPath: string): Promise<{
tokens: number;
interactions: number;
modelUsage: ModelUsage & { [key: string]: { inputTokens: number; outputTokens: number; interactions?: number } };
timestamp: number;
}> {
const meta = await this.readSessionMeta(metaJsonPath);
if (!meta) {
return { tokens: 0, interactions: 0, modelUsage: {}, timestamp: 0 };
}
const { tokens } = await this.getTokensFromSession(metaJsonPath);
const interactions = await this.countInteractions(metaJsonPath);
const baseModelUsage = await this.getModelUsage(metaJsonPath);
const modelUsage: any = {};
for (const [model, usage] of Object.entries(baseModelUsage)) {
modelUsage[model] = { ...usage, interactions };
}
const timestamp = meta.start_time ? new Date(meta.start_time).getTime() : 0;
return { tokens, interactions, modelUsage, timestamp };
}
}
