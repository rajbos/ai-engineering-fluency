// Horizontal swipe detection for the Wrapped deck (touch screens: tablets, vscode.dev on a phone).

/** A swipe has to travel this far sideways. */
export const SWIPE_MIN_DISTANCE = 48;
/** A slower drag is a scroll or a long press, not a swipe. */
export const SWIPE_MAX_MS = 800;

/**
 * Which way a finished touch gesture moves the deck: 1 for the next slide (finger moved left),
 * -1 for the previous one, 0 when it was not a horizontal swipe (too short, too slow, or mostly
 * vertical, which is a scroll).
 */
export function swipeDirection(deltaX: number, deltaY: number, durationMs: number): -1 | 0 | 1 {
	if (durationMs > SWIPE_MAX_MS || Math.abs(deltaX) < SWIPE_MIN_DISTANCE || Math.abs(deltaX) < Math.abs(deltaY) * 1.5) { return 0; }
	return deltaX < 0 ? 1 : -1;
}

/** Calls `onSwipe` with the direction of every horizontal one-finger swipe on `target`. */
export function onHorizontalSwipe(target: Document | HTMLElement, onSwipe: (direction: -1 | 1) => void): void {
	let start: { x: number; y: number; at: number } | undefined;
	target.addEventListener('touchstart', event => {
		const touches = (event as TouchEvent).touches;
		start = touches.length === 1 ? { x: touches[0].clientX, y: touches[0].clientY, at: Date.now() } : undefined;
	}, { passive: true });
	target.addEventListener('touchcancel', () => { start = undefined; }, { passive: true });
	target.addEventListener('touchend', event => {
		const touch = (event as TouchEvent).changedTouches[0];
		if (!start || !touch) { return; }
		const direction = swipeDirection(touch.clientX - start.x, touch.clientY - start.y, Date.now() - start.at);
		start = undefined;
		if (direction !== 0) { onSwipe(direction); }
	}, { passive: true });
}
