import test from 'node:test';
import * as assert from 'node:assert/strict';
import { computeSurfaceMix, hasExplicitContextAffordance, totalModeInteractions } from '../surfaceProfile';
import { createEmptySessionUsageAnalysis, mergeUsageAnalysis } from '../usageAnalysis';
import { createEmptyUsageAnalysisPeriod } from '../usageAnalysisMerge';
import { blendSurfaceStages } from '../maturityScoring';
import type { ModeUsage, UsageAnalysisPeriod } from '../types';

function modes(overrides: Partial<ModeUsage> = {}): ModeUsage {
	return { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0, ...overrides };
}

test('hasExplicitContextAffordance: only the VS Code family logs the #/@ catalogue', () => {
	for (const editor of ['VS Code', 'VS Code Insiders', 'VS Code Exploration', 'VS Code Server', 'VS Code Server (Insiders)', 'VSCodium', 'vscode']) {
		assert.equal(hasExplicitContextAffordance(editor), true, editor);
	}
	for (const editor of ['Copilot CLI', 'Claude Code', 'Claude Desktop', 'Cursor', 'Visual Studio', 'JetBrains', 'Kiro', 'Codex CLI', 'Mistral Vibe', 'Unknown', '']) {
		assert.equal(hasExplicitContextAffordance(editor), false, editor);
	}
});

test('totalModeInteractions: sums every mode bucket including the optional CLI splits', () => {
	assert.equal(totalModeInteractions(modes({ ask: 1, agent: 3, plan: 4, customAgent: 5, cli: 6, cliApp: 7, claudeDesktop: 8, claudeVsCode: 9 })), 43);
	assert.equal(totalModeInteractions(modes()), 0);
});

test('computeSurfaceMix: no interactions gives a zero share, not NaN', () => {
	const mix = computeSurfaceMix(modes());
	assert.deepEqual(mix, { explicitInteractions: 0, agentNativeInteractions: 0, agentNativeShare: 0, agentNativeSurfaces: [] });
});

test('computeSurfaceMix: without a per-editor breakdown the CLI-style buckets are the agent-first surfaces', () => {
	const mix = computeSurfaceMix(modes({ ask: 10, agent: 10, cli: 5, cliApp: 60, claudeDesktop: 15 }));
	assert.equal(mix.explicitInteractions, 20);
	assert.equal(mix.agentNativeInteractions, 80);
	assert.equal(mix.agentNativeShare, 0.8);
	assert.deepEqual(mix.agentNativeSurfaces, ['Copilot app', 'Claude Desktop', 'CLI agents']);
});

test('computeSurfaceMix: the per-editor breakdown wins, so agent mode in Cursor is not an explicit-context surface', () => {
	// By mode alone these 40 agent-mode interactions would all look like VS Code.
	const mix = computeSurfaceMix(modes({ agent: 40 }), { 'VS Code': 10, Cursor: 25, Kiro: 5, 'Visual Studio': 0 });
	assert.equal(mix.explicitInteractions, 10);
	assert.equal(mix.agentNativeInteractions, 30);
	assert.equal(mix.agentNativeShare, 0.75);
	assert.deepEqual(mix.agentNativeSurfaces, ['Cursor', 'Kiro']);
});

test('mergeUsageAnalysis: records interactions under the session editor and skips unnamed or Unknown editors', () => {
	const period = { modeUsage: modes() } as unknown as UsageAnalysisPeriod;
	const mergeEditor = (editor: string | undefined, usage: Partial<ModeUsage>) => {
		const analysis = createEmptySessionUsageAnalysis();
		Object.assign(analysis.modeUsage, usage);
		// Only the editor bookkeeping is under test; the rest of the merge needs a full period.
		try { mergeUsageAnalysis(period, analysis, editor); } catch { /* partial period */ }
	};
	mergeEditor('Copilot CLI', { cliApp: 4 });
	mergeEditor('Copilot CLI', { cli: 3 });
	mergeEditor('VS Code', { ask: 2, agent: 1 });
	mergeEditor('Unknown', { ask: 9 });
	mergeEditor(undefined, { ask: 9 });
	mergeEditor('Cursor', {});
	assert.deepEqual(period.interactionsByEditor, { 'Copilot CLI': 7, 'VS Code': 3 });
});

test('blendSurfaceStages: explicit references always count in full; agent-first signals lift by share', () => {
	// Never lower than the explicit stage.
	assert.equal(blendSurfaceStages(4, 1, 0.9), 4);
	assert.equal(blendSurfaceStages(3, 3, 0.5), 3);
	// No time on agent-first surfaces: their signals do not count.
	assert.equal(blendSurfaceStages(1, 4, 0), 1);
	// Proportional lift.
	assert.equal(blendSurfaceStages(1, 4, 1), 4);
	assert.equal(blendSurfaceStages(2, 4, 0.999), 4);
	assert.equal(blendSurfaceStages(1, 4, 0.5), 3); // 2.5 rounds up
	assert.equal(blendSurfaceStages(1, 4, 0.3), 2); // 1.9
	assert.equal(blendSurfaceStages(1, 4, 0.1), 1); // 1.3
	// Out-of-range shares are clamped.
	assert.equal(blendSurfaceStages(1, 4, 7), 4);
	assert.equal(blendSurfaceStages(2, 4, Number.NaN), 2);
});

test('Copilot harness sessions labelled VS Code are scored as an agent-first surface', () => {
	const period = createEmptyUsageAnalysisPeriod();
	const session = (usage: Partial<ModeUsage>) => ({ ...createEmptySessionUsageAnalysis(), modeUsage: modes(usage) });
	mergeUsageAnalysis(period, session({ cli: 6 }), 'VS Code');
	mergeUsageAnalysis(period, session({ ask: 1, agent: 3 }), 'VS Code');
	assert.deepEqual(period.interactionsByEditor, { 'Copilot harness': 6, 'VS Code': 4 });
	const mix = computeSurfaceMix(period.modeUsage, period.interactionsByEditor);
	assert.equal(mix.explicitInteractions, 4);
	assert.equal(mix.agentNativeInteractions, 6);
	assert.deepEqual(mix.agentNativeSurfaces, ['Copilot harness']);
});
