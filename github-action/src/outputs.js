/** Step-output helpers, kept apart from index.js so tests can import them without running the action. */

/**
 * Format a step-output value. Outputs carry numbers, booleans and a comment URL, some of them
 * taken from API responses, so only those shapes are accepted: finite numbers and booleans are
 * re-serialized, and strings must be a single line of printable, non-space characters.
 */
export function formatOutputValue(value) {
	if (typeof value === 'boolean') { return value ? 'true' : 'false'; }
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) { throw new Error(`invalid output value: ${value}`); }
		return String(value);
	}
	if (typeof value === 'string' && /^[\x21-\x7e]*$/.test(value)) { return value; }
	throw new Error('invalid output value: expected a number, boolean or single-token string');
}

/**
 * A finite number, or 0. Totals from the CLI JSON feed the numeric outputs, and a missing or
 * malformed field must report 0 rather than fail the step in formatOutputValue.
 */
export function finiteOrZero(value) {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
