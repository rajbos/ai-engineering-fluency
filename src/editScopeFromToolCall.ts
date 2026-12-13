/**
 * Lines-changed detection for adapters whose session logs carry structured edit/write tool calls
 * (Claude Code / Claude Desktop, Mistral Vibe, OpenCode, Kilo).
 *
 * Contract (the "not measured" rule): an adapter that opts in always sets `editScope.linesAdded`
 * and `editScope.linesRemoved` to numbers — 0 means "measured, nothing changed". An adapter that
 * cannot detect edits leaves them `undefined`, and every consumer treats that as "not measured",
 * never as 0. Only line COUNTS are kept; the edited text is dropped immediately.
 */
import type { EditScopeUsage, LanguageUsage } from './types';
import { isUnsafeObjectKey } from './utils/protoGuard';

/** Lines one successful edit/write tool call changed. */
export interface ToolCallEditLines {
	filePath: string | null;
	linesAdded: number;
	linesRemoved: number;
}

/** Counts lines in `text` the way the Copilot CLI path does: a trailing newline does not add a line. */
export function countTextLines(text: unknown): number {
	if (typeof text !== 'string' || !text) { return 0; }
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') { lines.pop(); }
	return lines.length;
}

const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'absolute_path', 'target_file', 'file'];
const OLD_KEYS = ['old_string', 'oldString', 'old_str', 'old_text'];
const NEW_KEYS = ['new_string', 'newString', 'new_str', 'new_text'];
const CONTENT_KEYS = ['content', 'file_text', 'text', 'new_source'];

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === 'string') { return value; }
	}
	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value === 'string') {
		try { value = JSON.parse(value); } catch { return null; }
	}
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Tool names (lowercased) that replace text in an existing file, and those that write a whole file. */
const REPLACE_TOOLS = new Set(['edit', 'str_replace', 'str_replace_editor', 'replace_string_in_file', 'strreplace']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'create', 'create_file', 'writefile', 'write_to_file', 'notebookedit']);
const MULTI_EDIT_TOOLS = new Set(['multiedit']);
const SEARCH_REPLACE_TOOLS = new Set(['search_replace', 'searchreplace']);

// The three parts of a SEARCH/REPLACE block, found one after the other. A single regex
// with lazy `[\s\S]*?` bodies rescans the rest of the text from every header that has no
// REPLACE after it, which is quadratic: a crafted 76 KB tool argument took ~27 s (PA-01).
// The lookbehinds make each run of `<`, `=` or `>` a single match start.
const SR_HEADER = /(?<!<)<{3,}\s*SEARCH\r?\n/g;
const SR_DIVIDER = /\r?\n?(?<!=)={3,}\r?\n/g;
const SR_FOOTER = /\r?\n?(?<!>)>{3,}\s*REPLACE/g;

function execFrom(re: RegExp, text: string, from: number): RegExpExecArray | null {
	re.lastIndex = from;
	return re.exec(text);
}

/** Counts the lines of a Mistral Vibe SEARCH/REPLACE block body: SEARCH lines removed, REPLACE lines added. */
function countSearchReplaceBlocks(content: string): { added: number; removed: number } | null {
	let added = 0;
	let removed = 0;
	let matched = false;
	let pos = 0;
	for (;;) {
		// Each search starts where the previous one ended, so the scan is linear. When a
		// divider or footer is missing after this header, it is missing after every later one too.
		const header = execFrom(SR_HEADER, content, pos);
		if (!header) { break; }
		const searchStart = header.index + header[0].length;
		const divider = execFrom(SR_DIVIDER, content, searchStart);
		if (!divider) { break; }
		const replaceStart = divider.index + divider[0].length;
		const footer = execFrom(SR_FOOTER, content, replaceStart);
		if (!footer) { break; }
		matched = true;
		removed += countTextLines(content.slice(searchStart, divider.index));
		added += countTextLines(content.slice(replaceStart, footer.index));
		pos = footer.index + footer[0].length;
	}
	return matched ? { added, removed } : null;
}

function replaceLines(obj: Record<string, unknown>): { added: number; removed: number } {
	return { added: countTextLines(firstString(obj, NEW_KEYS)), removed: countTextLines(firstString(obj, OLD_KEYS)) };
}

/**
 * Lines changed by one edit/write tool call, or null when `toolName` is not a recognised edit tool.
 * Call it only for calls that SUCCEEDED; a failed call changed nothing.
 */
export function editScopeFromToolCall(toolName: string, input: unknown): ToolCallEditLines | null {
	const name = toolName.toLowerCase();
	const isMulti = MULTI_EDIT_TOOLS.has(name);
	const isSearchReplace = SEARCH_REPLACE_TOOLS.has(name);
	if (!REPLACE_TOOLS.has(name) && !WRITE_TOOLS.has(name) && !isMulti && !isSearchReplace) { return null; }
	const args = asRecord(input) ?? {};
	const filePath = firstString(args, PATH_KEYS) ?? null;
	let counts: { added: number; removed: number };
	if (isMulti) {
		counts = { added: 0, removed: 0 };
		for (const edit of Array.isArray(args.edits) ? args.edits : []) {
			const rec = asRecord(edit);
			if (!rec) { continue; }
			const c = replaceLines(rec);
			counts.added += c.added;
			counts.removed += c.removed;
		}
	} else if (isSearchReplace) {
		const content = firstString(args, CONTENT_KEYS);
		counts = (content !== undefined ? countSearchReplaceBlocks(content) : null) ?? replaceLines(args);
	} else if (REPLACE_TOOLS.has(name)) {
		counts = replaceLines(args);
	} else {
		counts = { added: countTextLines(firstString(args, CONTENT_KEYS)), removed: 0 };
	}
	return { filePath, linesAdded: counts.added, linesRemoved: counts.removed };
}

/** Patch text of an `apply_patch` call: the raw string, or an object's `input` / `patch` string field. */
export function applyPatchText(args: unknown): string {
	if (typeof args === 'string') {
		// Some adapters JSON-encode tool arguments: '{"input":"*** Begin Patch..."}'.
		if (!args.trimStart().startsWith('{')) { return args; }
		const parsed = asRecord(args);
		return parsed ? applyPatchText(parsed) : args;
	}
	if (args && typeof args === 'object' && !Array.isArray(args)) {
		const rec = args as Record<string, unknown>;
		if (typeof rec.input === 'string') { return rec.input; }
		if (typeof rec.patch === 'string') { return rec.patch; }
	}
	return '';
}

/** Tool names (lowercased) whose input is a multi-file patch; see `countApplyPatchLines`. */
export const APPLY_PATCH_TOOLS = new Set(['apply_patch', 'applypatch']);

const PATCH_FILE_HEADER = /^\*\*\* (Update|Add|Delete) File:\s*(.*)$/;
const PATCH_MOVE_HEADER = /^\*\*\* Move to:\s*(.*)$/;

/**
 * Per-file line counts of an `apply_patch` call (Copilot CLI / Codex patch format):
 *
 *   *** Begin Patch
 *   *** Update File: <path>      (optionally followed by `*** Move to: <path>`)
 *   @@ <context>
 *    context line                 (leading space: not counted)
 *   -removed line
 *   +added line
 *   *** Add File: <path>         (every content line starts with `+`)
 *   *** Delete File: <path>      (carries no lines, so it counts 0 removed)
 *   *** End Patch
 *
 * Only `+` / `-` lines inside a file section count; `***` headers, `@@` hunk lines and context
 * lines never do. A content line such as `+++x` or `---` is still one added/removed line. Lines
 * of a moved file count against the destination path. Text without a file section (malformed or
 * empty) yields no entries. Returns counts only; the patch text is never kept.
 */
export function countApplyPatchLines(patch: unknown): ToolCallEditLines[] {
	if (typeof patch !== 'string' || !patch) { return []; }
	const sections: ToolCallEditLines[] = [];
	let current: ToolCallEditLines | null = null;
	for (const line of patch.split(/\r?\n/)) {
		current = applyPatchLine(line, current, sections);
	}
	return mergePatchSectionsByPath(sections);
}

/** Applies one patch line to the current file section; returns the (possibly new) current section. */
function applyPatchLine(line: string, current: ToolCallEditLines | null, sections: ToolCallEditLines[]): ToolCallEditLines | null {
	const header = PATCH_FILE_HEADER.exec(line);
	if (header) {
		const section: ToolCallEditLines = { filePath: header[2].trim() || null, linesAdded: 0, linesRemoved: 0 };
		sections.push(section);
		return section;
	}
	if (!current) { return null; }
	const move = PATCH_MOVE_HEADER.exec(line);
	if (move) { current.filePath = move[1].trim() || current.filePath; }
	else if (line.startsWith('*** ')) { /* Begin/End Patch, End of File, unknown markers */ }
	else if (line.startsWith('+')) { current.linesAdded++; }
	else if (line.startsWith('-')) { current.linesRemoved++; }
	return current;
}

/** One entry per path: a patch may touch the same file in more than one section. */
function mergePatchSectionsByPath(sections: ToolCallEditLines[]): ToolCallEditLines[] {
	const byPath = new Map<string, ToolCallEditLines>();
	for (const s of sections) {
		const key = s.filePath ?? '';
		const entry = byPath.get(key);
		if (entry) { entry.linesAdded += s.linesAdded; entry.linesRemoved += s.linesRemoved; }
		else { byPath.set(key, s); }
	}
	return [...byPath.values()];
}

function extensionOf(filePath: string): string {
	const base = filePath.split('/').pop()?.split('\\').pop() ?? '';
	const dot = base.lastIndexOf('.');
	// Same convention as usageAnalysis: extension without the dot, bare name when there is none.
	return dot <= 0 ? (base.toLowerCase() || 'unknown') : base.slice(dot + 1).toLowerCase();
}

/** Accumulates successful edits of one session into a measured `EditScopeUsage`. */
export class EditScopeAccumulator {
	private linesAdded = 0;
	private linesRemoved = 0;
	private readonly files = new Set<string>();
	private readonly languageUsage: LanguageUsage = {};

	/** Records a SUCCESSFUL edit/write call; unknown tools are ignored. Returns whether it counted. */
	addSuccessfulCall(toolName: string, input: unknown): boolean {
		const lines = editScopeFromToolCall(toolName, input);
		return lines ? this.addLines(lines) : false;
	}

	/** Records already-extracted lines (for callers that must read the input before the result arrives). */
	addLines(lines: ToolCallEditLines): boolean {
		this.linesAdded += lines.linesAdded;
		this.linesRemoved += lines.linesRemoved;
		if (lines.filePath) { this.files.add(lines.filePath); }
		const ext = extensionOf(lines.filePath ?? '');
		if (!isUnsafeObjectKey(ext)) {
			const usage = this.languageUsage[ext] ?? (this.languageUsage[ext] = { linesAdded: 0, linesRemoved: 0 });
			usage.linesAdded += lines.linesAdded;
			usage.linesRemoved += lines.linesRemoved;
		}
		return true;
	}

	/** The measured edit scope: numbers (0 included) because the adapter CAN detect edits. */
	toEditScope(): EditScopeUsage {
		const fileCount = this.files.size;
		return {
			singleFileEdits: fileCount === 1 ? 1 : 0,
			multiFileEdits: fileCount > 1 ? 1 : 0,
			totalEditedFiles: fileCount,
			avgFilesPerSession: fileCount,
			linesAdded: this.linesAdded,
			linesRemoved: this.linesRemoved,
			...(Object.keys(this.languageUsage).length > 0 ? { languageUsage: this.languageUsage } : {}),
		};
	}
}
