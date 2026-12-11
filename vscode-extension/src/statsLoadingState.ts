/**
 * Whether the numbers on show are still being filled in, and how every open view is told.
 *
 * The rule this serves: a view opens with the data the extension already holds and says that
 * more is coming. A full-screen loader is only for a view that holds nothing to show. The
 * status bar paints cached numbers seconds after a start, so a view that opened on a loader
 * (or showed "today: 0" unmarked) for the whole scan looked broken next to it.
 * `test/unit/loadingScreenGuard.test.ts` keeps new views to the same rule.
 *
 * Numbers are provisional from the start: the first thing shown is the cache-only instant
 * paint. They stop being provisional when a full scan publishes, fails, or a follower window
 * stops waiting for the leader's snapshot.
 */

/** The minimum of a webview panel needed to post to it. */
interface Postable { webview: { postMessage(message: object): unknown } }

/** How long a view waits for the scan before it starts its own full build anyway. */
export const MAX_SCAN_WAIT_MS = 2 * 60 * 1000;

export class StatsLoadingState<Preload> {
	private _active = true;
	private waiting: (() => void)[] = [];
	private held: { preloaded: Preload[]; generation: number } | undefined;

	/** @param panels Every open panel that shows the banner; closed ones are `undefined`. */
	constructor(private readonly panels: () => (Postable | undefined)[]) {}

	get active(): boolean { return this._active; }

	/**
	 * Resolves as soon as the numbers are complete; at once when they already are. With
	 * `maxWaitMs` also when that takes longer: a scan that hangs or was dropped never settles.
	 */
	whenSettled(maxWaitMs?: number): Promise<void> {
		if (!this._active) { return Promise.resolve(); }
		return new Promise(resolve => {
			const timer = maxWaitMs === undefined ? undefined : setTimeout(resolve, maxWaitMs);
			this.waiting.push(() => { clearTimeout(timer); resolve(); });
		});
	}

	/** Returns whether the state changed. A change is sent to every open view. */
	set(active: boolean): boolean {
		if (!active) { this.held = undefined; }
		if (this._active === active) { return false; }
		this._active = active;
		this.broadcast();
		if (!active) { for (const resolve of this.waiting.splice(0)) { resolve(); } }
		return true;
	}

	/** Tells every open view the current state. Also the answer to a view asking on load. */
	broadcast(): void {
		for (const panel of this.panels()) {
			void panel?.webview.postMessage({ command: 'statsLoading', loading: this._active });
		}
	}

	/** Keeps the cached sessions the instant paint was built from, for views opened before the scan is done. */
	hold(preloaded: Preload[], generation: number): void {
		if (this._active) { this.held = { preloaded, generation }; }
	}

	/** Those sessions, unless the scan has published or the caches were cleared since. */
	heldFor(currentGeneration: number): Preload[] | undefined {
		return this._active && this.held?.generation === currentGeneration ? this.held.preloaded : undefined;
	}
}
