/**
 * Extracted from usageAnalysis.ts (behaviour-preserving split).
 */
import type { ModelPricing, TokenEstimator } from './types';
import type { IEcosystemAdapter } from './ecosystemAdapter';

// ---------------------------------------------------------------------------
// Internal types for parsed session log JSON structures
// ---------------------------------------------------------------------------

/** Reference object inside a contentReferences item */
export interface ContentRefObject {
fsPath?: string;
path?: string;
name?: string;
}

/** A single item from a session contentReferences array */
export interface ContentRefItemRaw {
kind?: string;
reference?: ContentRefObject;
inlineReference?: ContentRefObject;
}

/** Variable container from a session request variableData field */
export interface VariableDataRaw {
variables?: Array<{
kind?: string;
name?: string;
value?: { fsPath?: string; path?: string; external?: string };
}>;
}

/** A request entry in a session file */
export interface SessionRequestRaw {
requestId?: string;
/** VS Code per-request mode: carries the selected custom agent's name and file URI. */
modeInfo?: unknown;
timestamp?: number;
timeSpentWaiting?: number;
agent?: { id?: string };
message?: {
text?: string;
parts?: Array<{ text?: string }>;
};
contentReferences?: unknown[];
variableData?: unknown;
response?: unknown[];
result?: {
timings?: { firstProgress?: number; totalElapsed?: number };
usage?: { promptTokens?: number; completionTokens?: number };
promptTokens?: number;
outputTokens?: number;
details?: string;
metadata?: {
promptTokens?: number;
outputTokens?: number;
modelId?: string;
};
};
modelId?: string;
}

/** A parsed regular JSON session content */
export interface ParsedSessionJson {
requests?: unknown[];
mode?: { id?: string };
creationDate?: number;
lastMessageDate?: number;
inputState?: {
mode?: string;
selectedModel?: { metadata?: { id?: string }; identifier?: string };
selections?: Array<{
startLineNumber?: number;
endLineNumber?: number;
startColumn?: number;
endColumn?: number;
}>;
};
selectedModel?: { metadata?: { id?: string }; identifier?: string };
}

/** Returns true if value is null or undefined. */
export function _isNullish(v: unknown): v is null | undefined { return v === null || v === undefined; }

export function _ipsjCheckMode(mode: unknown): boolean {
	if (typeof mode !== 'object' || mode === null || Array.isArray(mode)) { return false; }
	const m = mode as Record<string, unknown>;
	return _isNullish(m.id) || typeof m.id === 'string';
}

/**
 * Runtime type guard that validates the shape of an unknown value against ParsedSessionJson.
 * Checks structural invariants for fields that could cause runtime errors if mistyped.
 */
export function isParsedSessionJson(obj: unknown): obj is ParsedSessionJson {
	if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) { return false; }
	const o = obj as Record<string, unknown>;
	if (!_isNullish(o.requests) && !Array.isArray(o.requests)) { return false; }
	if (!_isNullish(o.mode) && !_ipsjCheckMode(o.mode)) { return false; }
	if (!_isNullish(o.creationDate) && typeof o.creationDate !== 'number') { return false; }
	if (!_isNullish(o.lastMessageDate) && typeof o.lastMessageDate !== 'number') { return false; }
	return true;
}

/** A JSONL event (delta-based or CLI format) */
export interface JsonlEventRaw {
kind?: number;
k?: string[];
v?: unknown;
type?: string;
data?: {
selectedModel?: string;
newModel?: string;
reasoningEffort?: string;
content?: string;
outputTokens?: number;
result?: {
content?: unknown;
detailedContent?: unknown;
};
modelMetrics?: Record<string, {
usage?: {
inputTokens?: number;
outputTokens?: number;
cacheReadTokens?: number;
cacheWriteTokens?: number;
};
}>;
mcpServer?: string;
toolName?: string;
};
model?: string;
toolName?: string;
}

/** An editor selection range in a VS Code session's `inputState.selections`. */
export interface SelectionRaw {
	startLineNumber?: number;
	endLineNumber?: number;
	startColumn?: number;
	endColumn?: number;
}

/** The `v` payload of a VS Code kind-0 (session header) event. */
export interface SessionHeaderRaw {
	inputState?: { mode?: { id?: string; kind?: string } | string; selections?: unknown; permissionLevel?: unknown } | null;
}

/**
 * One line of a JSONL session as the usage analysis reads it: a VS Code incremental event
 * (`kind`/`k`/`v`) or a Copilot CLI / JetBrains event (`type`/`data`). Fields that are only
 * used after a runtime check are `unknown`.
 */
export interface UsageEventRaw {
	kind?: number;
	k?: unknown[];
	v?: unknown;
	type?: string;
	timestamp?: unknown;
	agentId?: unknown;
	model?: string;
	toolName?: string;
	content?: unknown;
	data?: {
		selectedModel?: unknown;
		newModel?: unknown;
		reasoningEffort?: unknown;
		content?: unknown;
		message?: unknown;
		source?: unknown;
		attachments?: unknown;
		agentMode?: unknown;
		agentName?: unknown;
		agentDisplayName?: unknown;
		outputTokens?: unknown;
		toolCallId?: string;
		toolName?: string;
		mcpServer?: unknown;
		mcpServerName?: unknown;
		arguments?: Record<string, string>;
		success?: unknown;
		result?: unknown;
	};
}

/** The fields of a Claude Code / Claude Desktop JSONL event that decide how it is handled. */
export interface ClaudeEventRaw {
	type?: string;
	subtype?: string;
	isSidechain?: boolean;
	message?: { role?: string };
}

/** A content block of a tool result: Claude / Copilot CLI blocks carry `text`, JetBrains blocks `value`. */
export interface ToolResultBlockRaw {
	type?: unknown;
	text?: unknown;
	value?: unknown;
}

/** Reconstructed delta session state (from applyDelta over JSONL lines) */
export interface DeltaSessionState {
	requests?: unknown[];
	creationDate?: number;
	lastMessageDate?: number;
	inputState?: {
		mode?: string;
		selectedModel?: { identifier?: string; metadata?: { id?: string } };
		selections?: Array<{
			startLineNumber?: number;
			endLineNumber?: number;
			startColumn?: number;
			endColumn?: number;
		}>;
	};
	selectedModel?: { identifier?: string; metadata?: { id?: string } };
	[key: string]: unknown;
}

/** A response item in a session request */
export interface ResponseItemRaw {
	kind?: string;
	uri?: { path?: string };
	isEdit?: boolean;
	toolId?: string;
	toolName?: string;
	invocationMessage?: { toolName?: string };
	toolSpecificData?: { kind?: string };
	value?: string;
	didStartServerIds?: string[];
	inlineReference?: ContentRefObject;
}

export interface UsageAnalysisDeps {
	warn: (msg: string) => void;
	/**
	 * Called when `analyzeSessionUsage` could not analyze the session at all (the read,
	 * parse or adapter call threw) and is returning an empty analysis in its place. Distinct
	 * from `warn`, which also carries non-fatal notices (a sub-step that failed, an unexpected
	 * format) whose analysis is still valid. Lets a caller avoid caching an empty result from a
	 * transient failure.
	 */
	onAnalysisError?: (error: unknown) => void;
	ecosystems: IEcosystemAdapter[];
	tokenEstimators: Record<string, TokenEstimator>;
	modelPricing: { [key: string]: ModelPricing };
	toolNameMap: { [key: string]: string };
}
