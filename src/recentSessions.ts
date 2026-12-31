import { getTimeWindowStartDayKey } from './timeWindows';

export type RecentSessionBuckets<T> = {
	last7: T[];
	last30: T[];
	currentMonth: T[];
};

export type RecentSessionBucketItem<T> = {
	activityKey: string;
	interactions: number;
	value: T;
	/**
	 * For a long-running session counted per period (a Copilot app Project session): the row
	 * for the window starting at `startKey`, or null when it had no activity there. When set,
	 * it replaces `value` and `activityKey` for every bucket.
	 */
	valueForWindow?: (startKey: string) => { value: T; interactions: number } | null;
};

/** The item's row and sort weight for a window starting at `startKey`, or null when it falls outside. */
export function recentSessionForWindow<T>(item: RecentSessionBucketItem<T>, startKey: string): { value: T; interactions: number } | null {
	if (item.valueForWindow) { return item.valueForWindow(startKey); }
	return item.activityKey >= startKey ? { value: item.value, interactions: item.interactions } : null;
}

/** Rows for one window, most interactions first. */
export function buildRecentSessionBucket<T>(items: RecentSessionBucketItem<T>[], startKey: string): T[] {
	return items
		.map(item => recentSessionForWindow(item, startKey))
		.filter((entry): entry is { value: T; interactions: number } => entry !== null)
		.sort((a, b) => b.interactions - a.interactions)
		.map(entry => entry.value);
}

export function buildRecentSessionBuckets<T>(
	items: RecentSessionBucketItem<T>[],
	now: Date,
): RecentSessionBuckets<T> {
	return {
		last7: buildRecentSessionBucket(items, getTimeWindowStartDayKey('last7', now)),
		last30: buildRecentSessionBucket(items, getTimeWindowStartDayKey('last30', now)),
		currentMonth: buildRecentSessionBucket(items, getTimeWindowStartDayKey('currentMonth', now)),
	};
}

/** Placeholder key the per-turn efficiency counters use when a turn carries no model id. */
const UNKNOWN_MODEL_KEY = 'unknown';

/**
 * Returns every model a session actually used, token-attributed models first.
 *
 * `modelUsage` only lists models that produced an attributable usage record, so a model
 * that served turns without one is missing there while still being counted per turn in
 * `modelEfficiency`. The Recent Sessions Models column, its pill filters and the
 * Copilot Fusion badge all read this list, so both sources are unioned — otherwise a model
 * can rank in "Most used models locally" while no session row ever mentions it. The
 * `unknown` placeholder is dropped from the efficiency side: it is not a model anyone can
 * look up or filter on.
 */
export function collectSessionModelIds(
	modelUsage: { [model: string]: unknown } | undefined,
	modelEfficiency: { [model: string]: unknown } | undefined,
): string[] {
	const models = withoutSyntheticModels(Object.keys(modelUsage ?? {}));
	for (const model of Object.keys(modelEfficiency ?? {})) {
		if (model === UNKNOWN_MODEL_KEY || isSyntheticModelId(model) || models.includes(model)) { continue; }
		models.push(model);
	}
	return models;
}

/**
 * Whether a model id is the harness placeholder (`<synthetic>`) that Claude Code / Claude Desktop
 * stamp on messages the harness wrote itself (interrupts, local command output). It never served a
 * request, so it is noise in a session's model list and in the model filter.
 */
export function isSyntheticModelId(model: string): boolean {
	return model.trim().toLowerCase() === '<synthetic>';
}

/** The model ids without the `<synthetic>` placeholder. */
export function withoutSyntheticModels(models: readonly string[]): string[] {
	return models.filter(model => !isSyntheticModelId(model));
}

/** Longest session-title fallback taken from a first prompt. */
const PROMPT_TITLE_MAX_CHARS = 60;

/**
 * The title a Recent Sessions row shows: the session's own title when it has one, else the first
 * line of its first prompt (cut to a readable length), else null. Sessions started from Claude
 * Desktop, or read by the CLI/desktop app, often carry no stored title at all, which otherwise left
 * a column of identical "Untitled session" rows.
 */
export function resolveSessionDisplayTitle(title: string | null | undefined, firstUserPrompt: string | null | undefined): string | null {
	const own = title?.trim();
	if (own) { return own; }
	const firstLine = firstUserPrompt?.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0);
	if (!firstLine) { return null; }
	return firstLine.length > PROMPT_TITLE_MAX_CHARS ? `${firstLine.slice(0, PROMPT_TITLE_MAX_CHARS).trimEnd()}…` : firstLine;
}
