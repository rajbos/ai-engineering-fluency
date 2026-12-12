/**
 * Keeps the Efficiency view's session sample (the last EFFICIENCY_BEHAVIOR_WEEKS of parsed
 * session files) in step with a refresh, so opening the view does not need its own walk over
 * every session file.
 *
 * A refresh re-reads only its own window (the last 30 days or so), which is shorter than the
 * sample. Within that window its reading replaces the sample's; older entries stay as they were.
 */

export interface SampleSource<T> {
	sessionFile: string;
	mtime: number;
	sessionData: T;
}

export interface SpliceOptions {
	/** Start of the window the refresh read in full: files modified at or after it come from `fresh`. */
	windowCutoffMs: number;
	/** Start of the sample: anything modified before it drops out. */
	sampleCutoffMs: number;
	/** Normalizes a path so the same file spelled two ways is one entry. */
	normalize: (sessionFile: string) => string;
	/**
	 * For a file inside the window that is missing from `fresh`: whether it still exists. True keeps
	 * its previous reading (its parse errored, or was deferred to the background); false drops it
	 * from the sample (it was deleted).
	 */
	stillExists: (normalizedFile: string) => boolean;
}

export function spliceSessionSample<T>(
	current: readonly SampleSource<T>[],
	fresh: readonly SampleSource<T>[],
	options: SpliceOptions,
): SampleSource<T>[] {
	const { windowCutoffMs, sampleCutoffMs, normalize, stillExists } = options;
	const incoming = fresh.filter(f => f.mtime >= sampleCutoffMs);
	const incomingKeys = new Set(incoming.map(f => normalize(f.sessionFile)));
	const kept = current.filter(s => {
		if (s.mtime < sampleCutoffMs) { return false; }
		const key = normalize(s.sessionFile);
		if (incomingKeys.has(key)) { return false; }
		// Inside the window the refresh attempted every file it found, so an entry it did not
		// return either failed to parse this time (keep the last good reading) or is gone.
		return s.mtime < windowCutoffMs || stillExists(key);
	});
	return [
		...kept,
		...incoming.map(f => ({ sessionFile: f.sessionFile, mtime: f.mtime, sessionData: f.sessionData })),
	];
}
