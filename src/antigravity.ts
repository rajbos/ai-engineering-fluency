/**
 * Antigravity data access layer.
 *
 * Antigravity is Google's closed-source successor to Gemini CLI (released May 2026).
 * It is an Electron-based desktop IDE that uses Google Gemini models via cloudcode-pa.googleapis.com.
 * A terminal variant (the Antigravity CLI) writes the same transcript format to its own folder.
 *
 * Session transcripts are stored as JSONL files at:
 *   %USERPROFILE%\.gemini\antigravity\brain\{session-uuid}\.system_generated\logs\transcript.jsonl
 *   %USERPROFILE%\.gemini\antigravity-cli\brain\{session-uuid}\.system_generated\logs\transcript.jsonl
 *
 * Older transcripts carry no token counts and no model name; tokens are estimated from text.
 * Newer transcripts (December 2026) record `model`, `input_tokens`, `cache_read_tokens` and
 * `output_tokens` on each model call. `input_tokens` excludes the cache reads, so the input
 * total we report is `input_tokens + cache_read_tokens`.
 *
 * Subagents: a session can start child sessions. A child is a normal session folder whose
 * transcript has no USER_INPUT; its prompts arrive as SYSTEM_MESSAGE entries whose
 * `sender=` is the parent conversation id. The parent lists each child in
 *   brain/{parent-uuid}/.system_generated/subagents/{child-uuid}.json
 * with the child's role (used as its title) and workspace URIs.
 *
 * Session title is derived from the first prompt (stripping XML wrapper tags).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { ChatTurn, ModelUsage } from './types';
import { createEmptyContextRefs } from './tokenEstimation';
import { normalizePathForComparison } from './workspaceHelpers';
import { readTextFileWithSizeGuard } from './utils/safeFileRead';
import { isUnsafeObjectKey } from './utils/protoGuard';

// ---------------------------------------------------------------------------
// Transcript entry interfaces
// ---------------------------------------------------------------------------

export interface AntigravityEntry {
step_index: number;
source: 'USER_EXPLICIT' | 'MODEL' | 'SYSTEM' | string;
type: 'USER_INPUT' | 'CONVERSATION_HISTORY' | 'PLANNER_RESPONSE' | 'SEARCH_WEB' | 'SYSTEM_MESSAGE' | string;
status?: string;
created_at: string;
content?: string;
thinking?: string;
tool_calls?: AntigravityToolCall[];
/** Model id of this call (newer transcripts only). */
model?: string;
/** Uncached prompt tokens of this call (newer transcripts only). */
input_tokens?: number;
/** Prompt tokens served from cache; NOT included in input_tokens. */
cache_read_tokens?: number;
output_tokens?: number;
}

export interface AntigravityToolCall {
name: string;
args?: Record<string, unknown>;
}

export interface AntigravityParsedSession {
sessionId: string;
/** Prompt entries: the user's own inputs, or for a subagent the parent's messages to it. */
userEntries: AntigravityEntry[];
modelEntries: AntigravityEntry[];
allEntries: AntigravityEntry[];
/** Set when this session is a subagent started by another session. */
parentSessionId?: string;
}

/** Path segment matching both the IDE and the CLI brain folders. */
const BRAIN_SEGMENT = /\/\.gemini\/antigravity(?:-cli)?\/brain\//i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYSTEM_MESSAGE_HEADER = /\[Message\][^\n]*?\bsender=(\S+)[^\n]*?\bcontent=([\s\S]*)$/;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract clean user text from a USER_INPUT content string.
 * Strips the XML wrapper: <USER_REQUEST>...</USER_REQUEST>
 * Falls back to the full content string when the wrapper is absent.
 */
export function extractUserRequestText(content: string): string {
const match = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
if (match) {
return match[1].trim();
}
// No XML wrapper — return everything up to any <ADDITIONAL_METADATA> block.
const metaIdx = content.indexOf('<ADDITIONAL_METADATA>');
if (metaIdx !== -1) {
return content.substring(0, metaIdx).trim();
}
return content.trim();
}

/**
 * Parse an inter-agent SYSTEM_MESSAGE:
 *   ...<SYSTEM_MESSAGE>\n[Message] timestamp=… sender=<id> priority=… content=<text></SYSTEM_MESSAGE>
 * The sender is a conversation id, `<id>/task-N` for a finished background task, or `system`.
 */
export function parseAntigravitySystemMessage(content: string): { sender: string; text: string } | undefined {
const match = content.match(SYSTEM_MESSAGE_HEADER);
if (!match) { return undefined; }
const text = match[2].replace(/<\/SYSTEM_MESSAGE>\s*$/, '').trim();
return { sender: match[1], text };
}

/** True for an entry that starts a turn: a user input, or a message from the parent of a subagent. */
export function isAntigravityPromptEntry(entry: AntigravityEntry, parentSessionId?: string): boolean {
if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT') { return true; }
if (!parentSessionId || entry.type !== 'SYSTEM_MESSAGE') { return false; }
return parseAntigravitySystemMessage(entry.content ?? '')?.sender === parentSessionId;
}

/** Display text of a prompt entry. */
export function getAntigravityPromptText(entry: AntigravityEntry): string {
if (entry.type === 'SYSTEM_MESSAGE') {
return parseAntigravitySystemMessage(entry.content ?? '')?.text ?? '';
}
return extractUserRequestText(entry.content ?? '');
}

/**
 * A session without any user input whose first conversation-id sender is another session
 * is a subagent of that session.
 */
function findParentSessionId(entries: AntigravityEntry[], sessionId: string): string | undefined {
if (entries.some(e => e.type === 'USER_INPUT' && e.source === 'USER_EXPLICIT')) { return undefined; }
for (const entry of entries) {
if (entry.type !== 'SYSTEM_MESSAGE') { continue; }
const sender = parseAntigravitySystemMessage(entry.content ?? '')?.sender;
if (sender && UUID.test(sender) && sender !== sessionId) { return sender; }
}
return undefined;
}

function toCount(value: unknown): number {
return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** True when the entry carries API-reported token counts (newer transcripts). */
export function hasReportedTokens(entry: AntigravityEntry): boolean {
return typeof entry.input_tokens === 'number' || typeof entry.output_tokens === 'number';
}

/** Reported counts of one model call, with input including cache reads. */
function reportedTokens(entry: AntigravityEntry): { input: number; cached: number; output: number } {
const cached = toCount(entry.cache_read_tokens);
return { input: toCount(entry.input_tokens) + cached, cached, output: toCount(entry.output_tokens) };
}

/** Adds one reported model call to a per-model usage map (input includes cache reads). */
function addReportedUsage(modelUsage: ModelUsage, entry: AntigravityEntry): void {
const model = (typeof entry.model === 'string' && entry.model.trim()) || 'unknown';
// Untrusted `model` string from parsed session JSON — see protoGuard.ts.
if (isUnsafeObjectKey(model)) { return; }
if (!Object.hasOwn(modelUsage, model) || !modelUsage[model]) {
modelUsage[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 };
}
const t = reportedTokens(entry);
modelUsage[model].inputTokens += t.input;
modelUsage[model].outputTokens += t.output;
if (t.cached > 0) {
modelUsage[model].cachedReadTokens = (modelUsage[model].cachedReadTokens ?? 0) + t.cached;
}
}

/** Text estimate of a model response without counts: output includes the thinking. */
function estimateUnrecordedResponse(
entry: AntigravityEntry,
estimateTokens: (text: string, model?: string) => number
): { output: number; thinking: number } {
const thinking = entry.thinking ? estimateTokens(entry.thinking) : 0;
return { output: (entry.content ? estimateTokens(entry.content) : 0) + thinking, thinking };
}

/** Descriptor files are a few hundred bytes; anything far larger is not one. */
const MAX_DESCRIPTOR_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// buildAntigravityTurns helpers
// ---------------------------------------------------------------------------

interface BatGroupAcc {
	assistantResponse: string;
	thinkingContent: string;
	toolCalls: ChatTurn['toolCalls'];
	model: string | null;
	inputTokens: number;
	outputTokens: number;
	/** True once any call in the turn carried reported counts (even all-zero ones). */
	reported: boolean;
	/** True when a model response in the turn has no reported counts (older format). */
	unreported: boolean;
	/** Reported usage per model, cache reads included, for per-call pricing. */
	modelUsage: ModelUsage;
	/** Text estimates for the turn's parts without counts (sessions that record counts only). */
	estimatedInput: number;
	estimatedOutput: number;
}

type EstimateFn = (text: string, model?: string) => number;

function _batHandlePlannerResponse(next: AntigravityEntry, acc: BatGroupAcc): void {
	if (next.content && next.content.trim()) {
		acc.assistantResponse += (acc.assistantResponse ? '\n\n' : '') + next.content.trim();
	}
	if (next.thinking && next.thinking.trim()) {
		acc.thinkingContent += (acc.thinkingContent ? '\n\n' : '') + next.thinking.trim();
	}
	for (const tc of (next.tool_calls ?? [])) {
		if (tc.name) { acc.toolCalls.push({ toolName: tc.name, arguments: tc.args ? JSON.stringify(tc.args) : undefined }); }
	}
}

function _batHandleSearchWeb(next: AntigravityEntry, acc: BatGroupAcc): void {
	if (acc.toolCalls.length > 0 && !acc.toolCalls[acc.toolCalls.length - 1].result && next.content) {
		acc.toolCalls[acc.toolCalls.length - 1].result = next.content.trim();
	}
}

function _batProcessModelEntry(next: AntigravityEntry, acc: BatGroupAcc, estimate?: EstimateFn): void {
	if (next.type === 'PLANNER_RESPONSE') {
		_batHandlePlannerResponse(next, acc);
	} else if (next.type === 'SEARCH_WEB' && next.content) {
		_batHandleSearchWeb(next, acc);
	}
	if (hasReportedTokens(next)) {
		const t = reportedTokens(next);
		acc.inputTokens += t.input;
		acc.outputTokens += t.output;
		acc.reported = true;
		addReportedUsage(acc.modelUsage, next);
	} else if (next.type === 'PLANNER_RESPONSE') {
		acc.unreported = true;
		if (estimate) { acc.estimatedOutput += estimateUnrecordedResponse(next, estimate).output; }
	}
	if (!acc.model && typeof next.model === 'string' && next.model.trim()) { acc.model = next.model.trim(); }
}

function _batCollectGroupData(allEntries: AntigravityEntry[], startIdx: number, parentSessionId?: string, estimate?: EstimateFn): BatGroupAcc {
	const acc: BatGroupAcc = { assistantResponse: '', thinkingContent: '', toolCalls: [], model: null, inputTokens: 0, outputTokens: 0, reported: false, unreported: false, modelUsage: {}, estimatedInput: 0, estimatedOutput: 0 };
	for (let j = startIdx; j < allEntries.length; j++) {
		const next = allEntries[j];
		if (isAntigravityPromptEntry(next, parentSessionId)) { break; }
		if (next.source === 'MODEL') { _batProcessModelEntry(next, acc, estimate); }
	}
	return acc;
}

/**
 * Adds a turn's estimated part to its token figures and, under `unknown`, to its
 * per-model usage, as getAntigravityModelUsage does for the session.
 */
function _batApplyEstimates(acc: BatGroupAcc): void {
	if (acc.estimatedInput + acc.estimatedOutput === 0) { return; }
	acc.inputTokens += acc.estimatedInput;
	acc.outputTokens += acc.estimatedOutput;
	const unknown = acc.modelUsage['unknown'] ?? { inputTokens: 0, outputTokens: 0, sessions: 0 };
	unknown.inputTokens += acc.estimatedInput;
	unknown.outputTokens += acc.estimatedOutput;
	acc.modelUsage['unknown'] = unknown;
}

// ---------------------------------------------------------------------------
// Data access class
// ---------------------------------------------------------------------------

export class AntigravityDataAccess {
/**
 * Root directory of Antigravity data.
 * %USERPROFILE%\.gemini\antigravity
 */
getAntigravityDataDir(): string {
return path.join(os.homedir(), '.gemini', 'antigravity');
}

/**
 * The brain directory that contains per-session subdirectories.
 * %USERPROFILE%\.gemini\antigravity\brain
 */
getAntigravityBrainDir(): string {
return path.join(this.getAntigravityDataDir(), 'brain');
}

/**
 * Every brain directory to scan: the IDE's and the Antigravity CLI's.
 */
getAntigravityBrainDirs(): string[] {
return [
this.getAntigravityBrainDir(),
path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
];
}

/**
 * Returns true when the file path is an Antigravity transcript.
 * Path pattern: .../.gemini/antigravity[-cli]/brain/{uuid}/.system_generated/logs/transcript.jsonl
 */
isAntigravitySessionFile(filePath: string): boolean {
const normalized = normalizePathForComparison(filePath);
return BRAIN_SEGMENT.test(normalized) && normalized.endsWith('/transcript.jsonl');
}

/**
 * The brain directory a transcript belongs to.
 */
getBrainDirForSession(filePath: string): string {
const match = BRAIN_SEGMENT.exec(filePath.replace(/\\/g, '/'));
if (!match) { return this.getAntigravityBrainDir(); }
// Same length in the original path: only separators were swapped. Drop the trailing slash.
return filePath.substring(0, match.index + match[0].length - 1);
}

/**
 * Extract the session UUID from an Antigravity transcript path.
 * The UUID is the directory immediately under `.../brain/`.
 */
getSessionIdFromPath(filePath: string): string {
const normalized = filePath.replace(/\\/g, '/');
const match = BRAIN_SEGMENT.exec(normalized);
if (!match) { return path.basename(path.dirname(path.dirname(path.dirname(filePath)))); }
const afterBrain = normalized.substring(match.index + match[0].length);
const slashIdx = afterBrain.indexOf('/');
return slashIdx !== -1 ? afterBrain.substring(0, slashIdx) : afterBrain;
}

/**
 * Discover all Antigravity transcript files under the IDE and CLI brain directories.
 */
async getAntigravitySessionFiles(): Promise<string[]> {
const sessionFiles: string[] = [];
for (const brainDir of this.getAntigravityBrainDirs()) {
sessionFiles.push(...await this.getSessionFilesInBrainDir(brainDir));
}
return sessionFiles;
}

private async getSessionFilesInBrainDir(brainDir: string): Promise<string[]> {
const sessionFiles: string[] = [];
let sessionDirs: fs.Dirent[];
try {
sessionDirs = await fs.promises.readdir(brainDir, { withFileTypes: true });
} catch {
return [];
}
for (const sessionDir of sessionDirs) {
if (!sessionDir.isDirectory()) { continue; }
const transcriptPath = path.join(
brainDir,
sessionDir.name,
'.system_generated',
'logs',
'transcript.jsonl',
);
try {
const stat = await fs.promises.stat(transcriptPath);
if (stat.size > 0) {
sessionFiles.push(transcriptPath);
}
} catch {
// transcript.jsonl does not exist for this session — skip.
}
}
return sessionFiles;
}

/**
 * Read and parse an Antigravity transcript.jsonl file.
 * Returns a parsed session with prompt and model entries separated.
 */
async readAntigravitySession(filePath: string): Promise<AntigravityParsedSession> {
const sessionId = this.getSessionIdFromPath(filePath);
const userEntries: AntigravityEntry[] = [];
const modelEntries: AntigravityEntry[] = [];
const allEntries: AntigravityEntry[] = [];

const rawContent = await readTextFileWithSizeGuard(filePath, 'antigravity');
if (rawContent === undefined) {
return { sessionId, userEntries, modelEntries, allEntries };
}

const lines = rawContent.split('\n').filter(l => l.trim().length > 0);
for (const line of lines) {
let entry: AntigravityEntry;
try {
entry = JSON.parse(line) as AntigravityEntry;
} catch {
continue;
}
if (!entry || typeof entry.type !== 'string') { continue; }
allEntries.push(entry);
}

// Sort by step_index to ensure chronological order.
allEntries.sort((a, b) => a.step_index - b.step_index);

const parentSessionId = findParentSessionId(allEntries, sessionId);
for (const entry of allEntries) {
if (isAntigravityPromptEntry(entry, parentSessionId)) {
userEntries.push(entry);
} else if (entry.source === 'MODEL') {
modelEntries.push(entry);
}
}

return { sessionId, userEntries, modelEntries, allEntries, parentSessionId };
}

/**
 * Token totals for a session. Each model call with API-reported counts contributes
 * those counts; a call without them (older transcripts, or the part of a session
 * written before an Antigravity upgrade) contributes a text estimate, as does the
 * prompt of a turn whose model responses have no counts. `actual` is true only when
 * nothing in the total is an estimate.
 *
 * A prompt with no model call after it (still running, or cancelled) used no API
 * tokens: it adds nothing when the session records counts. Older sessions without any
 * counts keep estimating it, as before.
 *
 * Thinking tokens are estimated from the thinking text of calls WITHOUT counts only.
 * Recorded calls carry no separate thinking count, and summaries add `thinkingTokens`
 * on top of the per-model output, so estimating them there would count thinking twice.
 * For the same reason a session that records counts reports `thinkingTokens: 0`: its
 * estimated thinking is already inside `estimatedOutput` (and so inside the `unknown`
 * model output), where `estimatedThinking` keeps it as a breakdown.
 *
 * `estimatedInput` / `estimatedOutput` (thinking included) split the estimated part.
 */
async estimateTokensFromAntigravitySession(
filePath: string,
estimateTokens: (text: string, model?: string) => number
): Promise<{ tokens: number; thinkingTokens: number; actual: boolean; estimatedInput: number; estimatedOutput: number; estimatedThinking: number }> {
const session = await this.readAntigravitySession(filePath);
const sessionRecorded = session.modelEntries.some(hasReportedTokens);
let reportedTotal = 0;
let estimatedInput = 0;
let estimatedOutput = 0;
let thinkingTokens = 0;
let pendingPrompt = 0;
let turnReported = false;
let turnUnreported = false;
let anyUnreported = false;
const closeTurn = (): void => {
// A turn with any recorded call has its prompt inside input_tokens already.
if (!turnReported && (turnUnreported || !sessionRecorded)) { estimatedInput += pendingPrompt; }
pendingPrompt = 0;
turnReported = false;
turnUnreported = false;
};

for (const entry of session.allEntries) {
if (isAntigravityPromptEntry(entry, session.parentSessionId)) {
closeTurn();
pendingPrompt = estimateTokens(getAntigravityPromptText(entry));
continue;
}
if (entry.source !== 'MODEL') { continue; }
if (hasReportedTokens(entry)) {
const t = reportedTokens(entry);
reportedTotal += t.input + t.output;
turnReported = true;
} else if (entry.type === 'PLANNER_RESPONSE') {
turnUnreported = true;
anyUnreported = true;
const est = estimateUnrecordedResponse(entry, estimateTokens);
thinkingTokens += est.thinking;
estimatedOutput += est.output;
}
}
closeTurn();

const estimated = estimatedInput + estimatedOutput;
return {
tokens: reportedTotal + estimated,
// Older sessions keep reporting thinking separately, unchanged.
thinkingTokens: sessionRecorded ? 0 : thinkingTokens,
// Every model response must have counts: a tool-only response without them has no
// text to estimate, yet its call still used tokens.
actual: sessionRecorded && !anyUnreported,
estimatedInput,
estimatedOutput,
estimatedThinking: thinkingTokens,
};
}

/**
 * Count the number of prompts (user inputs, or parent messages for a subagent) in a session.
 */
async countAntigravityInteractions(filePath: string): Promise<number> {
const session = await this.readAntigravitySession(filePath);
return session.userEntries.length;
}

/**
 * Per-model token usage from the API-reported counts. With `estimateTokens`, a partly
 * recorded session also gets its estimated part under `unknown`.
 * Older transcripts have no model name or token data — returns empty.
 */
async getAntigravityModelUsage(
filePath: string,
estimateTokens?: (text: string, model?: string) => number
): Promise<ModelUsage> {
const session = await this.readAntigravitySession(filePath);
const modelUsage: ModelUsage = {};
for (const entry of session.modelEntries) {
if (hasReportedTokens(entry)) { addReportedUsage(modelUsage, entry); }
}
// A partly recorded session: the estimated part goes under `unknown`, so the per-model
// sum equals the session total and reconciliation never scales the recorded counts.
if (estimateTokens && Object.keys(modelUsage).length > 0) {
const { estimatedInput, estimatedOutput, estimatedThinking } = await this.estimateTokensFromAntigravitySession(filePath, estimateTokens);
if (estimatedInput + estimatedOutput > 0) {
const unknown = modelUsage['unknown'] ?? { inputTokens: 0, outputTokens: 0, sessions: 0 };
unknown.inputTokens += estimatedInput;
unknown.outputTokens += estimatedOutput;
// Breakdown only: a portion of outputTokens, like Gemini CLI's per-model thinkingTokens.
if (estimatedThinking > 0) { unknown.thinkingTokens = (unknown.thinkingTokens ?? 0) + estimatedThinking; }
modelUsage['unknown'] = unknown;
}
}
return modelUsage;
}

/**
 * Ordered model ids of the model calls in a session (for model-switching stats).
 */
getModelSequence(session: AntigravityParsedSession): string[] {
return session.modelEntries
.map(e => (typeof e.model === 'string' ? e.model.trim() : ''))
.filter(m => m.length > 0);
}

/**
 * The parent's record of a subagent: brain/{parent}/.system_generated/subagents/{child}.json
 */
private async readSubagentDescriptor(filePath: string, session: AntigravityParsedSession): Promise<{ role?: string; workspacePath?: string } | undefined> {
const parentId = session.parentSessionId;
if (!parentId || !UUID.test(parentId) || !UUID.test(session.sessionId)) { return undefined; }
const descriptorPath = path.join(this.getBrainDirForSession(filePath), parentId, '.system_generated', 'subagents', `${session.sessionId}.json`);
const text = await readTextFileWithSizeGuard(descriptorPath, 'antigravity', MAX_DESCRIPTOR_BYTES);
if (text === undefined) { return undefined; }
try {
const raw = JSON.parse(text) as {
subagentDescriptor?: { role?: unknown };
workspaceUris?: unknown;
};
const role = typeof raw?.subagentDescriptor?.role === 'string' ? raw.subagentDescriptor.role.trim() : undefined;
let workspacePath: string | undefined;
const firstUri = Array.isArray(raw?.workspaceUris) ? raw.workspaceUris[0] : undefined;
if (typeof firstUri === 'string' && firstUri.startsWith('file:')) {
try { workspacePath = fileURLToPath(firstUri); } catch { workspacePath = undefined; }
}
return { role: role || undefined, workspacePath };
} catch {
return undefined;
}
}

/**
 * Extract session metadata: title, first/last interaction timestamps.
 *
 * Title: a subagent's role from its parent's descriptor, else the first prompt
 * (XML wrapper stripped).
 * First interaction: created_at of first entry.
 * Last interaction: created_at of last entry.
 */
async getAntigravitySessionMeta(filePath: string): Promise<{
title: string | undefined;
firstInteraction: string | null;
lastInteraction: string | null;
workspacePath?: string;
}> {
const session = await this.readAntigravitySession(filePath);
const all = session.allEntries;
const descriptor = await this.readSubagentDescriptor(filePath, session);

let title: string | undefined = descriptor?.role;
if (!title && session.userEntries.length > 0) {
const extracted = getAntigravityPromptText(session.userEntries[0]);
// Truncate to 120 chars for display.
title = extracted.length > 120 ? extracted.substring(0, 117) + '...' : extracted || undefined;
}

const firstInteraction = all.length > 0 ? (all[0].created_at ?? null) : null;
const lastInteraction = all.length > 0 ? (all[all.length - 1].created_at ?? null) : null;

const meta: { title: string | undefined; firstInteraction: string | null; lastInteraction: string | null; workspacePath?: string } = { title, firstInteraction, lastInteraction };
if (descriptor?.workspacePath) { meta.workspacePath = descriptor.workspacePath; }
return meta;
}

	/**
	 * Create a ChatTurn object for Antigravity sessions.
	 * Token figures are the API-reported counts where the transcript has them, plus the
	 * estimates collected for sessions that record counts; else 0.
	 */
	private _batCreateChatTurn(turnNumber: number, entry: AntigravityEntry, acc: BatGroupAcc): ChatTurn {
		return {
			turnNumber,
			timestamp: entry.created_at ?? null,
			mode: 'cli',
			userMessage: getAntigravityPromptText(entry),
			assistantResponse: acc.assistantResponse,
			model: acc.model,
			toolCalls: acc.toolCalls,
			contextReferences: createEmptyContextRefs(),
			mcpTools: [],
			inputTokensEstimate: acc.inputTokens,
			outputTokensEstimate: acc.outputTokens,
			thinkingTokensEstimate: 0,
			// Recorded calls are always priced per model; the turn is labelled actual only when
			// every model response in it has counts, never with a partial total.
			...(Object.keys(acc.modelUsage).length > 0 ? { modelUsage: acc.modelUsage } : {}),
			...(acc.reported && !acc.unreported ? {
				actualUsage: { promptTokens: acc.inputTokens, completionTokens: acc.outputTokens },
			} : {}),
		};
	}

/**
 * Build chat turns for the log viewer.
 *
 * Each prompt (USER_INPUT, or a parent message for a subagent) becomes a turn. The
 * subsequent MODEL entries (PLANNER_RESPONSE with content, SEARCH_WEB tool results) are
 * collected as the assistant response for that turn, with their reported token counts.
 * With `estimateTokens`, a session that records counts also gets text estimates for the
 * responses (and prompts) without them; such turns are never labelled actual.
 */
async buildAntigravityTurns(filePath: string, estimateTokens?: EstimateFn): Promise<{ turns: ChatTurn[]; actualTokens?: number }> {
	const session = await this.readAntigravitySession(filePath);
	const allEntries = session.allEntries;
	// In a session that records counts, turns carry the same estimates as the session
	// total, so the turns add up to it. Older sessions keep turns at 0, as before.
	const estimate = estimateTokens && session.modelEntries.some(hasReportedTokens) ? estimateTokens : undefined;
	const turns: ChatTurn[] = [];
	let turnNumber = 0;
	let actualTokens = 0;
	let anyReported = false;
	let allReported = true;

	for (let i = 0; i < allEntries.length; i++) {
		const entry = allEntries[i];
		if (!isAntigravityPromptEntry(entry, session.parentSessionId)) { continue; }

		turnNumber++;
		const acc = _batCollectGroupData(allEntries, i + 1, session.parentSessionId, estimate);
		// A turn without any recorded call has its prompt outside every input_tokens.
		if (estimate && !acc.reported && acc.unreported) { acc.estimatedInput = estimate(getAntigravityPromptText(entry)); }
		anyReported = anyReported || acc.reported;
		allReported = allReported && !acc.unreported;
		_batApplyEstimates(acc);
		actualTokens += acc.inputTokens + acc.outputTokens;
		turns.push(this._batCreateChatTurn(turnNumber, entry, acc));
	}

	// A session-level actual total only when every model response was recorded,
	// matching estimateTokensFromAntigravitySession's `actual`.
	return anyReported && allReported ? { turns, actualTokens } : { turns };
}

/**
 * Count the total number of tool calls across all entries in a session.
 */
async countToolCalls(filePath: string): Promise<number> {
const session = await this.readAntigravitySession(filePath);
let total = 0;
for (const entry of session.allEntries) {
if (Array.isArray(entry.tool_calls)) {
total += entry.tool_calls.length;
}
}
return total;
}
}
