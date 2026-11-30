/**
 * Extracted from usageAnalysis.ts (behaviour-preserving split).
 */
import type { SessionUsageAnalysis, ContextReferenceUsage } from './types';
import { normalizePathForComparison } from './workspaceHelpers';
import { ContentRefItemRaw, ContentRefObject, VariableDataRaw } from './usageAnalysisTypes';

/** @internal lookup table for analyzeContextReferences */
export const CONTEXT_REF_PATTERNS: ReadonlyArray<readonly [RegExp, keyof ContextReferenceUsage]> = [
	[/#file/gi, 'file'],
	[/#selection/gi, 'selection'],
	[/#symbol/gi, 'symbol'],
	[/#sym(?![:\w])/gi, 'symbol'],
	[/#codebase/gi, 'codebase'],
	[/#terminalLastCommand/gi, 'terminalLastCommand'],
	[/#terminalSelection/gi, 'terminalSelection'],
	[/#clipboard/gi, 'clipboard'],
	[/#changes/gi, 'changes'],
	[/#outputPanel/gi, 'outputPanel'],
	[/#problemsPanel\b/gi, 'problemsPanel'],
	[/#pr\b/gi, 'pullRequest'],
	[/#pullRequest\b/gi, 'pullRequest'],
	[/@workspace/gi, 'workspace'],
	[/@terminal/gi, 'terminal'],
	[/@vscode/gi, 'vscode'],
] as const;


export function analyzeContextReferences(text: string, refs: ContextReferenceUsage): void {
	for (const [pattern, prop] of CONTEXT_REF_PATTERNS) {
		const matches = text.match(pattern);
		if (matches) { (refs[prop] as number) += matches.length; }
	}
}

export function _acrGetReference(contentRef: ContentRefItemRaw): ContentRefObject | null {
	const kind = contentRef.kind;
	if (kind === 'reference' && contentRef.reference) { return contentRef.reference; }
	if (kind === 'inlineReference' && contentRef.inlineReference) { return contentRef.inlineReference; }
	return null;
}

export function _acrClassifyFilePath(fsPath: string, normalizedPath: string, refs: ContextReferenceUsage): void {
	if (normalizedPath.endsWith('/.github/copilot-instructions.md') ||
		normalizedPath.includes('.github/copilot-instructions.md')) {
		refs.copilotInstructions++;
	} else if (normalizedPath.endsWith('/agents.md') || normalizedPath.match(/\/agents\.md$/i)) {
		refs.agentsMd++;
	} else if (normalizedPath.endsWith('.instructions.md') || normalizedPath.includes('.instructions.md')) {
		refs.copilotInstructions++;
	} else {
		refs.file++;
	}
	const pathKey = fsPath.length > 100 ? '...' + fsPath.substring(fsPath.length - 97) : fsPath;
	refs.byPath[pathKey] = (refs.byPath[pathKey] || 0) + 1;
}

export function _acrProcessReference(reference: ContentRefObject, kind: string | undefined, refs: ContextReferenceUsage): void {
	const fsPath = reference.fsPath || reference.path;
	if (typeof fsPath === 'string') {
		_acrClassifyFilePath(fsPath, normalizePathForComparison(fsPath), refs);
	}
	const symbolName = reference.name;
	if (typeof symbolName === 'string' && kind === 'reference') {
		refs.symbol++;
		const symbolKey = `#sym:${symbolName}`;
		refs.byPath[symbolKey] = (refs.byPath[symbolKey] || 0) + 1;
	}
}

/**
 * Analyze contentReferences from session log data to track specific file attachments.
 * Looks for kind: "reference" entries and tracks by kind, path patterns.
 * Also increments specific category counters like refs.file when appropriate.
 */
export function analyzeContentReferences(contentReferences: unknown[], refs: ContextReferenceUsage): void {
	if (!Array.isArray(contentReferences)) { return; }
	for (const item of contentReferences) {
		if (!item || typeof item !== 'object') { continue; }
		const contentRef = item as ContentRefItemRaw;
		const kind = contentRef.kind;
		if (typeof kind === 'string') {
			refs.byKind[kind] = (refs.byKind[kind] || 0) + 1;
		}
		if (kind === 'pullRequest') { refs.pullRequest++; continue; }
		const reference = _acrGetReference(contentRef);
		if (reference) { _acrProcessReference(reference, kind, refs); }
	}
}

export type VariableItemRaw = { kind?: string; name?: string; value?: { fsPath?: string; path?: string; external?: string } };

export function _avdProcessVariable(variable: VariableItemRaw, refs: ContextReferenceUsage): void {
	const kind = variable.kind;
	if (typeof kind === 'string') {
		refs.byKind[kind] = (refs.byKind[kind] || 0) + 1;
	}
	// VS Code stores images with kind='image' in variableData; map to 'copilot.image' so
	// maturity scoring (which checks byKind['copilot.image']) detects them correctly.
	if (kind === 'image') {
		refs.byKind['copilot.image'] = (refs.byKind['copilot.image'] || 0) + 1;
	}
	// Explicit file variable attachments count the same as #file: text references.
	if (kind === 'file') {
		refs.file++;
	}
	if (kind === 'generic' && typeof variable.name === 'string' && variable.name.startsWith('sym:')) {
		refs.symbol++;
		const symbolKey = `#${variable.name}`;
		refs.byPath[symbolKey] = (refs.byPath[symbolKey] || 0) + 1;
	}
}

/**
 * Analyze variableData to track prompt file attachments and other variable-based context.
 * This captures automatic attachments like copilot-instructions.md via variable system.
 */
export function analyzeVariableData(variableData: unknown, refs: ContextReferenceUsage): void {
	if (!variableData || typeof variableData !== 'object') {
		return;
	}
	const data = variableData as VariableDataRaw;
	if (!Array.isArray(data.variables)) {
		return;
	}

	for (const variable of data.variables) {
		if (!variable || typeof variable !== 'object') { continue; }
		_avdProcessVariable(variable as VariableItemRaw, refs);
	}
}

/**
 * Derive conversation patterns from already-computed mode usage.
 * Called before every return in analyzeSessionUsage to ensure all file formats get patterns.
 */
export function deriveConversationPatterns(analysis: SessionUsageAnalysis): void {
	const totalRequests = analysis.modeUsage.ask + analysis.modeUsage.edit + analysis.modeUsage.agent + analysis.modeUsage.cli;
	analysis.conversationPatterns = {
		multiTurnSessions: totalRequests > 1 ? 1 : 0,
		singleTurnSessions: totalRequests === 1 ? 1 : 0,
		avgTurnsPerSession: totalRequests,
		maxTurnsInSession: totalRequests
	};
}

export function _arcProcessDynamicPart(part: Record<string, unknown>, refs: ContextReferenceUsage): void {
	if (part['kind'] !== 'dynamic') { return; }
	const range = (part['data'] as Record<string, unknown> | undefined)?.['range'] as Record<string, unknown> | undefined;
	const start = typeof range?.['startLineNumber'] === 'number' ? range['startLineNumber'] : 0;
	const end = typeof range?.['endLineNumber'] === 'number' ? range['endLineNumber'] : 0;
	if (end >= start && end > 0) {
		refs.codeContextLines = (refs.codeContextLines || 0) + (end - start + 1);
	}
}

export function _arcProcessPromptPart(part: Record<string, unknown>, refs: ContextReferenceUsage): void {
	if (part['kind'] !== 'prompt') { return; }
	const cmd = (part['slashPromptCommand'] as Record<string, unknown> | undefined)?.['command'];
	if (typeof cmd === 'string') {
		refs.byKind['prompt'] = (refs.byKind['prompt'] || 0) + 1;
	}
}

export function _arcProcessPart(part: unknown, refs: ContextReferenceUsage): void {
	if (!part || typeof part !== 'object') { return; }
	const p = part as Record<string, unknown>;
	if (typeof p['text'] === 'string') { analyzeContextReferences(p['text'], refs); }
	_arcProcessDynamicPart(p, refs);
	_arcProcessPromptPart(p, refs);
}

export function _arcProcessMessage(msg: Record<string, unknown>, refs: ContextReferenceUsage): void {
	if (typeof msg['text'] === 'string') { analyzeContextReferences(msg['text'], refs); }
	const parts = msg['parts'];
	if (!Array.isArray(parts)) { return; }
	for (const part of parts) {
		_arcProcessPart(part, refs);
	}
}

/**
 * Analyze a request object for all context references.
 * This is the unified method that processes text, contentReferences, and variableData.
 */
export function analyzeRequestContext(request: unknown, refs: ContextReferenceUsage): void {
	if (!request || typeof request !== 'object') { return; }
	const req = request as Record<string, unknown>;

	// Analyze user message text for context references
	const message = req['message'];
	if (message && typeof message === 'object') {
		_arcProcessMessage(message as Record<string, unknown>, refs);
	}
	const contentRefs = req['contentReferences'];
	if (Array.isArray(contentRefs)) { analyzeContentReferences(contentRefs, refs); }
	const variableData = req['variableData'];
	if (variableData !== undefined) { analyzeVariableData(variableData, refs); }
}
