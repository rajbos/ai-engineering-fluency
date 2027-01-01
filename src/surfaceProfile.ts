/**
 * Where a user's interactions happen, split by what the surface lets them do.
 *
 * Fluency scoring used to treat explicit prompt affordances (`#file`, `@workspace`, slash
 * commands, the ask/edit/agent mode picker) as universal. They are not: they belong to the
 * VS Code Copilot Chat family. Agent-first surfaces (the Copilot app, Copilot CLI, Claude Code,
 * Claude Desktop, Codex CLI, Cursor, Kiro, …) either have no such catalogue or leave no trace of
 * it in their session logs, and their users steer context through instructions files, skills, MCP
 * servers and sub-agents instead. `computeSurfaceMix()` measures how much of the period was spent
 * on each kind, so `maturityScoring.ts` can score each interaction on the signals its surface offers.
 */
import type { ModeUsage } from './types';

/** Share of a period's interactions on surfaces with / without explicit prompt affordances. */
export interface SurfaceMix {
	/** Interactions on surfaces with the explicit `#`/`@`/slash-command catalogue (VS Code family). */
	explicitInteractions: number;
	/** Interactions on agent-first surfaces, where that catalogue does not exist or is not logged. */
	agentNativeInteractions: number;
	/** `agentNativeInteractions` as a 0..1 fraction of all interactions; 0 when there are none. */
	agentNativeShare: number;
	/** Display names of the agent-first surfaces used, most-used first. */
	agentNativeSurfaces: string[];
}

/**
 * Editors whose session logs carry the full explicit-context catalogue. Everything else is
 * agent-first: a new editor is scored on agent-native signals until it is listed here.
 */
const EXPLICIT_CONTEXT_EDITOR_RE = /^(vs ?code|vscodium)\b/i;

/** True when `editor` (a `getEditorTypeFromPath()` display name) offers and logs `#`/`@` context and slash commands. */
export function hasExplicitContextAffordance(editor: string): boolean {
	return EXPLICIT_CONTEXT_EDITOR_RE.test(editor.trim());
}

/** CLI-style interactions: terminal CLIs plus the desktop-app and IDE-hosted agent surfaces broken out of `cli`. */
export function agentSurfaceInteractions(m: ModeUsage): number {
	return (m.cli ?? 0) + (m.cliApp ?? 0) + (m.claudeDesktop ?? 0) + (m.claudeVsCode ?? 0);
}

/** Surface name for Copilot harness (agent host) interactions in a VS Code family editor. Must not match {@link EXPLICIT_CONTEXT_EDITOR_RE}. */
const COPILOT_HARNESS_SURFACE = 'Copilot harness';

/**
 * A session's interactions per surface. The VS Code family has two: its own chat, which logs the explicit-context
 * catalogue, and the Copilot harness, which runs the Copilot CLI runtime and logs none of it. Without this split,
 * using the harness would lower the context score for references its log cannot show.
 */
export function interactionsBySurface(editor: string, m: ModeUsage): Array<[surface: string, interactions: number]> {
	const total = totalModeInteractions(m);
	const harness = hasExplicitContextAffordance(editor) ? agentSurfaceInteractions(m) : 0;
	const surfaces: Array<[string, number]> = [[editor, total - harness], [COPILOT_HARNESS_SURFACE, harness]];
	return surfaces.filter(([, count]) => count > 0);
}

/** Every interaction a session's mode counters recorded, whatever the mode. */
export function totalModeInteractions(m: ModeUsage): number {
	return (m.ask ?? 0) + (m.agent ?? 0) + (m.plan ?? 0) + (m.customAgent ?? 0) + agentSurfaceInteractions(m);
}

function buildMix(explicitInteractions: number, agentNativeInteractions: number, agentNativeSurfaces: string[]): SurfaceMix {
	const total = explicitInteractions + agentNativeInteractions;
	return {
		explicitInteractions,
		agentNativeInteractions,
		agentNativeShare: total > 0 ? agentNativeInteractions / total : 0,
		agentNativeSurfaces,
	};
}

/** Share of interactions on agent-first surfaces from which a user counts as working agent-first. */
export const AGENT_FIRST_MIN_SHARE = 0.5;

/**
 * True when at least `minShare` of the interactions happen on agent-first surfaces. Advice about
 * `#` references, slash commands or ask mode does not apply to such a user.
 */
export function isAgentFirstMix(mix: SurfaceMix, minShare: number = AGENT_FIRST_MIN_SHARE): boolean {
	return mix.agentNativeInteractions > 0 && mix.agentNativeShare >= minShare;
}

/** Fallback for data without a per-editor breakdown: the CLI-style mode buckets are the agent-first surfaces. */
function mixFromModes(m: ModeUsage): SurfaceMix {
	const buckets: Array<[string, number]> = [
		['Copilot app', m.cliApp ?? 0],
		['Claude Desktop', m.claudeDesktop ?? 0],
		['Claude Code (IDE)', m.claudeVsCode ?? 0],
		['CLI agents', m.cli ?? 0],
	];
	const used = buckets.filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]).map(([name]) => name);
	const agentNative = agentSurfaceInteractions(m);
	return buildMix(totalModeInteractions(m) - agentNative, agentNative, used);
}

/**
 * Split a period's interactions by surface capability. Uses the per-editor breakdown when the
 * host recorded one (`UsageAnalysisPeriod.interactionsByEditor`), otherwise the mode buckets.
 */
export function computeSurfaceMix(modeUsage: ModeUsage, interactionsByEditor?: { [editor: string]: number }): SurfaceMix {
	const editors = Object.entries(interactionsByEditor ?? {}).filter(([, count]) => count > 0);
	if (editors.length === 0) { return mixFromModes(modeUsage); }
	let explicit = 0;
	let agentNative = 0;
	const agentNativeEditors: Array<[string, number]> = [];
	for (const [editor, count] of editors) {
		if (hasExplicitContextAffordance(editor)) { explicit += count; }
		else { agentNative += count; agentNativeEditors.push([editor, count]); }
	}
	return buildMix(explicit, agentNative, agentNativeEditors.sort((a, b) => b[1] - a[1]).map(([name]) => name));
}
