import type { ChatTurn } from '../types';
import { createEmptyContextRefs } from '../tokenEstimation';
import { getOpenCodeFamilyMessageTokens, type OpenCodeFamilyTokenFields } from '../openCodeFamilyTokens';
import { editScopeFromToolCall, type ToolCallEditLines } from '../editScopeFromToolCall';

/**
 * Turn building shared by the OpenCode-family adapters (OpenCode and Kilo Code),
 * whose session stores use the same message/part shape: user and assistant
 * messages linked by `parentID`, text and tool parts per message, and a cumulative
 * `tokens.total` on assistant messages.
 */

type ToolCall = { toolName: string; arguments?: string; result?: string };

/** The message fields the turn builder reads. */
interface OpenCodeFamilyMessage {
	id: string;
	role?: string;
	parentID?: string;
	modelID?: string;
	model?: { modelID?: string };
	time?: { created?: number };
	tokens?: OpenCodeFamilyTokenFields;
}

/** The part fields the turn builder reads. */
interface OpenCodeFamilyPart {
	type?: string;
	text?: string;
	tool?: string;
	state?: { status?: string; input?: unknown; output?: string };
}

/**
 * Lines changed by an OpenCode/Kilo tool part, or null for a non-edit tool or one that did not
 * complete successfully (`state.status` other than `completed`, e.g. `error`). Counts only.
 */
export function openCodeFamilyPartEditLines(part: OpenCodeFamilyPart): ToolCallEditLines | null {
	if (part.type !== 'tool' || !part.tool || part.state?.status !== 'completed') { return null; }
	return editScopeFromToolCall(part.tool, part.state.input);
}

/** Loads the parts of one message from the editor's session store. */
export type OpenCodeFamilyPartsLoader = (messageId: string) => Promise<OpenCodeFamilyPart[]>;

/** Builds the chat turns for a session from its ordered messages. */
export async function buildOpenCodeFamilyTurns(messages: OpenCodeFamilyMessage[], getParts: OpenCodeFamilyPartsLoader): Promise<ChatTurn[]> {
	const turns: ChatTurn[] = [];
	let turnNumber = 0;
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role !== 'user') { continue; }
		turnNumber++;
		const turnAssistantMsgs = messages.filter((m, idx) => idx > i && m.role === 'assistant' && m.parentID === msg.id);
		const userParts = await getParts(msg.id);
		const userText = userParts.filter(p => p.type === 'text').map(p => p.text || '').join('\n');
		const turnData = await processAssistantMessages(turnAssistantMsgs, getParts);
		const turnInputTokens = turnData.turnInput;
		turns.push({
			turnNumber,
			timestamp: msg.time?.created ? new Date(msg.time.created).toISOString() : null,
			mode: 'cli',
			userMessage: userText,
			assistantResponse: turnData.assistantText,
			model: turnData.model,
			toolCalls: turnData.toolCalls,
			contextReferences: createEmptyContextRefs(),
			mcpTools: [],
			inputTokensEstimate: turnInputTokens,
			outputTokensEstimate: turnData.turnOutputAndThinking - turnData.thinkingTokens,
			thinkingTokensEstimate: turnData.thinkingTokens
		});
	}
	return turns;
}

async function processAssistantMessages(turnAssistantMsgs: OpenCodeFamilyMessage[], getParts: OpenCodeFamilyPartsLoader): Promise<{
	assistantText: string; toolCalls: ToolCall[];
	model: string | null; thinkingTokens: number; turnInput: number; turnOutputAndThinking: number;
}> {
	let assistantText = '';
	const toolCalls: ToolCall[] = [];
	let model: string | null = null;
	let thinkingTokens = 0;
	let turnInput = 0;
	for (const assistantMsg of turnAssistantMsgs) {
		if (!model) { model = assistantMsg.modelID || assistantMsg.model?.modelID || null; }
		const t = getOpenCodeFamilyMessageTokens(assistantMsg.tokens);
		thinkingTokens += t.reasoning;
		turnInput += t.input;
		const assistantParts = await getParts(assistantMsg.id);
		for (const part of assistantParts) {
			assistantText += processPart(part, toolCalls);
		}
	}
	const turnOutputAndThinking = turnAssistantMsgs.reduce((sum, m) => { const t = getOpenCodeFamilyMessageTokens(m.tokens); return sum + t.output + t.reasoning; }, 0);
	return { assistantText, toolCalls, model, thinkingTokens, turnInput, turnOutputAndThinking };
}

function processPart(part: OpenCodeFamilyPart, toolCalls: ToolCall[]): string {
	if (part.type === 'text' && part.text) { return part.text as string; }
	if (part.type === 'tool' && part.tool) {
		toolCalls.push({
			toolName: part.tool,
			arguments: part.state?.input ? JSON.stringify(part.state.input) : undefined,
			result: part.state?.output || undefined
		});
	}
	return '';
}
