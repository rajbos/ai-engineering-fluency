/**
 * Resource bounds for replaying Copilot Chat delta-format session logs
 * (`{ kind, k, v }` lines, see `applyDelta` in tokenEstimation.ts and sessionParser.ts).
 *
 * A delta's key path can address an array element by index. Without a bound, one
 * ~60-byte line such as `{"kind":1,"k":["requests","4294967294"],"v":{}}` turns the
 * `requests` array into a sparse array of length ~4.3 billion. Every consumer that then
 * walks it (`for...of`, `.filter`, or a "pad to length" loop) spends minutes of CPU, or
 * runs out of memory, on holes. Real logs only update existing entries or append one
 * past the end, so an index may sit at most {@link MAX_DELTA_ARRAY_GAP} past the current
 * length and never above {@link MAX_DELTA_ARRAY_INDEX}; deltas beyond that are ignored
 * like any other malformed line. (PA-01, docs/SECURITY-TESTING.md)
 */

/** Highest array index a delta may address: walking 1M holes costs milliseconds. */
export const MAX_DELTA_ARRAY_INDEX = 1_000_000;

/** How far past an array's current end a delta may write (tolerates a few dropped lines). */
export const MAX_DELTA_ARRAY_GAP = 1_000;

/**
 * True when `seg` is a decimal array index that is safe to address on an array of
 * `arrayLength` elements: at most {@link MAX_DELTA_ARRAY_GAP} past the end and no
 * higher than {@link MAX_DELTA_ARRAY_INDEX}.
 */
export function isBoundedDeltaArrayIndex(seg: string, arrayLength: number): boolean {
	if (!/^\d{1,7}$/.test(seg)) { return false; }
	const idx = Number(seg);
	return idx <= MAX_DELTA_ARRAY_INDEX && idx <= arrayLength + MAX_DELTA_ARRAY_GAP;
}

/**
 * Append every item to `target` without `target.push(...items)`, which throws
 * `RangeError: Maximum call stack size exceeded` once `items` has a few hundred
 * thousand elements (one large `kind: 2` line would otherwise abort the whole parse).
 */
export function appendAll(target: unknown[], items: readonly unknown[]): void {
	for (const item of items) { target.push(item); }
}
