/**
 * A small in-process request throttle for routes that answer without authentication.
 *
 * Two fixed-window budgets: one per client address, and one shared by every client. The
 * per-address budget stops a single noisy client; the shared budget bounds the total work a
 * flood can cause when it rotates or spoofs addresses, so the authenticated routes in the same
 * process keep answering. A request refused for its own address does not spend shared budget.
 *
 * This limits load from the application's side only. It cannot absorb a volumetric attack:
 * that needs a reverse proxy or CDN in front of the server, which the cache headers on the
 * public routes are written for.
 */
export interface ThrottleOptions {
	perClientMax: number;
	globalMax: number;
	windowMs: number;
	/** Most client addresses tracked at once; the oldest are dropped beyond it. */
	maxClients: number;
}

export type ThrottleVerdict =
	| { allowed: true }
	| { allowed: false; reason: 'client' | 'global'; retryAfterSeconds: number };

interface Window {
	count: number;
	resetAt: number;
}

export class RequestThrottle {
	private readonly clients = new Map<string, Window>();
	private shared: Window = { count: 0, resetAt: 0 };

	constructor(private readonly options: ThrottleOptions) {}

	/** Counts one request from `client` and says whether to serve it. */
	check(client: string, now: number = Date.now()): ThrottleVerdict {
		const { perClientMax, globalMax, windowMs } = this.options;
		let own = this.clients.get(client);
		if (!own || own.resetAt <= now) {
			this.makeRoom(now);
			own = { count: 0, resetAt: now + windowMs };
			this.clients.set(client, own);
		}
		if (own.count >= perClientMax) { return refused('client', own.resetAt, now); }
		if (this.shared.resetAt <= now) { this.shared = { count: 0, resetAt: now + windowMs }; }
		if (this.shared.count >= globalMax) { return refused('global', this.shared.resetAt, now); }
		own.count++;
		this.shared.count++;
		return { allowed: true };
	}

	/** Number of client addresses currently tracked. */
	get trackedClients(): number {
		return this.clients.size;
	}

	reset(): void {
		this.clients.clear();
		this.shared = { count: 0, resetAt: 0 };
	}

	/** Keeps the client map bounded: expired windows go first, then the oldest entries. */
	private makeRoom(now: number): void {
		if (this.clients.size < this.options.maxClients) { return; }
		for (const [key, window] of this.clients) { if (window.resetAt <= now) { this.clients.delete(key); } }
		while (this.clients.size >= this.options.maxClients) {
			const oldest = this.clients.keys().next().value;
			if (oldest === undefined) { break; }
			this.clients.delete(oldest);
		}
	}
}

function refused(reason: 'client' | 'global', resetAt: number, now: number): ThrottleVerdict {
	return { allowed: false, reason, retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
}
