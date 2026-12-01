/**
 * Optimization backlog — one-click remediation for insight-engine findings.
 *
 * The insight engines (repeated tasks, tool curation, Copilot memory files) detect
 * improvement opportunities but mostly stop at reporting. This module turns those
 * findings into a typed, stable-id list of backlog items whose `plan()` produces a
 * ChangeSet: the exact file edits (before/after content) that would remediate the
 * item. See docs/features/OPTIMIZATION-BACKLOG.md for the full data flow and safety
 * rules, and docs/specs/optimization-backlog-ui.md for the extension UI follow-up.
 *
 * Safety rules, enforced here rather than by callers:
 * - `plan()` is a DRY RUN: it only reads, never writes.
 * - Every edit path is resolved against the workspace root and rejected when it
 *   would escape it (`resolveInsideWorkspace`) — applying never touches files
 *   outside the current workspace.
 * - Nothing is ever silently deleted: a removed MCP server entry is preserved as a
 *   commented-out block (JSONC config files) or as a `<file>.bak` copy (strict JSON
 *   files), and a removed skill is moved to `SKILL.md.disabled` next to the original.
 *
 * Pure Node (fs/path), no VS Code API, so the extension host, the CLI and the desktop
 * app share it. The webview never runs `plan()` — hosts serialize items with
 * `toBacklogItemView()` and send the ChangeSet from `plan()` as a payload (the
 * webview only ever imports the types from this module, which are erased at compile
 * time, so the fs import never reaches a webview bundle).
 */
import * as fs from 'fs';
import * as path from 'path';

import { suggestSkillName } from './repeatedTasks';
import type { MemoryFileEntry, MemoryFilesAnalysis, RepeatedTaskCluster, RepeatedTaskReport, ToolCurationAnalysis } from './types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type OptimizationBacklogItemKind = 'create-skill' | 'remove-unused-mcp' | 'remove-unused-skill' | 'promote-memory';

/** Display/sort order of the kinds — the backlog is grouped in this order. */
export const OPTIMIZATION_BACKLOG_KINDS: readonly OptimizationBacklogItemKind[] = [
	'create-skill',
	'remove-unused-mcp',
	'remove-unused-skill',
	'promote-memory',
];

export type ChangeSetEditAction = 'create' | 'edit' | 'move';

/** One file edit inside a ChangeSet. Paths are workspace-relative, forward-slashed. */
export interface ChangeSetEdit {
	/** `create`: file must not exist (or must already hold exactly `after`). `edit`: file must exist with content `before`. `move`: rename `path` to `toPath`, content unchanged. */
	action: ChangeSetEditAction;
	/** Workspace-relative, forward-slash path of the file this edit touches. */
	path: string;
	/** File content before the edit; `null` when the file does not exist yet. */
	before: string | null;
	/** File content after the edit (for `move`: identical to `before`). */
	after: string;
	/** For `move` edits: the workspace-relative destination path. */
	toPath?: string;
}

/**
 * The planned changes for one backlog item: a list of file edits with before/after
 * content. Produced by `plan()` — computing it never writes anything.
 */
export interface ChangeSet {
	itemId: string;
	kind: OptimizationBacklogItemKind;
	edits: ChangeSetEdit[];
	/** Set when the item needs no change (e.g. the target file already exists). */
	note?: string;
}

export interface OptimizationBacklogItem {
	kind: OptimizationBacklogItemKind;
	/** Stable id (`<kind>:<target>`), derived only from the finding, so the same data yields the same id across runs. */
	id: string;
	title: string;
	/** Human-readable evidence for the finding (counts, repositories, files — never full prompt text). */
	evidence: string;
	/**
	 * DRY RUN: compute the ChangeSet for this item. Only reads files; never writes.
	 * Throws OptimizationBacklogError if an edit would leave the workspace.
	 */
	plan(): ChangeSet;
}

/** The serializable view of a backlog item (what hosts send to a webview / print as JSON). */
export interface BacklogItemView {
	kind: OptimizationBacklogItemKind;
	id: string;
	title: string;
	evidence: string;
}

/** The insight-engine outputs the backlog is built from. All optional: absent data yields no items of that kind. */
export interface OptimizationBacklogInput {
	repeatedTasks?: RepeatedTaskReport | null;
	curation?: ToolCurationAnalysis | null;
	memoryFiles?: MemoryFilesAnalysis | null;
}

export interface OptimizationBacklogOptions {
	/** Absolute path of the current workspace. Every planned edit stays inside it. */
	workspaceRoot: string;
}

/** Error thrown when a planned or applied edit would leave the workspace, or a precondition fails. */
export class OptimizationBacklogError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'OptimizationBacklogError';
	}
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

/**
 * Resolve a workspace-relative path to an absolute path, throwing
 * OptimizationBacklogError when it would escape the workspace root. This is the
 * one choke point every planned/applied edit goes through, so applying a backlog
 * item can never write outside the current workspace (`..`, absolute paths and
 * symlinked-looking segments are all rejected by the relative-path check).
 */
export function resolveInsideWorkspace(workspaceRoot: string, relPath: string): string {
	const root = path.resolve(workspaceRoot);
	const abs = path.resolve(root, relPath);
	const rel = path.relative(root, abs);
	if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new OptimizationBacklogError(`refusing to touch "${relPath}": it resolves outside the workspace root "${root}"`);
	}
	return abs;
}

/**
 * The workspace-relative, forward-slash path of `absPath`, or null when it lies
 * outside the workspace root. Used to decide which discovered config files a
 * workspace-scoped change may touch.
 */
export function toWorkspaceRelativePath(workspaceRoot: string, absPath: string): string | null {
	const root = path.resolve(workspaceRoot);
	const rel = path.relative(root, path.resolve(absPath));
	if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) { return null; }
	return rel.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit hash, hex — dependency-free stable fingerprint for ids and redaction. */
function fnv1aHex(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

/** Read a text file, returning null when it is missing or unreadable. */
function readTextFile(absPath: string): string | null {
	try {
		return fs.readFileSync(absPath, 'utf8');
	} catch {
		return null;
	}
}

/** Collapse free text onto one line and cap it, so it can sit inside frontmatter or a heading. */
function oneLine(text: string, max = 200): string {
	const collapsed = text.replace(/\s+/g, ' ').trim();
	return collapsed.length > max ? collapsed.slice(0, max - 1).trimEnd() + '…' : collapsed;
}

function kindRank(kind: OptimizationBacklogItemKind): number {
	return OPTIMIZATION_BACKLOG_KINDS.indexOf(kind);
}

// ---------------------------------------------------------------------------
// Backlog building
// ---------------------------------------------------------------------------

/**
 * Build the optimization backlog from the insight engines' outputs. Items are
 * grouped by kind (in OPTIMIZATION_BACKLOG_KINDS order) and sorted by id inside each
 * group, so the same input always yields the same list in the same order. Duplicate
 * ids (two clusters suggesting the same skill name) collapse to the first item.
 */
export function buildOptimizationBacklog(input: OptimizationBacklogInput, options: OptimizationBacklogOptions): OptimizationBacklogItem[] {
	const workspaceRoot = path.resolve(options.workspaceRoot);
	const items: OptimizationBacklogItem[] = [];
	const seen = new Set<string>();
	const push = (item: OptimizationBacklogItem): void => {
		if (seen.has(item.id)) { return; }
		seen.add(item.id);
		items.push(item);
	};
	for (const cluster of input.repeatedTasks?.clusters ?? []) {
		push(createSkillItem(workspaceRoot, cluster));
	}
	for (const item of curationItems(workspaceRoot, input.curation)) {
		push(item);
	}
	for (const item of memoryItems(workspaceRoot, input.memoryFiles)) {
		push(item);
	}
	return items.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.id.localeCompare(b.id));
}

/** Group a backlog item list by kind, preserving order inside each group. */
export function groupBacklogByKind(items: readonly OptimizationBacklogItem[]): Record<OptimizationBacklogItemKind, OptimizationBacklogItem[]> {
	const groups = {} as Record<OptimizationBacklogItemKind, OptimizationBacklogItem[]>;
	for (const kind of OPTIMIZATION_BACKLOG_KINDS) { groups[kind] = []; }
	for (const item of items) { groups[item.kind].push(item); }
	return groups;
}

/** Find one backlog item by its stable id (null when absent). */
export function findBacklogItem(items: readonly OptimizationBacklogItem[], id: string): OptimizationBacklogItem | null {
	return items.find(i => i.id === id) ?? null;
}

/** The serializable view of an item — the webview/JSON payload shape (no functions). */
export function toBacklogItemView(item: OptimizationBacklogItem): BacklogItemView {
	return { kind: item.kind, id: item.id, title: item.title, evidence: item.evidence };
}

// ---------------------------------------------------------------------------
// Kind: create-skill (from repeated-task clusters)
// ---------------------------------------------------------------------------

/** Workspace-relative path a scaffolded skill lives at, per the repo's skill conventions. */
export function skillScaffoldRelPath(skillName: string): string {
	return `.github/skills/${skillName}/SKILL.md`;
}

function createSkillItem(workspaceRoot: string, cluster: RepeatedTaskCluster): OptimizationBacklogItem {
	const name = suggestSkillName(cluster);
	const id = `create-skill:${name}`;
	const relPath = skillScaffoldRelPath(name);
	const repos = cluster.repositories.length > 0
		? ` across ${cluster.repositories.length} ${cluster.repositories.length === 1 ? 'repository' : 'repositories'} (${cluster.repositories.join(', ')})`
		: '';
	const lastSeen = cluster.sessions[0]?.lastInteraction?.slice(0, 10) ?? 'unknown date';
	const evidence = `${cluster.sessionCount} session(s)${repos}; last seen ${lastSeen}`
		+ (cluster.repositories.length > 1 ? '; spans multiple repositories, so the scaffold is written into this workspace for review' : '');
	return {
		kind: 'create-skill',
		id,
		title: `Create skill '${name}' from a repeated task`,
		evidence,
		plan: (): ChangeSet => {
			const abs = resolveInsideWorkspace(workspaceRoot, relPath);
			const existing = readTextFile(abs);
			if (existing !== null) {
				return { itemId: id, kind: 'create-skill', edits: [], note: `${relPath} already exists — nothing to scaffold` };
			}
			return {
				itemId: id,
				kind: 'create-skill',
				edits: [{ action: 'create', path: relPath, before: null, after: renderSkillScaffold(name, cluster) }],
			};
		},
	};
}

/**
 * Render the SKILL.md scaffold for a cluster: Agent Skills frontmatter (`name` +
 * trigger-oriented `description`, double-quoted so arbitrary prompt text stays one
 * YAML scalar) over a review-me body grounded in the cluster's evidence.
 */
function renderSkillScaffold(name: string, cluster: RepeatedTaskCluster): string {
	const description = oneLine(`Run the task the user keeps starting sessions with: ${cluster.representativePrompt}`, 240);
	const examples = (cluster.examplePrompts ?? []).map(p => `> ${oneLine(p)}`);
	const keywords = cluster.sharedKeywords.map(k => `\`${k}\``).join(', ');
	return [
		'---',
		`name: ${name}`,
		`description: ${JSON.stringify(description)}`,
		'---',
		'',
		`# ${name}`,
		'',
		`> Scaffold drafted by ai-engineering-fluency from repeated sessions (backlog item \`create-skill:${name}\`). Review and edit before relying on it.`,
		'',
		'## When to use this skill',
		'',
		'Use this skill when a session starts with a request like:',
		'',
		`> ${oneLine(cluster.representativePrompt)}`,
		'',
		...(examples.length > 0 ? ['Other examples:', '', ...examples, ''] : []),
		...(keywords.length > 0 ? [`Shared keywords: ${keywords}`, ''] : []),
		`Evidence: ${cluster.sessionCount} sessions${cluster.repositories.length > 0 ? ` across ${cluster.repositories.join(', ')}` : ''}.`,
		'',
		'## Steps',
		'',
		'1. TODO: the first concrete step of the task.',
		'2. TODO: the next step.',
		'3. TODO: how to verify the result.',
		'',
	].join('\n');
}

// ---------------------------------------------------------------------------
// Kinds: remove-unused-mcp / remove-unused-skill (from tool curation)
// ---------------------------------------------------------------------------

function curationItems(workspaceRoot: string, curation: ToolCurationAnalysis | null | undefined): OptimizationBacklogItem[] {
	if (!curation) { return []; }
	return [...mcpCurationItems(workspaceRoot, curation), ...skillCurationItems(workspaceRoot, curation)];
}

/** Every config file an MCP server was discovered from (union over its tool entries). */
function collectServerConfigFiles(tools: readonly { source: string; server?: string; configFiles?: string[] }[]): Map<string, string[]> {
	const serverConfigFiles = new Map<string, string[]>();
	for (const tool of tools) {
		if (tool.source !== 'mcp' || !tool.server) { continue; }
		for (const file of tool.configFiles ?? []) {
			const list = serverConfigFiles.get(tool.server) ?? [];
			if (!list.includes(file)) { list.push(file); }
			serverConfigFiles.set(tool.server, list);
		}
	}
	return serverConfigFiles;
}

/** Unused-MCP items: servers with zero used tools and a config file inside the workspace. */
function mcpCurationItems(workspaceRoot: string, curation: ToolCurationAnalysis): OptimizationBacklogItem[] {
	const serverConfigFiles = collectServerConfigFiles(curation.availableTools);
	const items: OptimizationBacklogItem[] = [];
	for (const server of curation.underusedMcpServers) {
		if (server.usedToolCount > 0) { continue; }
		const files = [...new Set([...(server.configFiles ?? []), ...(serverConfigFiles.get(server.server) ?? [])])];
		// Only config files inside the current workspace may be edited; user-level
		// files (~/.mcp.json) and extension-contributed servers (no file) are left alone.
		const inside = files.map(f => toWorkspaceRelativePath(workspaceRoot, f)).filter((r): r is string => r !== null);
		if (inside.length === 0) { continue; }
		items.push(mcpRemovalItem(workspaceRoot, server.server, inside, files.length - inside.length, curation.windowDays, server.availableToolCount));
	}
	return items;
}

/** Unused-skill items: skills whose SKILL.md lives inside the workspace. */
function skillCurationItems(workspaceRoot: string, curation: ToolCurationAnalysis): OptimizationBacklogItem[] {
	const items: OptimizationBacklogItem[] = [];
	for (const tool of curation.unusedTools) {
		if (tool.source !== 'skill') { continue; }
		const rel = skillMdRelPath(workspaceRoot, tool);
		if (!rel) { continue; }
		items.push(skillRemovalItem(workspaceRoot, tool.name, rel, curation.windowDays));
	}
	return items;
}

/** The workspace-relative SKILL.md path of a skill entry, or null when it is not inside the workspace. */
function skillMdRelPath(workspaceRoot: string, tool: { skillPath?: string; configFiles?: string[] }): string | null {
	const skillMd = (tool.configFiles ?? []).find(f => f.endsWith('SKILL.md'))
		?? (tool.skillPath ? path.join(workspaceRoot, tool.skillPath) : undefined);
	if (!skillMd) { return null; }
	const rel = toWorkspaceRelativePath(workspaceRoot, skillMd);
	return rel && rel.endsWith('SKILL.md') ? rel : null;
}

function mcpRemovalItem(
	workspaceRoot: string,
	server: string,
	relFiles: string[],
	outsideCount: number,
	windowDays: number,
	toolCount: number,
): OptimizationBacklogItem {
	const id = `remove-unused-mcp:${server}`;
	const evidence = `0 of ${toolCount} tool(s) from MCP server '${server}' used in the last ${windowDays} days; configured in ${relFiles.join(', ')}`
		+ (outsideCount > 0 ? ` (+${outsideCount} config file(s) outside the workspace, left untouched)` : '');
	return {
		kind: 'remove-unused-mcp',
		id,
		title: `Remove unused MCP server '${server}' from its config`,
		evidence,
		plan: (): ChangeSet => planRemoveMcpServer(workspaceRoot, id, server, relFiles),
	};
}

/**
 * Plan removing one server entry from each of its config files inside the
 * workspace. Strict-JSON files get a `<file>.bak` copy of the original plus the
 * edited file; JSONC files (comments already present or tolerated) get the removed
 * entry appended as a commented-out block, so no entry is ever silently deleted.
 */
function planRemoveMcpServer(workspaceRoot: string, id: string, server: string, relFiles: string[]): ChangeSet {
	const edits: ChangeSetEdit[] = [];
	const notes: string[] = [];
	for (const rel of relFiles) {
		const abs = resolveInsideWorkspace(workspaceRoot, rel);
		const content = readTextFile(abs);
		if (content === null) {
			notes.push(`${rel}: not readable, skipped`);
			continue;
		}
		const strict = isStrictJson(content);
		const jsonc = !strict && isJsonc(content);
		if (!strict && !jsonc) {
			notes.push(`${rel}: could not parse as JSON/JSONC, skipped`);
			continue;
		}
		const { text: without, removed } = removeJsonObjectMember(content, ['servers'], server);
		if (removed === null) {
			notes.push(`${rel}: no '${server}' entry found, skipped`);
			continue;
		}
		if (strict) {
			// Strict JSON cannot hold comments, so preserve the original as a .bak copy.
			edits.push({ action: 'create', path: `${rel}.bak`, before: null, after: content });
			edits.push({ action: 'edit', path: rel, before: content, after: without });
		} else {
			// JSONC tolerates comments: append the removed entry as a commented-out block.
			const header = `Removed by ai-engineering-fluency (backlog item ${id}): the '${server}' MCP server had zero tool calls in the analysis window. Restore by uncommenting.`;
			edits.push({
				action: 'edit',
				path: rel,
				before: content,
				after: `${without.replace(/\s+$/, '')}\n\n${toCommentBlock(removed, header)}\n`,
			});
		}
	}
	return { itemId: id, kind: 'remove-unused-mcp', edits, ...(notes.length > 0 ? { note: notes.join('; ') } : {}) };
}

function skillRemovalItem(workspaceRoot: string, skillName: string, relSkillMd: string, windowDays: number): OptimizationBacklogItem {
	const id = `remove-unused-skill:${skillName}`;
	return {
		kind: 'remove-unused-skill',
		id,
		title: `Disable unused skill '${skillName}'`,
		evidence: `skill '${skillName}' (${relSkillMd}) was not invoked in the last ${windowDays} days; moved to '${relSkillMd}.disabled' — content preserved, nothing deleted`,
		plan: (): ChangeSet => {
			const abs = resolveInsideWorkspace(workspaceRoot, relSkillMd);
			const content = readTextFile(abs);
			if (content === null) {
				return { itemId: id, kind: 'remove-unused-skill', edits: [], note: `${relSkillMd} not found — nothing to move` };
			}
			const toRel = `${relSkillMd}.disabled`;
			resolveInsideWorkspace(workspaceRoot, toRel); // destination must stay inside too
			return {
				itemId: id,
				kind: 'remove-unused-skill',
				edits: [{ action: 'move', path: relSkillMd, toPath: toRel, before: content, after: content }],
			};
		},
	};
}

// ---------------------------------------------------------------------------
// Kind: promote-memory (from Copilot memory files)
// ---------------------------------------------------------------------------

function memoryItems(workspaceRoot: string, analysis: MemoryFilesAnalysis | null | undefined): OptimizationBacklogItem[] {
	if (!analysis) { return []; }
	const root = path.resolve(workspaceRoot);
	return analysis.files
		.filter(f => f.scope === 'repo' && f.workspaceName && path.resolve(f.workspaceName) === root)
		.sort((a, b) => a.mtimeMs - b.mtimeMs) // stalest first
		.map(f => memoryPromotionItem(workspaceRoot, f, analysis.staleDays));
}

function memoryPromotionItem(workspaceRoot: string, file: MemoryFileEntry, staleDays: number): OptimizationBacklogItem {
	// The id fingerprints the absolute memory-file path: stable across runs on this
	// machine, unique per file, and it never embeds the file's title (which could
	// contain free text).
	const id = `promote-memory:${fnv1aHex(file.path)}`;
	const stale = file.mtimeMs < Date.now() - staleDays * 24 * 60 * 60 * 1000;
	const evidence = `repo-scope memory '${oneLine(file.title, 80)}' (${(file.sizeBytes / 1024).toFixed(1)} KB, last edited ${new Date(file.mtimeMs).toISOString().slice(0, 10)}${stale ? ', stale' : ''}) for this workspace; the original file is left untouched`;
	return {
		kind: 'promote-memory',
		id,
		title: `Promote memory '${oneLine(file.title, 80)}' into AGENTS.md`,
		evidence,
		plan: (): ChangeSet => {
			const content = readTextFile(file.path);
			if (content === null) {
				return { itemId: id, kind: 'promote-memory', edits: [], note: `memory file ${file.path} is no longer readable — nothing to promote` };
			}
			const marker = `ai-engineering-fluency:promoted-memory ${id}`;
			const abs = resolveInsideWorkspace(workspaceRoot, 'AGENTS.md');
			const current = readTextFile(abs);
			if (current !== null && current.includes(marker)) {
				return { itemId: id, kind: 'promote-memory', edits: [], note: 'AGENTS.md already contains this promoted memory' };
			}
			const section = [
				'',
				`<!-- ${marker} -->`,
				`## Promoted memory: ${oneLine(file.title, 80)}`,
				'',
				`<!-- source: ${file.path} -->`,
				'',
				content.trimEnd(),
				'',
			].join('\n');
			const after = current === null ? section : `${current.replace(/\s+$/, '')}\n${section}`;
			return {
				itemId: id,
				kind: 'promote-memory',
				edits: [{ action: current === null ? 'create' : 'edit', path: 'AGENTS.md', before: current, after }],
			};
		},
	};
}

// ---------------------------------------------------------------------------
// JSON / JSONC member removal (text-level: everything but the removed entry is
// preserved byte-for-byte, including comments and formatting)
// ---------------------------------------------------------------------------

interface JsonMember {
	key: string;
	/** Start of the `"key"` token. */
	spanStart: number;
	/** End of the value. */
	spanEnd: number;
	/** Start of the value. */
	valueStart: number;
}

/** Skip whitespace and JSONC comments (`//...`, `/*... *\/`). */
function skipTrivia(text: string, i: number): number {
	for (;;) {
		while (i < text.length && /\s/.test(text[i])) { i++; }
		if (text.startsWith('//', i)) {
			const nl = text.indexOf('\n', i);
			i = nl === -1 ? text.length : nl + 1;
			continue;
		}
		if (text.startsWith('/*', i)) {
			const end = text.indexOf('*/', i + 2);
			i = end === -1 ? text.length : end + 2;
			continue;
		}
		return i;
	}
}

/** Scan a JSON string starting at `"`; returns the index just past the closing quote, or null. */
function scanStringEnd(text: string, i: number): number | null {
	i++; // opening quote
	while (i < text.length) {
		const c = text[i];
		if (c === '\\') { i += 2; continue; }
		if (c === '"') { return i + 1; }
		i++;
	}
	return null;
}

/** Scan one JSON value starting at i; returns the index just past it, or null. */
function scanValueEnd(text: string, i: number): number | null {
	const c = text[i];
	if (c === '"') { return scanStringEnd(text, i); }
	if (c === '{' || c === '[') { return scanBracketedEnd(text, i); }
	return scanLiteralEnd(text, i);
}

/** Scan a `{...}`/`[...]` value starting at `i`; returns the index just past the matching close, or null. */
function scanBracketedEnd(text: string, i: number): number | null {
	const open = text[i];
	const close = open === '{' ? '}' : ']';
	let depth = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"') {
			const end = scanStringEnd(text, i);
			if (end === null) { return null; }
			i = end;
			continue;
		}
		if (ch === open) { depth++; }
		else if (ch === close) {
			depth--;
			if (depth === 0) { return i + 1; }
		}
		i++;
	}
	return null;
}

/** Scan a number/true/false/null literal starting at `i`; returns the index just past it, or null. */
function scanLiteralEnd(text: string, i: number): number | null {
	const literal = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|^(?:true|false|null)\b/.exec(text.slice(i));
	return literal ? i + literal[0].length : null;
}

/** Scan the members of the JSON object starting at `objStart` (`{`). Null when malformed. */
function scanObjectMembers(text: string, objStart: number): JsonMember[] | null {
	if (text[objStart] !== '{') { return null; }
	const members: JsonMember[] = [];
	let i = skipTrivia(text, objStart + 1);
	for (;;) {
		// '}' here covers both an empty object and a JSONC trailing comma before it.
		i = skipTrivia(text, i);
		if (text[i] === '}') { return members; }
		const member = scanOneMember(text, i);
		if (!member) { return null; }
		members.push(member);
		i = skipTrivia(text, member.spanEnd);
		if (text[i] === ',') { i++; continue; }
		if (text[i] === '}') { return members; }
		return null;
	}
}

/** Scan one `"key": value` member starting at the opening quote of the key; null when malformed. */
function scanOneMember(text: string, i: number): JsonMember | null {
	if (text[i] !== '"') { return null; }
	const keyStart = i;
	const keyEnd = scanStringEnd(text, i);
	if (keyEnd === null) { return null; }
	let key: string;
	try {
		key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
	} catch {
		return null;
	}
	i = skipTrivia(text, keyEnd);
	if (text[i] !== ':') { return null; }
	i = skipTrivia(text, i + 1);
	const valueEnd = scanValueEnd(text, i);
	if (valueEnd === null) { return null; }
	return { key, spanStart: keyStart, spanEnd: valueEnd, valueStart: i };
}

/**
 * Remove the member `key` of the object at `objectPath` (e.g. `['servers']`) from
 * `text`, returning the new text and the removed entry's source (`"key": value`),
 * or `removed: null` when the member is absent or the text is malformed. Everything
 * outside the removed span — comments, formatting, other entries — is preserved
 * byte-for-byte; one adjacent comma is removed with the entry.
 */
export function removeJsonObjectMember(text: string, objectPath: string[], key: string): { text: string; removed: string | null } {
	const found = descendToObject(text, objectPath);
	if (!found) { return { text, removed: null }; }
	const index = found.members.findIndex(m => m.key === key);
	if (index === -1) { return { text, removed: null }; }
	const target = found.members[index];
	const span = removalSpan(text, found.objStart, found.members, index, target);
	return {
		text: text.slice(0, span.start) + text.slice(span.end),
		removed: text.slice(target.spanStart, target.spanEnd),
	};
}

/** Walk `objectPath` down from the top-level object; returns its members and opening-brace index, or null. */
function descendToObject(text: string, objectPath: string[]): { members: JsonMember[]; objStart: number } | null {
	const first = skipTrivia(text, 0);
	if (text[first] !== '{') { return null; }
	let objStart = first;
	let members = scanObjectMembers(text, objStart);
	if (!members) { return null; }
	for (const pathKey of objectPath) {
		const member = members.find(m => m.key === pathKey);
		if (!member || text[member.valueStart] !== '{') { return null; }
		objStart = member.valueStart;
		members = scanObjectMembers(text, objStart);
		if (!members) { return null; }
	}
	return { members, objStart };
}

/** The span to cut for member `index`: the entry plus one adjacent comma (and surrounding whitespace for the first member). */
function removalSpan(text: string, objStart: number, members: JsonMember[], index: number, target: JsonMember): { start: number; end: number } {
	if (index > 0) {
		// Remove the comma between the previous member and this one together with the entry.
		return { start: members[index - 1].spanEnd, end: target.spanEnd };
	}
	// First member: drop the entry and its trailing comma, plus the whitespace
	// around them, so '{ "a": 1, "b": 2 }' becomes '{"b": 2}'.
	let start = target.spanStart;
	while (start > objStart + 1 && /\s/.test(text[start - 1])) { start--; }
	let end = target.spanEnd;
	const after = skipTrivia(text, target.spanEnd);
	if (text[after] === ',') {
		end = after + 1;
		while (end < text.length && /\s/.test(text[end])) { end++; }
	}
	return { start, end };
}

/** True when the text parses as strict JSON (no comments, no trailing commas). */
export function isStrictJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** True when the text is JSONC: not strict JSON, but parseable once comments and trailing commas are stripped. */
export function isJsonc(text: string): boolean {
	if (isStrictJson(text)) { return false; }
	try {
		JSON.parse(stripJsoncTrivia(text));
		return true;
	} catch {
		return false;
	}
}

/** Remove JSONC comments and trailing commas, string-aware. Used only for parse checks. */
function stripJsoncTrivia(text: string): string {
	let out = '';
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === '"') {
			const end = scanStringEnd(text, i);
			if (end === null) { return text; }
			out += text.slice(i, end);
			i = end;
			continue;
		}
		const commentEnd = skipComment(text, i);
		if (commentEnd !== null) { i = commentEnd; continue; }
		if (c === ',' && isTrailingComma(text, i)) { i++; continue; }
		out += c;
		i++;
	}
	return out;
}

/** When `text[i]` starts a `//` or `/* ... *\/` comment, the index just past it (or end of text); else null. */
function skipComment(text: string, i: number): number | null {
	if (text.startsWith('//', i)) {
		const nl = text.indexOf('\n', i);
		return nl === -1 ? text.length : nl;
	}
	if (text.startsWith('/*', i)) {
		const end = text.indexOf('*/', i + 2);
		return end === -1 ? text.length : end + 2;
	}
	return null;
}

/** True when the comma at `i` is followed (over trivia) by `}` or `]` — a JSONC trailing comma. */
function isTrailingComma(text: string, i: number): boolean {
	const next = skipTrivia(text, i + 1);
	return text[next] === '}' || text[next] === ']';
}

/** Render removed source text as a `/* ... *\/` comment block that cannot terminate early. */
function toCommentBlock(removedEntry: string, header: string): string {
	const body = `${header}\n${removedEntry}`.split('\n').map(l => l.replace(/\*\//g, '*\\/'));
	return ['/*', ...body.map(l => ` * ${l}`), ' */'].join('\n');
}

// ---------------------------------------------------------------------------
// Applying a ChangeSet (the only writing code in this module)
// ---------------------------------------------------------------------------

export interface AppliedEdit {
	path: string;
	action: ChangeSetEditAction;
	toPath?: string;
	bytes: number;
}

export interface ApplyChangeSetOptions {
	/** When true, validate everything and report what would be written, but write nothing. */
	dryRun?: boolean;
}

/**
 * Apply a ChangeSet inside the workspace. This is the ONLY function in this module
 * that writes. Every edit path (and every move destination) is re-validated against
 * the workspace root, so a crafted ChangeSet cannot make it write outside the
 * workspace. `edit` preconditions check the on-disk content against `before` first,
 * so a file changed since `plan()` fails loudly instead of being clobbered. Nothing
 * is ever deleted. Returns what was (or would be) written.
 */
export function applyChangeSet(workspaceRoot: string, changeSet: ChangeSet, options: ApplyChangeSetOptions = {}): AppliedEdit[] {
	const root = path.resolve(workspaceRoot);
	const dryRun = options.dryRun === true;
	return changeSet.edits.map(edit => applyOneEdit(root, edit, dryRun));
}

/** Apply (or, on dry run, validate and report) one edit; every path is re-checked against the workspace root. */
function applyOneEdit(root: string, edit: ChangeSetEdit, dryRun: boolean): AppliedEdit {
	if (edit.action === 'move') { return applyMoveEdit(root, edit, dryRun); }
	checkWritePrecondition(root, edit);
	if (!dryRun) {
		const abs = resolveInsideWorkspace(root, edit.path);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, edit.after, 'utf8');
	}
	return { path: edit.path, action: edit.action, bytes: edit.after.length };
}

/** A `move` renames `path` to `toPath` inside the workspace; content is unchanged. */
function applyMoveEdit(root: string, edit: ChangeSetEdit, dryRun: boolean): AppliedEdit {
	const toRel = edit.toPath ?? `${edit.path}.bak`;
	const abs = resolveInsideWorkspace(root, edit.path);
	const toAbs = resolveInsideWorkspace(root, toRel);
	if (!dryRun) {
		if (!fs.existsSync(abs)) {
			throw new OptimizationBacklogError(`cannot move ${edit.path}: file does not exist`);
		}
		fs.mkdirSync(path.dirname(toAbs), { recursive: true });
		fs.renameSync(abs, toAbs);
	}
	return { path: edit.path, action: 'move', toPath: toRel, bytes: edit.after.length };
}

/** Refuse to clobber: `create` must not overwrite different content; `edit` must find exactly the planned `before`. */
function checkWritePrecondition(root: string, edit: ChangeSetEdit): void {
	const abs = resolveInsideWorkspace(root, edit.path);
	const existing = fs.existsSync(abs) ? readTextFile(abs) : null;
	if (edit.action === 'create') {
		if (existing !== null && existing !== edit.after) {
			throw new OptimizationBacklogError(`cannot create ${edit.path}: file already exists with different content`);
		}
		return;
	}
	if (edit.before === null ? existing !== null : existing !== edit.before) {
		throw new OptimizationBacklogError(`cannot edit ${edit.path}: on-disk content does not match the planned 'before' (file changed since plan()?)`);
	}
}

// ---------------------------------------------------------------------------
// Rendering (diff preview / redaction)
// ---------------------------------------------------------------------------

/** A line-oriented preview of one edit: `-` removed / `+` added lines (common prefix/suffix trimmed). */
function diffPreview(before: string | null, after: string): string[] {
	if (before === null) { return after.split('\n').map(l => `+ ${l}`); }
	const a = before.split('\n');
	const b = after.split('\n');
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) { prefix++; }
	let suffix = 0;
	while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) { suffix++; }
	const removed = a.slice(prefix, a.length - suffix);
	const added = b.slice(prefix, b.length - suffix);
	if (removed.length === 0 && added.length === 0) { return ['(no content change)']; }
	return [...removed.map(l => `- ${l}`), ...added.map(l => `+ ${l}`)];
}

/** Human-readable preview of a ChangeSet, as printed by `--apply <id> --dry-run`. */
export function formatChangeSet(changeSet: ChangeSet): string {
	const lines: string[] = [`ChangeSet for ${changeSet.itemId} (${changeSet.kind})`];
	if (changeSet.note) { lines.push(`note: ${changeSet.note}`); }
	if (changeSet.edits.length === 0) {
		lines.push('  (no file changes)');
		return lines.join('\n');
	}
	for (const edit of changeSet.edits) {
		if (edit.action === 'move') {
			lines.push(`  move ${edit.path} -> ${edit.toPath ?? ''}`);
			continue;
		}
		lines.push(`  ${edit.action} ${edit.path}`);
		lines.push(...diffPreview(edit.before, edit.after).map(l => `    ${l}`));
	}
	return lines.join('\n');
}

/**
 * A ChangeSet with all file content replaced by a `<redacted N chars, fnv1a:…>`
 * placeholder, keeping structure (paths, actions, before/after presence). For JSON
 * output that must not carry prompt or memory text unless explicitly opted in.
 */
export function redactChangeSet(changeSet: ChangeSet): ChangeSet {
	const redactText = (content: string): string => `<redacted ${content.length} chars, fnv1a:${fnv1aHex(content)}>`;
	return {
		...changeSet,
		edits: changeSet.edits.map(e => ({ ...e, before: e.before === null ? null : redactText(e.before), after: redactText(e.after) })),
	};
}
