/**
 * Shares one running job per key between callers. The analysis pool uses it so a file being parsed
 * for one view (the startup scan, the full-year chart walk, Efficiency) is not parsed a second time
 * for another (Wrapped) that reaches the same file version while the first parse is still queued or
 * running: the second caller waits on that parse instead.
 */
export class SharedInFlight<T> {
	private readonly running = new Map<string, Promise<T>>();

	/** The running job for `key`, after calling `onJoin`; otherwise starts `start()` and shares it until it settles. */
	run(key: string, start: () => Promise<T>, onJoin?: () => void): Promise<T> {
		const existing = this.running.get(key);
		if (existing) {
			onJoin?.();
			return existing;
		}
		const job = start();
		this.running.set(key, job);
		const forget = (): void => { if (this.running.get(key) === job) { this.running.delete(key); } };
		job.then(forget, forget);
		return job;
	}

	get size(): number { return this.running.size; }
}
