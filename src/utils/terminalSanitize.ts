/**
 * Neutralize control characters in text from repository files, session logs or servers before
 * it is written somewhere that interprets them, such as a terminal (CWE-150).
 *
 * Such text can carry ESC/OSC/CSI sequences that, printed verbatim, reprogram the reader's
 * terminal: set its title, drive the clipboard (OSC 52), or hide text that is actually there.
 * Sanitize each untrusted value, not the finished line, so the caller's own colour codes keep
 * working. JSON output does not go through here.
 */

/**
 * One line of printable text: C0 controls (including ESC and BEL), DEL and the C1 range are
 * replaced, then whitespace is collapsed, which also removes the line breaks that would let a
 * value forge report lines or escape its list item.
 */
export function sanitizeForDisplay(value: string): string {
	return value
		.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * For text that is meant to span lines (file previews, CSV, error reports): keeps tabs and
 * line breaks (CRLF becomes LF) and replaces every other control character, including a lone
 * CR, which would overwrite the line it is on.
 */
export function sanitizeBlockForTerminal(value: string): string {
	return value
		.replace(/\r\n/g, '\n')
		.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, ' ');
}
