/**
 * One RFC-4180 CSV cell, shared by every CSV export in `src/`.
 *
 * Text a spreadsheet would run as a formula (it starts with `=`, `+`, `-`, `@`, a tab or a CR) is
 * prefixed with a quote so it stays text: repository, model and folder names come from session files
 * and cannot be trusted. Numbers are never prefixed, so negatives stay numeric: pass them as
 * numbers, not as strings. `undefined` is an empty cell.
 */
export function csvCell(value: string | number | undefined): string {
	if (value === undefined) { return ''; }
	let s = String(value);
	if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) { s = `'${s}`; }
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
