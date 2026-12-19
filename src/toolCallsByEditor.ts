/**
 * Per-tool editor attribution for unknown-tool reports and Usage Analysis.
 *
 * The VS Code extension and the CLI/desktop both build this data from the same
 * session analysis, so an issue report can say which editors a tool was seen in
 * without either host reimplementing the aggregation.
 */
import type { SessionUsageAnalysis } from './types';

export type ToolCallsByEditor = { [tool: string]: { [editor: string]: number } };

/**
 * Keep only `{ tool: { editor: number } }` entries with finite positive counts.
 * Both levels are built via Maps + `Object.fromEntries` so keys such as `__proto__` or
 * `constructor` become plain own data properties and never touch shared prototypes.
 */
export function sanitizeToolCallsByEditor(raw: unknown): ToolCallsByEditor | undefined {
	if (!raw || typeof raw !== 'object') { return undefined; }
	const tools = new Map<string, { [editor: string]: number }>();
	for (const [tool, byEditor] of Object.entries(raw as Record<string, unknown>)) {
		if (!byEditor || typeof byEditor !== 'object') { continue; }
		const editors = Object.entries(byEditor as Record<string, unknown>)
			.filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0);
		if (editors.length > 0) { tools.set(tool, Object.fromEntries(editors)); }
	}
	return Object.fromEntries(tools);
}

/** Editors a tool was seen in, most-used first, e.g. "Claude Code (CLI), VS Code". Empty when unknown. */
export function formatToolEditors(tool: string, toolCallsByEditor?: ToolCallsByEditor): string {
	if (!toolCallsByEditor || !Object.prototype.hasOwnProperty.call(toolCallsByEditor, tool)) { return ''; }
	const byEditor = toolCallsByEditor[tool];
	return Object.entries(byEditor).sort((a, b) => b[1] - a[1]).map(([editor]) => editor).join(', ');
}

/**
 * Host-side snapshot of the accumulator (tool -> editor -> count) as plain own-property
 * objects, so a tool named `__proto__` survives JSON serialization instead of being
 * swallowed by the prototype setter.
 */
export function toolCallsByEditorToRecord(accum: ReadonlyMap<string, ReadonlyMap<string, number>>): ToolCallsByEditor {
	return Object.fromEntries([...accum].map(([tool, byEditor]) => [tool, Object.fromEntries(byEditor)]));
}

/**
 * Add one session's general tool, MCP tool and MCP server counts to the editor
 * accumulator. Unknown editor labels are omitted, matching the VS Code host.
 */
export function accumulateToolCallsByEditor(
	accum: Map<string, Map<string, number>>,
	analysis: Pick<SessionUsageAnalysis, 'toolCalls' | 'mcpTools'>,
	editorSource: string,
): void {
	if (!editorSource || editorSource === 'Unknown') { return; }
	const sources = [analysis.toolCalls.byTool, analysis.mcpTools.byTool, analysis.mcpTools.byServer];
	for (const source of sources) {
		for (const [name, count] of Object.entries(source)) {
			let byEditor = accum.get(name);
			if (!byEditor) {
				byEditor = new Map<string, number>();
				accum.set(name, byEditor);
			}
			byEditor.set(editorSource, (byEditor.get(editorSource) ?? 0) + count);
		}
	}
}
