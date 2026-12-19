import * as fs from 'fs';
import * as inspector from 'inspector';
import type { ModelUsage, ChatTurn } from '../types';
import type {
IEcosystemAdapter,
IDiscoverableEcosystem,
IAnalyzableEcosystem,
DiscoveryResult,
CandidatePath,
UsageAnalysisAdapterContext,
} from '../ecosystemAdapter';
import { AntigravityDataAccess } from '../antigravity';
import { createEmptySessionUsageAnalysis } from '../usageAnalysis';
import { addKeyedCount } from '../utils/protoGuard';
import { applyModelSwitchingStats } from './modelSwitching';

export class AntigravityAdapter implements IEcosystemAdapter, IDiscoverableEcosystem, IAnalyzableEcosystem {
readonly id = 'antigravity';
readonly displayName = 'Antigravity';

constructor(
private readonly antigravity: AntigravityDataAccess,
private readonly estimateTokens: (text: string, model?: string) => number = () => 0
) {}

handles(sessionFile: string): boolean {
return this.antigravity.isAntigravitySessionFile(sessionFile);
}

getBackingPath(sessionFile: string): string {
return sessionFile;
}

async stat(sessionFile: string): Promise<fs.Stats> {
return fs.promises.stat(sessionFile);
}

async getTokens(sessionFile: string): Promise<{ tokens: number; thinkingTokens: number; actualTokens: number }> {
const { tokens, thinkingTokens, actual } = await this.antigravity.estimateTokensFromAntigravitySession(sessionFile, this.estimateTokens);
// actualTokens only when the transcript records API counts; older transcripts are estimates.
return { tokens, thinkingTokens, actualTokens: actual ? tokens : 0 };
}

async countInteractions(sessionFile: string): Promise<number> {
return this.antigravity.countAntigravityInteractions(sessionFile);
}

async getModelUsage(sessionFile: string): Promise<ModelUsage> {
return this.antigravity.getAntigravityModelUsage(sessionFile, this.estimateTokens);
}

async getMeta(sessionFile: string): Promise<{
title: string | undefined;
firstInteraction: string | null;
lastInteraction: string | null;
workspacePath?: string;
}> {
return this.antigravity.getAntigravitySessionMeta(sessionFile);
}

getEditorRoot(sessionFile: string): string {
return this.antigravity.getBrainDirForSession(sessionFile);
}

async buildTurns(sessionFile: string): Promise<{ turns: ChatTurn[]; actualTokens?: number }> {
return this.antigravity.buildAntigravityTurns(sessionFile, this.estimateTokens);
}

async discover(log: (msg: string) => void): Promise<DiscoveryResult> {
const candidatePaths = this.getCandidatePaths();
const sessionFiles: string[] = [];

if (inspector.url()) {
log(`🔍 [Antigravity] Checking brain dirs: ${this.antigravity.getAntigravityBrainDirs().join(', ')}`);
}
try {
const files = await this.antigravity.getAntigravitySessionFiles();
if (inspector.url()) {
log(`🔍 [Antigravity] Found ${files.length} transcript(s)`);
}
if (files.length > 0) {
log(`📄 Found ${files.length} session file(s) in Antigravity (~/.gemini/antigravity[-cli]/brain/*/)`);
sessionFiles.push(...files);
}
} catch (error) {
log(`Could not read Antigravity session files: ${error}`);
}

return { sessionFiles, candidatePaths };
}

getCandidatePaths(): CandidatePath[] {
const [ideBrain, cliBrain] = this.antigravity.getAntigravityBrainDirs();
return [
{ path: ideBrain, source: 'Antigravity (brain/)' },
{ path: cliBrain, source: 'Antigravity CLI (brain/)' },
];
}

async analyzeUsage(sessionFile: string, ctx: UsageAnalysisAdapterContext): Promise<import('../types').SessionUsageAnalysis> {
const analysis = createEmptySessionUsageAnalysis();
const session = await this.antigravity.readAntigravitySession(sessionFile);

// Count each prompt (user input, or parent message for a subagent) as one CLI interaction.
analysis.modeUsage.cli += session.userEntries.length;

// Count tool calls from PLANNER_RESPONSE entries.
for (const entry of session.modelEntries) {
if (!Array.isArray(entry.tool_calls)) { continue; }
for (const tc of entry.tool_calls) {
if (!tc.name) { continue; }
analysis.toolCalls.total++;
addKeyedCount(analysis.toolCalls.byTool, tc.name, 1);
}
}

// Model ids are recorded only by newer transcripts; older ones leave the stats empty.
applyModelSwitchingStats(analysis, this.antigravity.getModelSequence(session), ctx.modelPricing);

return analysis;
}
}
