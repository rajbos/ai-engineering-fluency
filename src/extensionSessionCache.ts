/**
 * Read-only access to the VS Code extension's session-parse cache, so another host on the same
 * machine (the desktop app) can start from sessions the extension already parsed instead of
 * parsing every session file again.
 *
 * The extension keeps one snapshot per VS Code edition, in that edition's global storage
 * (`<config>/Code/User/globalStorage/robbos.ai-engineering-fluency/cache_prod.snapshot.json`,
 * written by vscode-extension/src/cacheManager.ts). Its entries are `SessionFileCache` objects keyed
 * by session file path and stamped with the file's mtime and size at parse time.
 *
 * This module never writes to that storage. It only reads a snapshot, checks its envelope, checks
 * each entry against the file's current stat, and converts a current entry into the per-session
 * parse shape the CLI/desktop cache stores. Editor-neutral: no `vscode` imports (see src/README.md).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { DailyRollupEntry, LanguageUsage, ModelUsage, SessionFileCache, SessionUsageAnalysis } from './types';
import type { TaskCategory, TaskCategoryBreakdown } from './taskClassification';
import { NANO_AIU_TO_DOLLARS } from './tokenEstimation';
import { addModelUsage, scaleModelUsage, sessionLocFromUsageAnalysis } from './statsHelpers';
import { USAGE_RECORDS_COVERAGE, usageRecordsSplitTheTotal, type DailyExactUsage } from './cliUsageRecords';
import { allocateTurnsByShare, completeDailyTurns, exactDailyFractions } from './exactDailyRollups';
import { resolveSessionTaskAttribution, countSessionSubAgentCalls } from './taskClassification';
import { toEfficiencySessionAnalysis, type EfficiencySessionAnalysis } from './efficiencyViewBuilder';
import { toLocalDayKey } from './utils/dayKeys';
import { isUnsafeObjectKey } from './utils/protoGuard';

/**
 * Oldest extension parse-cache version (`CACHE_VERSION` in vscode-extension/src/extension.ts) whose
 * entries this converter accepts. Each bump there means cached entries carry figures the current
 * parser no longer produces, so older snapshots are ignored and those sessions are parsed afresh.
 * Newer versions are accepted: they come from a newer parser of the same repository, and the
 * conversion below checks every field it reads. A test keeps this equal to the extension's version,
 * so a bump there is a reminder to check the conversion and raise this too.
 */
// v94: Copilot CLI rollups are placed by their dated usage records, not spread by turn count.
// v95: Claude sessions record the briefs they start other sessions with (spawnedSessionPromptKeys).
// v96: Mistral Vibe desktop sessions count cumulative tokenUsage, not the context-window fill.
// v98: Claude Code rollups are placed by their dated assistant calls and human turns.
// v99: Antigravity uses recorded model/token counts and counts subagent prompts.
// v100: Copilot CLI usage-record rollups keep exact cost and turns when turns are undated, and per-model cache splits.
// v101: Mistral Vibe coordinator sessions are split by day and count compactions.
// v102: Visual Studio session files over the size or decode limits read as empty.
export const EXTENSION_SESSION_CACHE_MIN_VERSION = 102;

/** The snapshot envelope version written by CacheManager (`SNAPSHOT_SCHEMA_VERSION`). */
export const EXTENSION_SNAPSHOT_SCHEMA_VERSION = 1;

/** The extension's global-storage folder name (publisher.name, lower-cased by VS Code). */
export const EXTENSION_STORAGE_FOLDER = 'robbos.ai-engineering-fluency';

/** VS Code editions whose snapshots are looked for, in this order. */
export const EXTENSION_EDITIONS = ['Code', 'Code - Insiders'] as const;

/** Where to look for the extension's files: the operating system's config root and its variables. */
export interface ExtensionStorageEnv { platform: NodeJS.Platform; homedir: string; appData?: string; xdgConfigHome?: string }

/** The extension's global-storage folder for each VS Code edition (they may not exist). */
export function getExtensionGlobalStorageDirs(env: ExtensionStorageEnv): string[] {
	let configRoot: string;
	if (env.platform === 'win32') {
		configRoot = env.appData || path.join(env.homedir, 'AppData', 'Roaming');
	} else if (env.platform === 'darwin') {
		configRoot = path.join(env.homedir, 'Library', 'Application Support');
	} else {
		configRoot = env.xdgConfigHome || path.join(env.homedir, '.config');
	}
	return EXTENSION_EDITIONS.map(edition => path.join(configRoot, edition, 'User', 'globalStorage', EXTENSION_STORAGE_FOLDER));
}

/** Each edition's session-cache snapshot: the released extension's `prod` cache, never `dev`. */
export function getExtensionSessionCacheSnapshotPaths(env: ExtensionStorageEnv): string[] {
	return getExtensionGlobalStorageDirs(env).map(dir => path.join(dir, 'cache_prod.snapshot.json'));
}

/** Each edition's saved Copilot CLI OTel index (see setCopilotCliOtelSnapshotPath() in copilotCliOtel.ts). */
export function getExtensionOtelIndexSnapshotPaths(env: ExtensionStorageEnv): string[] {
	return getExtensionGlobalStorageDirs(env).map(dir => path.join(dir, 'copilot-cli-otel-index.json'));
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

function isValidDayKey(dayKey: string): boolean {
	if (!DAY_KEY.test(dayKey)) { return false; }
	const date = new Date(`${dayKey}T00:00:00.000Z`);
	return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === dayKey;
}

const OPTIONAL_MODEL_COUNTS = ['cachedReadTokens', 'cacheCreationTokens', 'cacheCreation1hTokens', 'thinkingTokens', 'sessions'] as const;

function isModelUsageEntry(value: unknown, allowAutoRouting = true): boolean {
	if (!isRecord(value) || !isCount(value.inputTokens) || !isCount(value.outputTokens)) { return false; }
	for (const field of OPTIONAL_MODEL_COUNTS) {
		if (value[field] !== undefined && !isCount(value[field])) { return false; }
	}
	if (value.autoRouting !== undefined) {
		return allowAutoRouting && isModelUsageEntry(value.autoRouting, false);
	}
	return true;
}

function isModelUsage(value: unknown): value is ModelUsage {
	return isRecord(value) && Object.entries(value).every(([model, usage]) =>
		!isUnsafeObjectKey(model) && isModelUsageEntry(usage));
}

function isDailyRollupEntry(value: unknown): value is DailyRollupEntry {
	if (!isRecord(value) || !isCount(value.tokens) || !isCount(value.actualTokens)
		|| !isCount(value.thinkingTokens) || !isCount(value.interactions) || !isModelUsage(value.modelUsage)) {
		return false;
	}
	return (value.cachedReadTokens === undefined || isCount(value.cachedReadTokens))
		&& (value.copilotExactCostDollars === undefined || isCount(value.copilotExactCostDollars));
}

/** Validate the dated data before it is cached or consumed; an empty map is valid but means no dated split. */
function isValidDailyRollups(value: unknown): value is Record<string, DailyRollupEntry> | undefined {
	return value === undefined || (isRecord(value) && Object.entries(value).every(([day, rollup]) =>
		isValidDayKey(day) && isDailyRollupEntry(rollup)));
}

/** A snapshot that passed the envelope checks. */
export interface ExtensionSessionCacheSnapshot {
	path: string;
	cacheVersion: number;
	/** When the extension wrote it (ms since epoch), or 0 when not recorded. */
	generatedAt: number;
	entries: Map<string, unknown>;
}

/** Why a snapshot was not used. */
export type ExtensionSnapshotSkipReason = 'missing' | 'unreadable' | 'corrupt' | 'schema' | 'cache-id' | 'cache-version';

export type ExtensionSnapshotReadResult =
	| { ok: true; snapshot: ExtensionSessionCacheSnapshot }
	| { ok: false; path: string; reason: ExtensionSnapshotSkipReason; detail?: string };

/**
 * Reads one extension snapshot (read-only) and checks its envelope: schema version, the `prod`
 * cache identity and a cache version at least `minCacheVersion`. Never throws.
 */
export async function readExtensionSessionCacheSnapshot(
	file: string,
	options: { minCacheVersion?: number } = {},
): Promise<ExtensionSnapshotReadResult> {
	let raw: string;
	try {
		raw = await fs.promises.readFile(file, 'utf-8');
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === 'ENOENT' || code === 'ENOTDIR'
			? { ok: false, path: file, reason: 'missing' }
			: { ok: false, path: file, reason: 'unreadable', detail: code };
	}
	let envelope: unknown;
	try {
		envelope = JSON.parse(raw);
	} catch {
		return { ok: false, path: file, reason: 'corrupt' };
	}
	const checked = checkEnvelope(envelope, options.minCacheVersion ?? EXTENSION_SESSION_CACHE_MIN_VERSION);
	return 'reason' in checked ? { ok: false, path: file, ...checked } : { ok: true, snapshot: { path: file, ...checked } };
}

/** The usable content of a parsed snapshot envelope, or why it cannot be used. */
function checkEnvelope(envelope: unknown, minCacheVersion: number):
	Omit<ExtensionSessionCacheSnapshot, 'path'> | { reason: ExtensionSnapshotSkipReason; detail?: string } {
	if (!isRecord(envelope) || envelope.schemaVersion !== EXTENSION_SNAPSHOT_SCHEMA_VERSION || !isRecord(envelope.entries)) {
		return { reason: 'schema' };
	}
	// Older snapshots carry no cacheId; the file name already says prod, so only a different id is refused.
	if (envelope.cacheId !== undefined && envelope.cacheId !== 'prod') {
		return { reason: 'cache-id', detail: String(envelope.cacheId) };
	}
	if (typeof envelope.cacheVersion !== 'number' || envelope.cacheVersion < minCacheVersion) {
		return { reason: 'cache-version', detail: String(envelope.cacheVersion) };
	}
	const entries = new Map<string, unknown>();
	for (const [key, value] of Object.entries(envelope.entries)) {
		if (!isUnsafeObjectKey(key)) { entries.set(key, value); }
	}
	return { cacheVersion: envelope.cacheVersion, generatedAt: typeof envelope.generatedAt === 'number' ? envelope.generatedAt : 0, entries };
}

/**
 * True when an extension entry is a full parse of the file as it is now: same size, and the same
 * mtime (the extension stores whole milliseconds, Node reports fractional ones), not a details-only
 * placeholder, and carrying the fields the conversion needs.
 */
export function isExtensionEntryCurrent(entry: unknown, stat: { mtimeMs: number; size: number }): entry is SessionFileCache {
	if (!isRecord(entry) || entry.detailsOnly) { return false; }
	if (typeof entry.mtime !== 'number' || typeof entry.size !== 'number') { return false; }
	if (entry.size !== stat.size || Math.abs(entry.mtime - stat.mtimeMs) >= 1) { return false; }
	return isCount(entry.tokens) && isCount(entry.interactions) && isRecord(entry.modelUsage)
		&& isRecord(entry.usageAnalysis) && isValidDailyRollups(entry.dailyRollups);
}

/**
 * One session's parse in the CLI/desktop cache shape (`SessionData` in cli/src/analysis.ts, minus
 * the host-derived `file`, `lastModified` and `editorSource`).
 */
export interface ImportedSessionParse {
	tokens: number;
	thinkingTokens: number;
	actualTokens: number;
	interactions: number;
	modelUsage: ModelUsage;
	copilotNanoAiu: number;
	dailyFractions: Record<string, number>;
	/**
	 * Turns per local day, as the extension counted them in its rollups. `dailyFractions` here are
	 * token shares, which for a session placed by its usage records are not the days' turn shares.
	 */
	dailyInteractions?: Record<string, number>;
	/**
	 * Each day's usage (models, tokens, cache reads, exact cost) as the extension placed it in its
	 * rollups, when those account for the session's exact total: per-day rollups built from the
	 * import (Copilot project slices) then match the extension's, instead of scaling the session's
	 * models and cost by each day's token share.
	 */
	dailyExactUsage?: Record<string, DailyExactUsage>;
	/** Dated rollups imported from the extension, including per-day models and exact Copilot charges. */
	dailyRollups?: Record<string, DailyRollupEntry>;
	repository?: string;
	taskCategory?: TaskCategory;
	taskCategoryShares?: TaskCategoryBreakdown;
	linesAdded?: number;
	linesRemoved?: number;
	languageUsage?: LanguageUsage;
	usageAnalysis?: EfficiencySessionAnalysis;
	subAgentCalls?: number;
	/** Successful automatic context compactions (Copilot CLI); absent when none. */
	compactionCount?: number;
	/** Compactions per day, when the rollups date them. */
	dailyCompactions?: Record<string, number>;
	/**
	 * Set when the entry's view attributes can stand as they are: the extension looked up and found
	 * the session's repository. A session it found none for is left to the desktop's own (cheap) pass,
	 * which may resolve one the extension did not.
	 */
	viewAttributesResolved?: true;
}

/**
 * Per-day fractions of the session from the extension's per-day rollups, which it built from the
 * same per-day split (tokens × day fraction, rounded). Token shares are used when there are tokens,
 * else interaction counts; with no rollups the whole session goes to its last-modified day, the
 * fallback the CLI's own parse uses.
 */
export function dailyFractionsFromRollups(rollups: unknown, fallbackDate: Date): Record<string, number> {
	const days = isRecord(rollups)
		? Object.entries(rollups).filter((entry): entry is [string, DailyRollupEntry] => /^\d{4}-\d{2}-\d{2}$/.test(entry[0]) && isRecord(entry[1]))
		: [];
	for (const field of ['tokens', 'actualTokens', 'interactions'] as const) {
		const weights = days.map(([day, rollup]) => [day, isCount(rollup[field]) ? rollup[field] as number : 0] as const);
		const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
		if (total > 0) {
			const fractions: Record<string, number> = {};
			for (const [day, weight] of weights) {
				if (weight > 0) { fractions[day] = weight / total; }
			}
			return fractions;
		}
	}
	return { [toLocalDayKey(fallbackDate)]: 1 };
}

/** Return only a valid, non-empty dated split; invalid or empty input uses the session fallback. */
function importedDailyRollups(entry: SessionFileCache): Record<string, DailyRollupEntry> | undefined {
	const rollups: unknown = entry.dailyRollups;
	if (!isValidDailyRollups(rollups)) { return undefined; }
	return rollups && Object.keys(rollups).length > 0 ? rollups : undefined;
}

/**
 * The rollups' dated compactions (Vibe project sessions), or none when the rollups date none.
 * Dated turns come with the day split (dailyInteractionsFromRollups).
 */
export function dailyCompactionsFromRollups(rollups: unknown): Pick<ImportedSessionParse, 'dailyCompactions'> {
	if (!isRecord(rollups)) { return {}; }
	const days = Object.entries(rollups).filter((entry): entry is [string, DailyRollupEntry] => /^\d{4}-\d{2}-\d{2}$/.test(entry[0]) && isRecord(entry[1]));
	if (!days.some(([, r]) => isCount(r.compactions))) { return {}; }
	return { dailyCompactions: Object.fromEntries(days.filter(([, r]) => isCount(r.compactions) && r.compactions! > 0).map(([day, r]) => [day, r.compactions!])) };
}

/**
 * Turns per local day from the extension's per-day rollups (days with none left out), or undefined
 * when the rollups count no turns. The extension keeps each day's own count there, including for a
 * session whose tokens it placed by usage records, where the token shares say nothing about turns.
 *
 * When `interactions` (the session's total) is given, the days never add up to more: a rollup set
 * that does (a partly written cache, or the turn split's "at least one a day" rounding) is scaled
 * down to the total in whole turns, keeping its proportions (allocateTurnsByShare).
 */
export function dailyInteractionsFromRollups(rollups: unknown, interactions?: number): Record<string, number> | undefined {
	if (!isRecord(rollups)) { return undefined; }
	const counts: Record<string, number> = {};
	for (const [day, rollup] of Object.entries(rollups)) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isRecord(rollup) || !isCount(rollup.interactions) || rollup.interactions <= 0) { continue; }
		counts[day] = rollup.interactions;
	}
	const sum = Object.values(counts).reduce((s, n) => s + n, 0);
	const capped = interactions !== undefined && sum > interactions ? allocateTurnsByShare(interactions, counts) : counts;
	return Object.keys(capped).length > 0 ? capped : undefined;
}

/**
 * Compactions as the CLI's own parse stores them: the larger of successful compactions and message
 * truncations (most truncations happen inside a compaction), so the figure does not depend on
 * whether the session came from this snapshot or a fresh parse.
 */
function importedCompactions(entry: SessionFileCache): { compactionCount?: number } {
	const count = Math.max(isCount(entry.compactionCount) ? entry.compactionCount : 0, isCount(entry.truncationCount) ? entry.truncationCount : 0);
	return count > 0 ? { compactionCount: count } : {};
}

/** A rollup's model usage, keeping only models with numeric input and output tokens. */
function checkedModelUsage(value: unknown): ModelUsage {
	const usage: ModelUsage = {};
	if (!isRecord(value)) { return usage; }
	for (const [model, u] of Object.entries(value)) {
		if (!isRecord(u) || !isCount(u.inputTokens) || !isCount(u.outputTokens)) { continue; }
		addModelUsage(usage, { [model]: {
			inputTokens: u.inputTokens,
			outputTokens: u.outputTokens,
			sessions: 0,
			...(isCount(u.cachedReadTokens) ? { cachedReadTokens: u.cachedReadTokens } : {}),
			...(isCount(u.cacheCreationTokens) ? { cacheCreationTokens: u.cacheCreationTokens } : {}),
			// The 1-hour part of the cache writes: priced differently from 5-minute writes.
			...(isCount(u.cacheCreation1hTokens) ? { cacheCreation1hTokens: u.cacheCreation1hTokens } : {}),
		} });
	}
	return usage;
}

/**
 * Each day's usage from the extension's per-day rollups, or undefined when they do not account
 * for the session's exact `actualTokens` (an estimated session, or rollups that miss part of it;
 * see usageRecordsSplitTheTotal). Exact cost goes back to nano-AIU, as the CLI's parse keeps it.
 */
export function dailyExactUsageFromRollups(rollups: unknown, actualTokens: number): Record<string, DailyExactUsage> | undefined {
	if (!isRecord(rollups)) { return undefined; }
	const days: Record<string, DailyExactUsage> = {};
	for (const [day, rollup] of Object.entries(rollups)) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isRecord(rollup) || !isCount(rollup.actualTokens)) { continue; }
		const cost = isCount(rollup.copilotExactCostDollars) ? rollup.copilotExactCostDollars : 0;
		if (rollup.actualTokens <= 0 && cost <= 0) { continue; }
		days[day] = {
			modelUsage: checkedModelUsage(rollup.modelUsage),
			actualTokens: rollup.actualTokens,
			cacheReadTokens: isCount(rollup.cachedReadTokens) ? rollup.cachedReadTokens : 0,
			nanoAiu: Math.round(cost / NANO_AIU_TO_DOLLARS),
		};
	}
	return usageRecordsSplitTheTotal(days, actualTokens) ? days : undefined;
}

/**
 * The imported day split: the per-day turns, and the per-day usage when it accounts for the exact
 * total. The day fractions then come from that usage's actual tokens, so daily and period token
 * totals agree with its per-day models and cost; otherwise from the rollups (dailyFractionsFromRollups).
 */
function importedDailySplit(rollups: unknown, actualTokens: number, interactions: number, lastModified: Date, exactCostDollars: number): Pick<ImportedSessionParse, 'dailyFractions' | 'dailyInteractions' | 'dailyExactUsage'> {
	const covered = dailyExactUsageFromRollups(rollups, actualTokens);
	// Charges that miss part of the session's exact cost are dropped, so the cost is spread by token share.
	const dailyExactUsage = covered && !dailyChargesCoverSession(rollups as Record<string, DailyRollupEntry>, exactCostDollars) ? withoutCharges(covered) : covered;
	const dailyFractions = dailyExactUsage ? exactDailyFractions(dailyExactUsage) : dailyFractionsFromRollups(rollups, lastModified);
	// Turns the rollups date stay on their days; those they do not (a turn without a timestamp, or
	// every turn when the rollups date none) are spread by the day fractions, so the days add up to
	// the session's turns and the retained rollups never carry zero turns for a session that has some.
	const dated = dailyInteractionsFromRollups(rollups, interactions) ?? {};
	const dailyInteractions = completeDailyTurns(dated, interactions, dailyFractions);
	return {
		dailyFractions,
		...(Object.keys(dailyInteractions).length > 0 ? { dailyInteractions } : {}),
		...(dailyExactUsage ? { dailyExactUsage } : {}),
	};
}

function withoutCharges(days: Record<string, DailyExactUsage>): Record<string, DailyExactUsage> {
	return Object.fromEntries(Object.entries(days).map(([day, usage]) => [day, { ...usage, nanoAiu: 0 }]));
}

/**
 * Whether dated rollups account for a session's totals, so they can stand in for its per-day
 * models and charges: their actual tokens (estimated tokens for an estimated session) reach
 * USAGE_RECORDS_COVERAGE of the session's, and, when any day carries an exact charge, those
 * charges reach the same share of the session's exact cost. Rollups that miss part of the session
 * (a partly written cache) would otherwise drop its other days' models and cost.
 */
export function dailyRollupsCoverSession(
	rollups: Record<string, DailyRollupEntry>,
	totals: { tokens: number; actualTokens: number },
): boolean {
	const exact = totals.actualTokens > 0;
	const covered = Object.values(rollups).reduce((sum, day) => sum + (exact ? day.actualTokens : day.tokens), 0);
	const total = exact ? totals.actualTokens : totals.tokens;
	return !(total > 0 && covered < total * USAGE_RECORDS_COVERAGE);
}

/**
 * Whether the rollups' per-day exact charges can place the session's exact cost: true when they
 * carry none (the cost is then spread by token share) or reach USAGE_RECORDS_COVERAGE of it; false
 * when they cover only part of it, so their partial charges must not be scaled up to the total.
 */
/**
 * Accepted rollups scaled to the session's totals. Coverage only needs USAGE_RECORDS_COVERAGE of the
 * session, so the rollups can miss up to 1% of it: their tokens, models and cache reads are scaled to
 * the session's token total (actual tokens when it has them), and their per-day charges, when given
 * with `exactCostDollars`, to the session's exact cost. Daily and period totals then agree with the
 * session's own. Whole-token remainders from rounding land on the largest day.
 */
export function reconcileDailyRollups(
	rollups: Record<string, DailyRollupEntry>,
	totals: { tokens: number; actualTokens: number; exactCostDollars?: number },
): Record<string, DailyRollupEntry> {
	const days = Object.entries(rollups);
	const exact = totals.actualTokens > 0;
	const target = exact ? totals.actualTokens : totals.tokens;
	const tokensOf = (r: DailyRollupEntry) => exact ? r.actualTokens : r.tokens;
	const covered = days.reduce((sum, [, r]) => sum + tokensOf(r), 0);
	const tokenScale = covered > 0 && target > 0 ? target / covered : 1;
	const charged = days.reduce((sum, [, r]) => sum + (r.copilotExactCostDollars ?? 0), 0);
	const cost = totals.exactCostDollars ?? 0;
	const costScale = cost > 0 && charged > 0 ? cost / charged : 1;
	if (tokenScale === 1 && costScale === 1) { return rollups; }

	const scaled: Record<string, DailyRollupEntry> = {};
	for (const [day, r] of days) { scaled[day] = scaleRollup(r, tokenScale, costScale); }
	if (tokenScale !== 1) {
		placeRoundingRemainder(scaled, target, exact);
		for (const [day, r] of days) { matchModelsToDay(scaled[day], r, exact ? 'actualTokens' : 'tokens'); }
	}
	return scaled;
}

const modelSum = (modelUsage: ModelUsage, pick: (u: ModelUsage[string]) => number): number =>
	Object.values(modelUsage).reduce((sum, u) => sum + pick(u), 0);

/**
 * Keeps a scaled day's models adding up to the day as they did before scaling: each field was rounded
 * per model, so the models can be a few tokens off the day's (remainder-corrected) total. The
 * difference goes on the largest input or output entry; cache tokens stay within that model's input,
 * and the day's cache reads are taken from its models again.
 */
function matchModelsToDay(day: DailyRollupEntry, original: DailyRollupEntry, field: 'actualTokens' | 'tokens'): void {
	const models = Object.values(day.modelUsage);
	if (models.length === 0 || modelSum(original.modelUsage, u => u.inputTokens + u.outputTokens) !== original[field]) { return; }
	const diff = day[field] - modelSum(day.modelUsage, u => u.inputTokens + u.outputTokens);
	if (diff !== 0) {
		const largest = models.reduce((best, u) => Math.max(u.inputTokens, u.outputTokens) > Math.max(best.inputTokens, best.outputTokens) ? u : best);
		if (largest.inputTokens >= largest.outputTokens) { largest.inputTokens = Math.max(0, largest.inputTokens + diff); }
		else { largest.outputTokens = Math.max(0, largest.outputTokens + diff); }
		capCacheAtInput(largest);
	}
	if (original.cachedReadTokens !== undefined && modelSum(original.modelUsage, u => u.cachedReadTokens ?? 0) === original.cachedReadTokens) {
		day.cachedReadTokens = modelSum(day.modelUsage, u => u.cachedReadTokens ?? 0);
	}
}

/** Cache reads and writes are part of a model's input, so they never exceed it. */
function capCacheAtInput(u: ModelUsage[string]): void {
	if (u.cachedReadTokens !== undefined) { u.cachedReadTokens = Math.min(u.cachedReadTokens, u.inputTokens); }
	if (u.cacheCreationTokens !== undefined) { u.cacheCreationTokens = Math.min(u.cacheCreationTokens, Math.max(0, u.inputTokens - (u.cachedReadTokens ?? 0))); }
	if (u.cacheCreation1hTokens !== undefined) { u.cacheCreation1hTokens = Math.min(u.cacheCreation1hTokens, u.cacheCreationTokens ?? 0); }
}

/** One rollup with its token counts and models scaled by `tokenScale` and its charge by `costScale`. */
function scaleRollup(r: DailyRollupEntry, tokenScale: number, costScale: number): DailyRollupEntry {
	const scale = (n: number) => Math.round(n * tokenScale);
	return {
		...r,
		tokens: scale(r.tokens),
		actualTokens: scale(r.actualTokens),
		thinkingTokens: scale(r.thinkingTokens),
		modelUsage: tokenScale === 1 ? r.modelUsage : scaleModelUsage(r.modelUsage, tokenScale),
		...(r.cachedReadTokens !== undefined ? { cachedReadTokens: scale(r.cachedReadTokens) } : {}),
		...(r.copilotExactCostDollars !== undefined ? { copilotExactCostDollars: r.copilotExactCostDollars * costScale } : {}),
	};
}

/** Puts what rounding left over (or took too much) on the largest day, so the days add up to `target`. */
function placeRoundingRemainder(rollups: Record<string, DailyRollupEntry>, target: number, exact: boolean): void {
	const field = exact ? 'actualTokens' : 'tokens';
	const entries = Object.values(rollups);
	if (entries.length === 0) { return; }
	const largest = entries.reduce((best, r) => r[field] > best[field] ? r : best);
	const remainder = target - entries.reduce((sum, r) => sum + r[field], 0);
	largest[field] = Math.max(0, largest[field] + remainder);
}

/**
 * Whether the rollups' per-day exact charges can place the session's exact cost: true when they
 * carry none (the cost is then spread by token share) or reach USAGE_RECORDS_COVERAGE of it; false
 * when they cover only part of it, so their partial charges must not be scaled up to the total.
 */
export function dailyChargesCoverSession(rollups: Record<string, Partial<DailyRollupEntry>> | undefined, exactCostDollars: number | undefined): boolean {
	if (!isRecord(rollups) || !(exactCostDollars && exactCostDollars > 0)) { return true; }
	const charges = Object.values(rollups).filter(day => isRecord(day) && day.copilotExactCostDollars !== undefined);
	if (charges.length === 0) { return true; }
	const charged = charges.reduce((sum, day) => sum + (isCount(day.copilotExactCostDollars) ? day.copilotExactCostDollars : 0), 0);
	return charged >= exactCostDollars * USAGE_RECORDS_COVERAGE;
}

/**
 * The imported rollups the CLI may use as the session's dated split: only when their tokens cover
 * the session (dailyRollupsCoverSession), with each day's turns replaced by the normalized
 * `dailyInteractions` (never more turns than the session has, undated ones included), and without
 * their per-day charges when those miss part of the exact cost (the CLI then spreads it by share).
 */
function retainedDailyRollups(
	rollups: Record<string, DailyRollupEntry> | undefined,
	totals: { tokens: number; actualTokens: number; exactCostDollars?: number },
	dailyInteractions: Record<string, number> | undefined,
): { dailyRollups?: Record<string, DailyRollupEntry> } {
	if (!rollups || !dailyRollupsCoverSession(rollups, totals)) { return {}; }
	const keepCharges = dailyChargesCoverSession(rollups, totals.exactCostDollars);
	const normalized: Record<string, DailyRollupEntry> = {};
	for (const [day, rollup] of Object.entries(rollups)) {
		const normalizedDay: DailyRollupEntry = { ...rollup, interactions: dailyInteractions?.[day] ?? 0 };
		if (!keepCharges) { delete normalizedDay.copilotExactCostDollars; }
		normalized[day] = normalizedDay;
	}
	return { dailyRollups: normalized };
}

/** What a session counts for: its totals, models, exact cost and split over days, without the view attributes. */
export type ImportedSessionNumbers = Pick<ImportedSessionParse,
	'tokens' | 'thinkingTokens' | 'actualTokens' | 'interactions' | 'modelUsage' | 'copilotNanoAiu' | 'dailyFractions' | 'dailyInteractions' | 'dailyExactUsage' | 'dailyRollups' | 'dailyCompactions'>;

/** The numbers of an extension entry in the CLI/desktop shape; unlike the full conversion it needs no usage analysis. */
export function extensionEntryNumbers(entry: SessionFileCache, lastModified: Date): ImportedSessionNumbers {
	const actualTokens = isCount(entry.actualTokens) ? entry.actualTokens : 0;
	const dailyRollups = importedDailyRollups(entry);
	const exactCostDollars = isCount(entry.copilotExactCostDollars)
		? entry.copilotExactCostDollars
		: Object.values(dailyRollups ?? {}).reduce((sum, day) => sum + (isCount(day.copilotExactCostDollars) ? day.copilotExactCostDollars : 0), 0);
	const daySplit = importedDailySplit(entry.dailyRollups, actualTokens, entry.interactions, lastModified, exactCostDollars);
	const tokens = actualTokens > 0 ? actualTokens : entry.tokens;
	return {
		// The desktop's parse keeps the actual (API-reported) total as its token count when there is one.
		tokens,
		thinkingTokens: isCount(entry.thinkingTokens) ? entry.thinkingTokens : 0,
		actualTokens,
		interactions: entry.interactions,
		modelUsage: entry.modelUsage,
		copilotNanoAiu: exactCostDollars > 0 ? Math.round(exactCostDollars / NANO_AIU_TO_DOLLARS) : 0,
		...daySplit,
		...retainedDailyRollups(dailyRollups, { tokens, actualTokens, exactCostDollars }, daySplit.dailyInteractions),
		...dailyCompactionsFromRollups(entry.dailyRollups),
	};
}

/**
 * Converts a current extension entry (see {@link isExtensionEntryCurrent}) into the CLI/desktop
 * session parse, deriving the view attributes (task category, lines of code, sub-agent calls,
 * the Efficiency slice) from the entry's usage analysis through the same shared helpers the
 * desktop's own parse uses. `lastModified` is the file's mtime (the day fallback).
 */
export function convertExtensionSessionEntry(entry: SessionFileCache, lastModified: Date): { data: ImportedSessionParse; usageAnalysis: SessionUsageAnalysis } {
	const usageAnalysis = entry.usageAnalysis as SessionUsageAnalysis;
	const subAgentCalls = countSessionSubAgentCalls(usageAnalysis);
	const data: ImportedSessionParse = {
		...extensionEntryNumbers(entry, lastModified),
		...(typeof entry.repository === 'string' && entry.repository ? { repository: entry.repository } : {}),
		...resolveSessionTaskAttribution(usageAnalysis, entry.title),
		...sessionLocFromUsageAnalysis(usageAnalysis),
		...(subAgentCalls > 0 ? { subAgentCalls } : {}),
		...importedCompactions(entry),
		usageAnalysis: toEfficiencySessionAnalysis(usageAnalysis),
		...(entry.repositoryResolved === true && typeof entry.repository === 'string' && entry.repository ? { viewAttributesResolved: true as const } : {}),
	};
	return { data, usageAnalysis };
}
