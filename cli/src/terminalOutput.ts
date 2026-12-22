/**
 * Terminal safety for the CLI's two outputs that are not built value by value (CWE-150).
 * Single values use sanitizeForDisplay() from src/utils/terminalSanitize.ts.
 */
import { format } from 'util';
import { sanitizeBlockForTerminal } from '../../src/utils/terminalSanitize';

type DiagnosticMethod = 'error' | 'warn' | 'info' | 'debug';

/**
 * Strip control characters from everything written through these console methods. They carry
 * diagnostics from the shared src/ modules: session file paths and parse errors that quote
 * file content. Colour codes passed to them are stripped too.
 */
export function sanitizeConsoleDiagnostics(target: Pick<Console, DiagnosticMethod>): void {
	for (const method of ['error', 'warn', 'info', 'debug'] as const) {
		const write = target[method].bind(target);
		target[method] = (...args: unknown[]) => write(sanitizeBlockForTerminal(format(...args)));
	}
}

/**
 * CSV for `--csv -`: repository and model names come from session files. Keeps tabs and the
 * RFC-4180 CRLF line endings; every other control character becomes a space.
 */
export function csvForStdout(csv: string): string {
	return csv.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\r(?!\n)/g, ' ');
}
