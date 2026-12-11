/**
 * Records when named pieces of work ran on a thread, so an event-loop stall report (which arrives
 * up to a report interval after the stall, see eventLoopMonitor.ts) can say what was going on.
 */

interface BusyInterval { label: string; start: number; end?: number; blocking?: boolean }

export interface BusyTracker {
	/** Runs `fn`, recording `label` as busy from now until it settles (sync throws included). */
	track<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
	/** Runs the synchronous `fn`, recording `label` as having blocked the thread if it took noticeably long. */
	trackSync<T>(label: string, fn: () => T): T;
	/** Distinct labels whose work overlapped [from, to], in the order they started. */
	labelsDuring(from: number, to: number): string[];
	/** Work known to have blocked the thread during [from, to], shortest first, so nested work precedes what contains it. */
	blockersDuring(from: number, to: number): { label: string; ms: number }[];
}

/** Shorter blocking work is not recorded: it cannot explain a stall, and may run thousands of times. */
const MIN_BLOCKING_MS = 50;

/**
 * Intervals older than `retainMs` are dropped. Concurrent asynchronous work is listed together: those
 * labels are a lead, not proof of which one blocked the thread. Blocking work is proof: while it ran,
 * nothing else could.
 */
export function createBusyTracker(now: () => number = Date.now, retainMs = 60_000): BusyTracker {
	let intervals: BusyInterval[] = [];
	const prune = (): void => {
		const cutoff = now() - retainMs;
		intervals = intervals.filter(i => i.end === undefined || i.end >= cutoff);
	};
	const during = (from: number, to: number): BusyInterval[] =>
		intervals.filter(i => i.start <= to && (i.end ?? Number.POSITIVE_INFINITY) >= from);
	const trackSync = <T>(label: string, fn: () => T): T => {
		const start = now();
		try {
			return fn();
		} finally {
			const end = now();
			if (end - start >= MIN_BLOCKING_MS) {
				intervals.push({ label, start, end, blocking: true });
				prune();
			}
		}
	};
	return {
		async track<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
			const interval: BusyInterval = { label, start: now() };
			intervals.push(interval);
			try {
				// Up to its first await, asynchronous work blocks like any other.
				return await trackSync(label, fn);
			} finally {
				interval.end = now();
				prune();
			}
		},
		trackSync,
		labelsDuring(from: number, to: number): string[] {
			return [...new Set(during(from, to).map(i => i.label))];
		},
		blockersDuring(from: number, to: number): { label: string; ms: number }[] {
			return during(from, to)
				.filter(i => i.blocking)
				.map(i => ({ label: i.label, ms: (i.end ?? to) - i.start }))
				.sort((a, b) => a.ms - b.ms);
		},
	};
}

const MAX_LISTED = 5;
const MAX_PARTIAL = 3;

/**
 * What a stall of `maxMs`, reported at `at` for the `windowMs` before it, was about. Work that blocked the
 * thread for at least half the stall is named as the cause; otherwise what is known to have blocked for part of
 * it is listed with everything else that was running.
 */
export function describeStallCause(busy: BusyTracker, stall: { maxMs: number; windowMs: number }, at: number): string {
	const from = at - stall.windowMs;
	const blockers = busy.blockersDuring(from, at);
	const name = (b: { label: string; ms: number }): string => `${b.label} (${Math.round(b.ms)}ms)`;
	const cause = blockers.find(b => b.ms >= stall.maxMs / 2);
	if (cause) { return `Blocked by: ${name(cause)}.`; }
	const partial = blockers.slice(-MAX_PARTIAL).reverse();
	const running = listLabels(busy.labelsDuring(from, at).filter(l => !partial.some(b => b.label === l)));
	if (partial.length === 0) { return running ? `Running at the time: ${running}.` : 'No known step was running.'; }
	return `Partly blocked by: ${partial.map(name).join(', ')}.${running ? ` Also running: ${running}.` : ''}`;
}

function listLabels(labels: string[]): string {
	const more = labels.length > MAX_LISTED ? `, and ${labels.length - MAX_LISTED} more` : '';
	return `${labels.slice(0, MAX_LISTED).join(', ')}${more}`;
}
