/** Reads the session-file payload from the host into typed rows, and counts them per editor. */
import type { SessionFileDetails } from "./diagnosticsTypes";

function sanitizeNumericRecord(input: unknown): Record<string, number> {
  if (!input || typeof input !== "object") {
    return {};
  }
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).map(([key, value]) => [key, Number(value ?? 0) || 0]),
  );
}

function numField(v: unknown): number { return Number(v ?? 0) || 0; }
function optStr(v: unknown): string | undefined { return v === null || v === undefined ? undefined : String(v); }
function nullStr(v: unknown): string | null { return v === null || v === undefined ? null : String(v); }

function sanitizeContextReferences(contextRefs: Record<string, unknown>) {
  return {
    file: numField(contextRefs.file),
    symbol: numField(contextRefs.symbol),
    selection: numField(contextRefs.selection),
    implicitSelection: numField(contextRefs.implicitSelection),
    codebase: numField(contextRefs.codebase),
    workspace: numField(contextRefs.workspace),
    terminal: numField(contextRefs.terminal),
    vscode: numField(contextRefs.vscode),
    terminalLastCommand: numField(contextRefs.terminalLastCommand),
    terminalSelection: numField(contextRefs.terminalSelection),
    clipboard: numField(contextRefs.clipboard),
    changes: numField(contextRefs.changes),
    outputPanel: numField(contextRefs.outputPanel),
    problemsPanel: numField(contextRefs.problemsPanel),
    pullRequest: numField(contextRefs.pullRequest),
    byKind: sanitizeNumericRecord(contextRefs.byKind),
    copilotInstructions: numField(contextRefs.copilotInstructions),
    agentsMd: numField(contextRefs.agentsMd),
    byPath: sanitizeNumericRecord(contextRefs.byPath),
  };
}

function sanitizeChildInfo(sf: Record<string, unknown>) {
  if (!Array.isArray(sf.childInfo)) { return undefined; }
  return sf.childInfo
    .filter((child): child is Record<string, unknown> => !!child && typeof child === "object")
    .map((child) => ({
      uuid: String(child.uuid ?? ""),
      name: String(child.name ?? ""),
      sessionFile: optStr(child.sessionFile),
    }));
}

function sanitizeParentInfo(sf: Record<string, unknown>) {
  if (!sf.parentInfo || typeof sf.parentInfo !== "object") { return undefined; }
  const p = sf.parentInfo as Record<string, unknown>;
  return {
    uuid: String(p.uuid ?? ""),
    name: String(p.name ?? ""),
    sessionFile: optStr(p.sessionFile),
  };
}

function sanitizeSessionFileItem(item: unknown): SessionFileDetails {
  const sf = (item ?? {}) as Record<string, unknown>;
  const contextRefs = (sf.contextReferences ?? {}) as Record<string, unknown>;
  return {
    file: String(sf.file ?? sf.sessionFile ?? ""),
    editorSource: String(sf.editorSource ?? ""),
    editorRoot: optStr(sf.editorRoot),
    editorName: optStr(sf.editorName),
    title: optStr(sf.title),
    repository: optStr(sf.repository),
    size: numField(sf.size),
    modified: String(sf.modified ?? ""),
    tokens: numField(sf.tokens),
    interactions: numField(sf.interactions),
    firstInteraction: nullStr(sf.firstInteraction),
    lastInteraction: nullStr(sf.lastInteraction),
    contextReferences: sanitizeContextReferences(contextRefs),
    parentInfo: sanitizeParentInfo(sf),
    childInfo: sanitizeChildInfo(sf),
    totalChildCount: sf.totalChildCount === null || sf.totalChildCount === undefined ? undefined : Number(sf.totalChildCount),
    subAgentCalls: sf.subAgentCalls === null || sf.subAgentCalls === undefined ? undefined : Number(sf.subAgentCalls),
  } as SessionFileDetails;
}

export function sanitizeDetailedSessionFiles(input: unknown): SessionFileDetails[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return input.map(sanitizeSessionFileItem);
}

export function getEditorStats(files: SessionFileDetails[]): {
  [key: string]: { count: number; interactions: number };
} {
  // Use a Map keyed by (attacker-influenceable) editor name instead of a plain
  // object, so a crafted session file with an editor name like "__proto__"
  // can't pollute Object.prototype.
  const stats = new Map<string, { count: number; interactions: number }>();
  for (const sf of files) {
    const editor = sf.editorName || sf.editorSource || "Unknown";
    if (!stats.has(editor)) {
      stats.set(editor, { count: 0, interactions: 0 });
    }
    const entry = stats.get(editor)!;
    entry.count++;
    entry.interactions += sf.interactions;
  }
  return Object.fromEntries(stats);
}
