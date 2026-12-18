/**
 * Shared utilities for CLI command option handling.
 * Helpers are extracted here when used across 3+ command files.
 */
import * as fs from 'fs';
import * as path from 'path';

/**
 * Returns true when the --json flag is present, suppressing human-readable output
 * in favour of machine-consumable JSON written to stdout.
 *
 * Commander option bags carry all flags of a command, so extra keys are allowed.
 */
export function shouldOutputJson(options: { json?: boolean; [key: string]: unknown }): boolean {
	return options.json === true;
}

/** Commander collector for a repeatable `--workspace <path>` option. */
export function collectWorkspaceOption(value: string, previous: string[] = []): string[] {
	return [...previous, value];
}

/**
 * The workspace folders a host named with `--workspace <path>` (repeatable), resolved to
 * absolute paths. Hosts that run the CLI from its own install folder (the JetBrains plugin
 * must, to find `sql-wasm.wasm`) use it to tell the CLI which project is open, since the
 * current directory then says nothing about it. Missing or non-directory entries are dropped.
 */
export function explicitWorkspaceFolders(options: { workspace?: unknown; [key: string]: unknown }): string[] {
	const raw = Array.isArray(options.workspace) ? options.workspace : [];
	const folders: string[] = [];
	for (const value of raw) {
		if (typeof value !== 'string' || value.trim() === '') { continue; }
		const resolved = path.resolve(value);
		let isDir = false;
		try { isDir = fs.statSync(resolved).isDirectory(); } catch { /* missing or unreadable */ }
		if (isDir && !folders.includes(resolved)) { folders.push(resolved); }
	}
	return folders;
}
