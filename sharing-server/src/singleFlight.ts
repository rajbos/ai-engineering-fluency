/**
 * Runs `run` for `key` unless a run for that key is already in progress, in which case the
 * caller gets that run's result. A cache alone does not stop concurrent requests from each
 * starting the same GitHub check, because it is filled only once a check finishes.
 *
 * `inFlight` holds only runs that have not settled; a failed run is not remembered, so the
 * next caller starts a new one.
 */
export function singleFlight<K, V>(inFlight: Map<K, Promise<V>>, key: K, run: () => Promise<V>): Promise<V> {
	const running = inFlight.get(key);
	if (running) { return running; }
	const started = run().finally(() => inFlight.delete(key));
	inFlight.set(key, started);
	return started;
}
