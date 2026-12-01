/**
 * Reads the user's repo-group rules file: the one place every host (CLI, VS Code extension,
 * desktop app) learns which repositories fold into which named group ("work", "oss", a client).
 * The rules themselves are validated by `parseRepoGroupRules()` in repoCostReport.ts.
 *
 * Node-only (filesystem), like workspaceGroupingProbes.ts; the pure grouping stays in
 * repoCostReport.ts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseRepoGroupRules, type RepoGroupRule } from './repoCostReport';

/** Default rules location, used when no explicit file is given and the file exists. */
export function defaultRepoGroupsPath(homeDirectory: string = os.homedir()): string {
	return path.join(homeDirectory, '.ai-fluency', 'repo-groups.json');
}

/**
 * Load the rules from `explicit`, or from the default location when it is omitted. A missing
 * default file means "no groups" and returns `[]`; a missing explicit file, or a file that does
 * not parse, throws so a bad config never silently disables grouping.
 */
export async function loadRepoGroupRules(explicit?: string, homeDirectory?: string): Promise<RepoGroupRule[]> {
	const file = explicit ?? defaultRepoGroupsPath(homeDirectory);
	let raw: string;
	try {
		raw = await fs.promises.readFile(file, 'utf8');
	} catch {
		if (explicit) { throw new Error(`Cannot read repo groups file: ${file}`); }
		return [];
	}
	try {
		return parseRepoGroupRules(JSON.parse(raw));
	} catch (e) {
		throw new Error(`Invalid repo groups file ${file}: ${(e as Error).message}`);
	}
}
