import { normalizePathForDedup } from '../../src/utils/pathUtils';

/** Deduplicate a path list case/separator-insensitively, preserving first-seen order. */
export function dedupePathList(paths: (string | undefined)[]): string[] {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const r of paths) {
		const value = (typeof r === "string" ? r : "").trim();
		if (!value) { continue; }
		const key = normalizePathForDedup(value);
		if (seen.has(key)) { continue; }
		seen.add(key);
		merged.push(value);
	}
	return merged;
}
