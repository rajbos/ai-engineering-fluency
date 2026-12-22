/**
 * Disk cache of full per-session usage analyses (`~/.ai-engineering-fluency/cli-analysis-cache.json`).
 *
 * Usage Analysis needs the whole `SessionUsageAnalysis` of every recent session, while the
 * session cache keeps only a slim copy, so each run re-read and re-analysed all of them: a warm
 * `all --json` on a large history took minutes. It is a separate file so token-only commands
 * never pay for reading it, and only sessions inside the recent window are kept in it.
 *
 * Owner-only like the session cache. The session's first prompt is not stored; callers that
 * need it (Skill Suggestions) analyse the session themselves.
 *
 * Loading, saving and disabling are driven by cliCache.ts.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { SessionUsageAnalysis } from '../../src/types';
import packageJson from '../package.json';
import { getCacheDir } from './dataDir';
import { mkdirPrivateSync, writePrivateTempFileSync } from './privateFsSync';

/**
 * Sessions last active longer ago than this are not kept: Usage Analysis looks back to the
 * start of last month at most (62 days).
 */
export const ANALYSIS_CACHE_MAX_AGE_MS = 70 * 24 * 60 * 60 * 1000;

/** A backstop on the file size, well above a heavy user's recent window. */
const MAX_ENTRIES = 10_000;

interface Entry {
	/** The version of the session the analysis was made of. */
	stamp: string;
	/** When that version was last written (ms since epoch), for expiry. */
	activeMs: number;
	analysis: SessionUsageAnalysis;
}

/** `null` until first used, so commands that analyse nothing never read the file. */
let entries: Map<string, Entry> | null = null;
let dirty = false;

function cachePath(): string { return path.join(getCacheDir(), 'cli-analysis-cache.json'); }

/** A release can change how sessions are analysed, so its version is part of the file's. */
function fileVersion(cacheVersion: number): string { return `${cacheVersion}:${packageJson.version}`; }

function load(cacheVersion: number): Map<string, Entry> {
	if (entries) { return entries; }
	entries = new Map();
	try {
		const parsed = JSON.parse(fs.readFileSync(cachePath(), 'utf-8')) as { version: string; entries: Record<string, Entry> };
		if (parsed.version === fileVersion(cacheVersion)) { entries = new Map(Object.entries(parsed.entries)); }
	} catch { /* none yet, or unreadable: start fresh */ }
	return entries;
}

/** Forget what was read, so the next lookup reads the file again. */
export function resetAnalysisCache(): void {
	entries = null;
	dirty = false;
}

export function getPersistedAnalysis(cacheVersion: number, filePath: string, stamp: string): SessionUsageAnalysis | undefined {
	const entry = load(cacheVersion).get(filePath);
	return entry?.stamp === stamp ? entry.analysis : undefined;
}

export function setPersistedAnalysis(cacheVersion: number, filePath: string, stamp: string, activeMs: number, analysis: SessionUsageAnalysis): void {
	if (Date.now() - activeMs > ANALYSIS_CACHE_MAX_AGE_MS) { return; }
	const map = load(cacheVersion);
	const { firstUserPrompt: _prompt, ...rest } = analysis;
	// Re-inserted last, so the entry cap drops the least recently written.
	map.delete(filePath);
	map.set(filePath, { stamp, activeMs, analysis: rest });
	dirty = true;
}

/** Write the cache if anything was added since it was read or last written. Best effort. */
export function saveAnalysisCache(cacheVersion: number): void {
	if (!entries || !dirty) { return; }
	const oldest = Date.now() - ANALYSIS_CACHE_MAX_AGE_MS;
	for (const [key, entry] of entries) {
		if (entry.activeMs < oldest) { entries.delete(key); }
	}
	for (const key of entries.keys()) {
		if (entries.size <= MAX_ENTRIES) { break; }
		entries.delete(key);
	}
	const target = cachePath();
	const tmpPath = `${target}.${process.pid}.tmp`;
	try {
		mkdirPrivateSync(getCacheDir());
		writePrivateTempFileSync(tmpPath, JSON.stringify({ version: fileVersion(cacheVersion), entries: Object.fromEntries(entries) }));
		fs.renameSync(tmpPath, target);
		dirty = false;
	} catch {
		try { fs.unlinkSync(tmpPath); } catch { /* not created */ }
	}
}
