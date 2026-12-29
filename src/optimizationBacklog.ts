/**
 * Optimization backlog: turns insights into reviewable, safe changes.
 *
 * Collects actionable items from the existing insight engines (repeated tasks
 * -> skill scaffold, tool curation -> unused MCP server / skill, server-side
 * Copilot memories -> promotion into AGENTS.md) into one typed list. Each item
 * can `apply()`, which only *plans* the change as a {@link ChangeSet}; nothing
 * is written until a host passes that change set to {@link writeChangeSet}.
 *
 * Safety rules (see docs/features/OPTIMIZATION-BACKLOG.md):
 *  - every path is confined to the workspace root; anything else is skipped — paths are
 *    re-validated (symlinks resolved) at write time in `writeChangeSet()`, not just at
 *    planning time
 *  - no clobbering: `create` never overwrites, `modify` is refused when the file changed
 *    since planning — the precondition is checked even in dry runs, so a preview cannot
 *    promise a change the real write would refuse
 *  - user content is never deleted: removed MCP entries leave a `.bak` copy of
 *    the whole file, removed skills are renamed to `SKILL.md.bak`
 *  - the scaffolded skill never embeds prompt text, only shared keywords; payloads that
 *    must not carry prompt or memory text go out redacted (`redactChangeSet()`,
 *    `toBacklogJson()` without `promptsIncluded`)
 *
 * Pure Node (fs/path/crypto), no VS Code API, so the extension and the CLI share it.
 */
import * as crypto from 'crypto';
import { promises as fsp } from 'fs';
import * as path from 'path';

import { resolveSkillTarget, suggestSkillName, describeCadence } from './repeatedTasks';
import { renderPromotionMarkdown } from './copilotServerMemories';
import type { RepeatedTaskCluster, RepeatedTaskReport, ServerMemoriesAnalysis, ToolCurationAnalysis } from './types';

export type BacklogKind = 'create-skill' | 'remove-unused-mcp' | 'remove-unused-skill' | 'promote-memory';

/** One file operation in a planned change. Paths are absolute. */
export interface FileChange {
	action: 'create' | 'modify' | 'rename';
	path: string;
	/** Previous content for `modify`; undefined for `create`. */
	before?: string;
	/** New content for `create` / `modify`. */
	after?: string;
	/** Destination path for `rename`. */
	renameTo?: string;
}

/** The planned result of applying one backlog item. */
export interface ChangeSet {
	changes: FileChange[];
	/** Human-readable notes, e.g. why part of an item was skipped. */
	notes: string[];
}

export interface BacklogItem {
	/** Stable across runs for the same underlying finding. */
	id: string;
	kind: BacklogKind;
	title: string;
	evidence: string;
	/** Plan the change. Reads the workspace, never writes. */
	apply(): Promise<ChangeSet>;
}

export interface BacklogInput {
	/** Absolute workspace folder every change is confined to. */
	workspaceRoot: string;
	repeatedTasks?: RepeatedTaskReport | null;
	curation?: ToolCurationAnalysis | null;
	serverMemories?: ServerMemoriesAnalysis | null;
}

/** The serializable view of one backlog item (what hosts send to a webview / print as JSON). */
export interface BacklogItemJson {
	id: string;
	kind: BacklogKind;
	title: string;
	evidence: string;
}

/** The plain-JSON backlog payload — the shape of `backlog --json`. */
export interface BacklogJson {
	promptsIncluded: boolean;
	items: BacklogItemJson[];
}

/**
 * The plain-JSON view of the backlog, shared by the CLI (`--json`) and every host UI so
 * none of them reimplements the shape. Skill names derive from prompt keywords, so
 * `create-skill` titles are withheld unless `promptsIncluded`.
 */
export function toBacklogJson(items: readonly BacklogItem[], promptsIncluded: boolean): BacklogJson {
	return {
		promptsIncluded,
		items: items.map(i => ({
			id: i.id,
			kind: i.kind,
			title: i.kind === 'create-skill' && !promptsIncluded ? 'Create a skill for a repeated task' : i.title,
			evidence: i.evidence,
		})),
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Short stable id: kind plus a hash of the finding's identity key. */
export function backlogItemId(kind: BacklogKind, key: string): string {
	return `${kind}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
}

/** True when `target` is `root` or inside it (lexically, after resolving). */
export function isInsideWorkspace(root: string, target: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(target));
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve through symlinks where the path exists, so a link cannot escape the workspace. */
async function realInsideWorkspace(root: string, target: string): Promise<boolean> {
	if (!isInsideWorkspace(root, target)) { return false; }
	try {
		let probe = path.resolve(target);
		while (!(await pathExists(probe))) {
			const parent = path.dirname(probe);
			if (parent === probe) { return false; }
			probe = parent;
		}
		return isInsideWorkspace(await fsp.realpath(root), await fsp.realpath(probe));
	} catch {
		return false;
	}
}

async function pathExists(file: string): Promise<boolean> {
	try { await fsp.access(file); return true; } catch { return false; }
}

async function readIfExists(file: string): Promise<string | undefined> {
	try { return await fsp.readFile(file, 'utf8'); } catch { return undefined; }
}

async function firstFreePath(base: string): Promise<string> {
	if (!(await pathExists(base))) { return base; }
	for (let i = 1; i < 1000; i++) {
		const candidate = `${base}.${i}`;
		if (!(await pathExists(candidate))) { return candidate; }
	}
	return `${base}.${Date.now()}`;
}

// ---------------------------------------------------------------------------
// create-skill
// ---------------------------------------------------------------------------

const WORKSPACE_SKILLS_DIR = ['.github', 'skills'];

/** SKILL.md scaffold for a repeated-task cluster. Embeds keywords only, never prompt text. */
export function buildSkillScaffold(cluster: RepeatedTaskCluster, name: string): string {
	const keywords = cluster.sharedKeywords.filter(k => /^[\w.-]{1,40}$/.test(k)).slice(0, 5);
	const topic = keywords.length > 0 ? keywords.join(', ') : 'a task you repeat often';
	const cadence = cluster.recurrence ? ` It recurs ${describeCadence(cluster.recurrence)}.` : '';
	return [
		'---',
		`name: ${name}`,
		`description: Use when the user asks for work involving ${topic}. TODO: refine this trigger description.`,
		'---',
		'',
		`# ${name}`,
		'',
		`Scaffolded from ${cluster.sessionCount} similar chat sessions.${cadence}`,
		'',
		'## Steps',
		'',
		'1. TODO: replace with the concrete, ordered steps you keep asking the agent to follow.',
		'',
	].join('\n');
}

async function createSkillItem(cluster: RepeatedTaskCluster, root: string): Promise<BacklogItem | undefined> {
	const name = suggestSkillName(cluster);
	const skillFile = path.join(root, ...WORKSPACE_SKILLS_DIR, name, 'SKILL.md');
	if (await pathExists(skillFile)) { return undefined; }
	const scope = resolveSkillTarget(cluster).kind === 'workspace' ? 'one repository' : 'several repositories';
	return {
		id: backlogItemId('create-skill', name),
		kind: 'create-skill',
		title: `Create skill "${name}"`,
		evidence: `${cluster.sessionCount} similar sessions across ${scope}${cluster.recurrence ? `, recurring ${describeCadence(cluster.recurrence)}` : ''}`,
		apply: async () => {
			if (!(await realInsideWorkspace(root, skillFile))) {
				return { changes: [], notes: [`Skipped: ${skillFile} is outside the workspace.`] };
			}
			if (await pathExists(skillFile)) { return { changes: [], notes: [`Skill already exists: ${skillFile}`] }; }
			return { changes: [{ action: 'create', path: skillFile, after: buildSkillScaffold(cluster, name) }], notes: [] };
		},
	};
}

// ---------------------------------------------------------------------------
// remove-unused-mcp
// ---------------------------------------------------------------------------

/** Indentation of a JSON document: a tab when lines start with one, else the first space run (default 2). */
function detectIndent(text: string): string | number {
	const m = /^([ \t]+)\S/m.exec(text);
	if (!m) { return 2; }
	return m[1].includes('\t') ? '\t' : m[1].length;
}

/** Remove one server from an mcp.json document; undefined when it is not present or the file is not strict JSON. */
export function removeMcpServerFromJson(text: string, server: string): string | undefined {
	let parsed: { servers?: Record<string, unknown> };
	try { parsed = JSON.parse(text); } catch { return undefined; }
	if (!parsed?.servers || typeof parsed.servers !== 'object' || !Object.prototype.hasOwnProperty.call(parsed.servers, server)) { return undefined; }
	delete parsed.servers[server];
	return JSON.stringify(parsed, null, detectIndent(text)) + (text.endsWith('\n') ? '\n' : '');
}

function removeMcpItem(server: string, configFiles: string[], windowDays: number, root: string): BacklogItem | undefined {
	const inWorkspace = configFiles.filter(f => isInsideWorkspace(root, f));
	if (inWorkspace.length === 0) { return undefined; }
	return {
		id: backlogItemId('remove-unused-mcp', server),
		kind: 'remove-unused-mcp',
		title: `Remove unused MCP server "${server}"`,
		evidence: `No tool of this server was called in the last ${windowDays} days; it is configured in ${inWorkspace.length} workspace file(s)`,
		apply: async () => {
			const changes: FileChange[] = [];
			const notes: string[] = [];
			for (const file of inWorkspace) {
				const before = await readIfExists(file);
				if (before === undefined) { continue; }
				const after = (await realInsideWorkspace(root, file)) ? removeMcpServerFromJson(before, server) : undefined;
				if (after === undefined) {
					notes.push(`Skipped ${file}: not editable as strict JSON or server not found. Remove "${server}" by hand.`);
					continue;
				}
				// The whole original file is kept next to it, so nothing the user wrote is lost.
				changes.push({ action: 'create', path: await firstFreePath(`${file}.bak`), after: before });
				changes.push({ action: 'modify', path: file, before, after });
			}
			return { changes, notes };
		},
	};
}

// ---------------------------------------------------------------------------
// remove-unused-skill
// ---------------------------------------------------------------------------

function removeSkillItem(name: string, skillFiles: string[], windowDays: number, root: string): BacklogItem | undefined {
	const inWorkspace = skillFiles.filter(f => isInsideWorkspace(root, f) && path.basename(f) === 'SKILL.md');
	if (inWorkspace.length === 0) { return undefined; }
	return {
		id: backlogItemId('remove-unused-skill', name),
		kind: 'remove-unused-skill',
		title: `Disable unused skill "${name}"`,
		evidence: `Not invoked in the last ${windowDays} days; its description is loaded into every session`,
		apply: async () => {
			const changes: FileChange[] = [];
			const notes: string[] = [];
			for (const file of inWorkspace) {
				if (!(await pathExists(file)) || !(await realInsideWorkspace(root, file))) { notes.push(`Skipped ${file}.`); continue; }
				changes.push({ action: 'rename', path: file, renameTo: await firstFreePath(`${file}.bak`) });
			}
			return { changes, notes };
		},
	};
}

// ---------------------------------------------------------------------------
// promote-memory
// ---------------------------------------------------------------------------

function promoteMemoryItem(analysis: ServerMemoriesAnalysis, root: string): BacklogItem | undefined {
	const target = analysis.promotionTarget;
	if (analysis.error || !target || analysis.promotionGroups.length === 0) { return undefined; }
	const markdown = renderPromotionMarkdown(analysis);
	const file = path.join(root, ...target.path.split('/'));
	return {
		id: backlogItemId('promote-memory', `${analysis.repo}\n${markdown}`),
		kind: 'promote-memory',
		title: `Promote ${analysis.promotionGroups.length} repeated Copilot memories into ${target.path}`,
		evidence: `${analysis.promotionCandidateCount} stored memories are not yet documented; ${analysis.repeatedGroupCount} were re-learned more than once`,
		apply: async () => {
			if (!(await realInsideWorkspace(root, file))) { return { changes: [], notes: [`Skipped: ${file} is not safely inside the workspace.`] }; }
			const before = await readIfExists(file);
			if (before === undefined) { return { changes: [{ action: 'create', path: file, after: markdown }], notes: [] }; }
			if (before.includes(markdown.trim())) { return { changes: [], notes: [`${target.path} already contains these memories.`] }; }
			const sep = before.endsWith('\n') ? '\n' : '\n\n';
			return { changes: [{ action: 'modify', path: file, before, after: `${before}${sep}${markdown}` }], notes: [] };
		},
	};
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

function curationItems(curation: ToolCurationAnalysis, root: string): BacklogItem[] {
	const servers = curation.underusedMcpServers
		.filter(s => s.usedToolCount === 0 && !!s.configFiles?.length)
		.map(s => removeMcpItem(s.server, s.configFiles ?? [], curation.windowDays, root));
	const skills = curation.unusedTools
		.filter(t => t.source === 'skill' && !t.pluginName && !!t.configFiles?.length)
		.map(t => removeSkillItem(t.name, t.configFiles ?? [], curation.windowDays, root));
	return [...servers, ...skills].filter((i): i is BacklogItem => !!i);
}

/** Collect backlog items from whatever insight data is available; missing inputs yield no items. */
export async function collectBacklog(input: BacklogInput): Promise<BacklogItem[]> {
	const root = path.resolve(input.workspaceRoot);
	const candidates = [
		...(await Promise.all((input.repeatedTasks?.clusters ?? []).map(c => createSkillItem(c, root)))),
		...(input.curation ? curationItems(input.curation, root) : []),
		input.serverMemories ? promoteMemoryItem(input.serverMemories, root) : undefined,
	];
	// Same id twice (e.g. one skill name from two clusters): keep the first.
	const seen = new Set<string>();
	return candidates.filter((i): i is BacklogItem => !!i && !seen.has(i.id) && !!seen.add(i.id));
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface WriteResult {
	dryRun: boolean;
	applied: FileChange[];
	skipped: string[];
}

/** Apply one planned change; returns a skip reason, or undefined when written. */
async function writeOne(change: FileChange): Promise<string | undefined> {
	if (change.action === 'rename') {
		if (!change.renameTo || await pathExists(change.renameTo)) { return 'rename target exists'; }
		await fsp.rename(change.path, change.renameTo);
		return undefined;
	}
	if (change.action === 'create') {
		await fsp.mkdir(path.dirname(change.path), { recursive: true });
		try {
			// 'wx' fails atomically when the file exists, so nothing is overwritten.
			await fsp.writeFile(change.path, change.after ?? '', { encoding: 'utf8', flag: 'wx' });
		} catch { return 'already exists'; }
		return undefined;
	}
	// modify: compare and rewrite through one descriptor so the file cannot change in between.
	let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
	try {
		handle = await fsp.open(change.path, 'r+');
		if (await handle.readFile('utf8') !== change.before) { return 'changed since it was planned'; }
		await handle.truncate(0);
		await handle.write(change.after ?? '', 0, 'utf8');
		return undefined;
	} catch { return 'could not be updated'; } finally {
		await handle?.close();
	}
}

/**
 * No-clobber precondition for one planned change, checked against the disk as it is
 * *now* — in dry runs too, so a preview reports a change that could not be written
 * instead of promising it. `create` must not overwrite anything, `modify` must find
 * exactly the planned `before`, `rename` needs the source present and the target free.
 */
async function checkWritePrecondition(change: FileChange): Promise<string | undefined> {
	if (change.action === 'rename') {
		if (!change.renameTo) { return 'rename target missing'; }
		if (!(await pathExists(change.path))) { return 'source file is gone'; }
		if (await pathExists(change.renameTo)) { return 'rename target exists'; }
		return undefined;
	}
	if (change.action === 'create') {
		return (await pathExists(change.path)) ? 'already exists' : undefined;
	}
	if (!(await pathExists(change.path))) { return 'file is gone'; }
	try {
		return (await fsp.readFile(change.path, 'utf8')) === change.before ? undefined : 'changed since it was planned';
	} catch {
		return 'could not be read';
	}
}

/**
 * Write a change set. Dry-run by default: nothing touches disk unless `dryRun` is false.
 * Every path is re-checked against the workspace (symlinks resolved) at write time, and
 * the no-clobber precondition is evaluated even in a dry run, so a preview cannot promise
 * a change that the real write would refuse.
 */
export async function writeChangeSet(changeSet: ChangeSet, workspaceRoot: string, options: { dryRun?: boolean } = {}): Promise<WriteResult> {
	const dryRun = options.dryRun !== false;
	const applied: FileChange[] = [];
	const skipped: string[] = [];
	for (const change of changeSet.changes) {
		const targets = [change.path, ...(change.renameTo ? [change.renameTo] : [])];
		const inside = (await Promise.all(targets.map(t => realInsideWorkspace(workspaceRoot, t)))).every(Boolean);
		const reason = inside ? await checkWritePrecondition(change) : 'outside the workspace';
		if (reason) {
			skipped.push(`${change.path}: ${reason}`);
			continue;
		}
		if (!dryRun) {
			// writeOne re-checks a `modify` through one open descriptor, so a file that
			// changes between the precondition above and the write is still not clobbered.
			const writeFailure = await writeOne(change);
			if (writeFailure) { skipped.push(`${change.path}: ${writeFailure}`); continue; }
		}
		applied.push(change);
	}
	return { dryRun, applied, skipped };
}

function describeChange(c: FileChange): string[] {
	if (c.action === 'rename') { return [`rename ${c.path} -> ${c.renameTo}`]; }
	const afterLines = (c.after ?? '').split('\n');
	if (c.action === 'create') { return [`create ${c.path}`, ...afterLines.map(l => `+ ${l}`)]; }
	const beforeLines = (c.before ?? '').split('\n');
	const beforeSet = new Set(beforeLines);
	const afterSet = new Set(afterLines);
	return [
		`modify ${c.path}`,
		...beforeLines.filter(l => !afterSet.has(l)).map(l => `- ${l}`),
		...afterLines.filter(l => !beforeSet.has(l)).map(l => `+ ${l}`),
	];
}

/** Plain-text preview of a change set (a unified-style summary, not a full diff). */
export function describeChangeSet(changeSet: ChangeSet): string {
	return [...changeSet.changes.flatMap(describeChange), ...changeSet.notes.map(n => `note: ${n}`)].join('\n');
}

/** Placeholder replacing file content in a redacted change set; the hash lets two redacted payloads be compared without revealing the content. */
function redactContent(content: string): string {
	const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
	return `<redacted ${content.length} chars, sha256:${hash}>`;
}

/**
 * A change set with every file content replaced by a `<redacted …>` placeholder, keeping
 * the structure (actions, paths, which side exists). Hosts send this to a webview — or
 * print it as JSON — unless the user explicitly opted into including prompt-derived
 * content, because the planned text can quote prompts or memory contents.
 */
export function redactChangeSet(changeSet: ChangeSet): ChangeSet {
	return {
		notes: changeSet.notes,
		changes: changeSet.changes.map(c => ({
			...c,
			before: c.before === undefined ? undefined : redactContent(c.before),
			after: c.after === undefined ? undefined : redactContent(c.after),
		})),
	};
}
