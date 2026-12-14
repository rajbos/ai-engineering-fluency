/**
 * Kilo Code data access layer.
 * Handles reading session data from Kilo Code's SQLite database.
 *
 * Kilo Code (https://kilo.ai) ships a VS Code extension and a CLI that share
 * one local database. Sessions are discovered exclusively from the SQLite
 * database — Kilo Code does not write JSON session/message/part files like
 * OpenCode does. The DB schema (session/message/part tables with a JSON
 * `data` column) and the message JSON shape (role, parentID,
 * tokens.total/input/output/reasoning/cache.read/write, modelID, time.created)
 * are documented here as Kilo Code's own contract so this layer can evolve
 * independently if Kilo Code diverges from its OpenCode heritage.
 *
 * Storage location (XDG Base Directory Specification):
 * - Windows: %USERPROFILE%\.local\share\kilo\
 * - Linux/macOS: ~/.local/share/kilo/
 *
 * Sessions are referenced through virtual paths like kilo.db#ses_<id>.
 */
/// <reference types="sql.js" />
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ModelUsage, ModelId } from './types';
import { normalizePathForComparison } from './workspaceHelpers';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { getOpenCodeFamilyMessageTokens } from './openCodeFamilyTokens';

import { WalSqlJsDbCacheBase } from './openCodeFamilyDb';

/** Minimal URI interface required by KiloDataAccess (subset of vscode.Uri). */
export interface KiloUriLike {
	readonly fsPath: string;
	readonly path: string;
	readonly scheme: string;
}

type KiloModelUsageWithInteractions = {
	[modelName: ModelId]: ModelUsage[ModelId] & { interactions?: number };
};

export class KiloDataAccess extends WalSqlJsDbCacheBase {
	private readonly extensionUri: KiloUriLike;

	constructor(extensionUri: KiloUriLike) {
		super();
		this.extensionUri = extensionUri;
	}

	/**
	 * Get the Kilo Code data directory path.
	 * Kilo Code follows XDG Base Directory Specification:
	 * - Windows: %USERPROFILE%\.local\share\kilo\
	 * - Linux/macOS: ~/.local/share/kilo/
	 */
	getKiloDataDir(): string {
		const platform = os.platform();
		const homedir = os.homedir();
		if (platform === 'win32') {
			return path.join(homedir, '.local', 'share', 'kilo');
		}
		const xdgDataHome = process.env.XDG_DATA_HOME || path.join(homedir, '.local', 'share');
		return path.join(xdgDataHome, 'kilo');
	}

	/** Absolute path of the kilo.db SQLite database file. */
	getKiloDbPath(): string {
		return path.join(this.getKiloDataDir(), 'kilo.db');
	}

	/**
	 * Check if a file path is a Kilo Code session file.
	 * Kilo Code sessions are referenced via virtual paths like kilo.db#ses_<id>.
	 */
	isKiloSessionFile(filePath: string): boolean {
		const normalized = normalizePathForComparison(filePath);
		return normalized.includes('/kilo/kilo.db#ses_');
	}

	/**
	 * Check if a session is stored in the Kilo Code SQLite database.
	 * Virtual path format: <kilo_dir>/kilo.db#ses_<id>
	 */
	isKiloDbSession(filePath: string): boolean {
		return filePath.includes('kilo.db#ses_');
	}

	/**
	 * Extract the session ID from a Kilo Code session file path.
	 * - ".../.local/share/kilo/kilo.db#ses_abc123" -> "ses_abc123"
	 */
	getKiloSessionId(sessionFilePath: string): string | null {
		// Handle DB virtual path: kilo.db#ses_<id>
		const hashIdx = sessionFilePath.indexOf('kilo.db#');
		if (hashIdx !== -1) {
			return sessionFilePath.substring(hashIdx + 'kilo.db#'.length);
		}
		return null;
	}

	/**
	 * Read session metadata from the Kilo Code SQLite database.
	 */
	async readKiloDbSession(sessionId: string): Promise<any | null> {
		return this.readSessionMetadata(this.getKiloDbPath(), sessionId);
	}

	/**
	 * Read all Kilo Code messages from the SQLite database for a given session.
	 */
	async readKiloDbMessages(sessionId: string): Promise<any[]> {
		return this.readSessionMessages(this.getKiloDbPath(), sessionId);
	}

	/**
	 * Read all Kilo Code parts from the SQLite database for a given message.
	 */
	async readKiloDbParts(messageId: string): Promise<any[]> {
		return this.readMessageParts(this.getKiloDbPath(), messageId);
	}

	/**
	 * Discover all session IDs from the Kilo Code SQLite database.
	 */
	async discoverKiloDbSessions(): Promise<string[]> {
		return this.readSessionIds(this.getKiloDbPath());
	}

	/**
	 * Get file stats for a session, handling Kilo Code DB virtual paths.
	 * For DB sessions, returns the stat of the kilo.db file itself.
	 */
	async statSessionFile(sessionFile: string): Promise<fs.Stats> {
		if (this.isKiloDbSession(sessionFile)) {
			return fs.promises.stat(this.getKiloDbPath());
		}
		return fs.promises.stat(sessionFile);
	}

	/**
	 * Get Kilo Code messages for a session (all sessions live in the database).
	 */
	async getKiloMessagesForSession(sessionFilePath: string): Promise<any[]> {
		const sessionId = this.getKiloSessionId(sessionFilePath);
		if (!sessionId) { return []; }
		return this.readKiloDbMessages(sessionId);
	}

	/**
	 * Get Kilo Code parts for a message.
	 */
	async getKiloPartsForMessage(messageId: string): Promise<any[]> {
		return this.readKiloDbParts(messageId);
	}

	/**
	 * Extract actual token counts from a Kilo Code session.
	 * Kilo Code stores actual token counts on assistant messages
	 * (tokens.input, tokens.output, tokens.reasoning, tokens.total).
	 */
	async getTokensFromKiloSession(sessionFilePath: string): Promise<{ tokens: number; thinkingTokens: number }> {
		const messages = await this.getKiloMessagesForSession(sessionFilePath);
		return this.getTokensFromKiloMessages(messages);
	}

	private getTokensFromKiloMessages(messages: any[]): { tokens: number; thinkingTokens: number } {
		let thinkingTokens = 0;

		// `tokens.total` is per API call, not cumulative (see openCodeFamilyTokens.ts): sum calls.
		let sessionTotal = 0;
		for (const msg of messages) {
			if (msg.role === 'assistant' && msg.tokens) {
				const t = getOpenCodeFamilyMessageTokens(msg.tokens);
				sessionTotal += t.input + t.output + t.reasoning;
				thinkingTokens += t.reasoning;
			}
		}

		return { tokens: sessionTotal, thinkingTokens };
	}

	/**
	 * Count interactions in a Kilo Code session (number of user messages).
	 */
	async countKiloInteractions(sessionFilePath: string): Promise<number> {
		const messages = await this.getKiloMessagesForSession(sessionFilePath);
		return this.countKiloInteractionsFromMessages(messages);
	}

	private countKiloInteractionsFromMessages(messages: any[]): number {
		return messages.filter(m => m.role === 'user').length;
	}

	private getAssistantMessagesByParent(messages: any[]): Map<string, any[]> {
		const assistantMessagesByParent = new Map<string, any[]>();
		for (const msg of messages) {
			if (msg.role !== 'assistant' || !msg.parentID) { continue; }
			const existing = assistantMessagesByParent.get(msg.parentID) ?? [];
			existing.push(msg);
			assistantMessagesByParent.set(msg.parentID, existing);
		}
		return assistantMessagesByParent;
	}

	/**
	 * Get per-model token usage from a Kilo Code session.
	 * Extracts model info from assistant messages.
	 */
	async getKiloModelUsage(sessionFilePath: string): Promise<ModelUsage> {
		const messages = await this.getKiloMessagesForSession(sessionFilePath);
		return this.getKiloModelUsageFromMessages(messages);
	}

	private getKiloModelUsageFromMessages(messages: any[]): ModelUsage {
		const modelUsage: ModelUsage = {};
		const assistantMessagesByParent = this.getAssistantMessagesByParent(messages);
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];
			if (msg.role !== 'user') { continue; }
			const turnAssistantMsgs = assistantMessagesByParent.get(msg.id) ?? [];
			if (turnAssistantMsgs.length === 0) { continue; }
			const parts = turnAssistantMsgs.map(m => getOpenCodeFamilyMessageTokens(m.tokens));
			if (parts.every(t => t.input + t.output + t.reasoning <= 0)) { continue; }
			const model = turnAssistantMsgs[0].modelID || turnAssistantMsgs[0].model?.modelID || 'unknown';
			// Untrusted `model` string from parsed session JSON — see protoGuard.ts.
			if (isUnsafeObjectKey(model)) { continue; }
			if (!modelUsage[model]) { modelUsage[model] = { inputTokens: 0, outputTokens: 0, sessions: 0 }; }
			modelUsage[model].inputTokens += parts.reduce((sum, t) => sum + t.input, 0);
			modelUsage[model].outputTokens += parts.reduce((sum, t) => sum + t.output + t.reasoning, 0);
			const turnCachedRead = parts.reduce((sum, t) => sum + t.cacheRead, 0);
			const turnCacheCreation = parts.reduce((sum, t) => sum + t.cacheWrite, 0);
			if (turnCachedRead > 0) { modelUsage[model].cachedReadTokens = (modelUsage[model].cachedReadTokens ?? 0) + turnCachedRead; }
			if (turnCacheCreation > 0) { modelUsage[model].cacheCreationTokens = (modelUsage[model].cacheCreationTokens ?? 0) + turnCacheCreation; }
		}
		return modelUsage;
	}

	/**
	 * Use the first message's creation time as the session timestamp, falling back to now.
	 * Messages store their timestamp in the nested `time.created` field.
	 */
	private getKiloSessionTimestamp(messages: Array<{ time?: { created?: unknown } }>): number {
		const created = messages[0]?.time?.created;
		if (typeof created === 'number' && Number.isFinite(created)) { return created; }
		if (typeof created === 'string') {
			const parsed = Date.parse(created);
			if (!Number.isNaN(parsed)) { return parsed; }
		}
		return Date.now();
	}

	/** Count interactions per model (each user turn -> 1 interaction for the model that responded). */
	private countKiloModelInteractions(messages: Array<{ role?: string; id: string }>): { [model: string]: number } {
		const assistantMessagesByParent = this.getAssistantMessagesByParent(messages);
		const modelInteractions: { [model: string]: number } = {};
		for (const msg of messages) {
			if (msg.role !== 'user') { continue; }
			const turnAssistantMsgs = assistantMessagesByParent.get(msg.id) ?? [];
			if (turnAssistantMsgs.length === 0) { continue; }

			const model = turnAssistantMsgs[0].modelID || turnAssistantMsgs[0].model?.modelID || 'unknown';
			// Untrusted `model` string from parsed session JSON — see protoGuard.ts.
			if (isUnsafeObjectKey(model)) { continue; }
			modelInteractions[model] = (modelInteractions[model] || 0) + 1;
		}
		return modelInteractions;
	}

	/**
	 * Get all session data from a Kilo Code session in one call (for backend sync).
	 * Returns tokens, interactions, model usage, and timestamp.
	 * Includes per-model interaction counts in modelUsage.
	 */
	async getKiloSessionData(sessionFilePath: string): Promise<{ tokens: number; interactions: number; modelUsage: KiloModelUsageWithInteractions; timestamp: number }> {
		const messages = await this.getKiloMessagesForSession(sessionFilePath);

		const timestamp = this.getKiloSessionTimestamp(messages);
		const { tokens } = this.getTokensFromKiloMessages(messages);
		const interactions = this.countKiloInteractionsFromMessages(messages);
		const baseModelUsage = this.getKiloModelUsageFromMessages(messages);
		const modelInteractions = this.countKiloModelInteractions(messages);

		// Merge interaction counts into model usage. baseModelUsage's own keys are already
		// guarded (see getKiloModelUsageFromMessages), so Object.entries only yields safe keys.
		const modelUsage: KiloModelUsageWithInteractions = {};
		for (const [model, usage] of Object.entries(baseModelUsage)) {
			modelUsage[model] = {
				...usage,
				interactions: modelInteractions[model] || 0
			};
		}

		return { tokens, interactions, modelUsage, timestamp };
	}
}
