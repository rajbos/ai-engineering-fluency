/**
 * The tabs of the Usage Analysis view, and the pre-set filter a caller can open its Sessions tab with.
 */
export type UsageAnalysisTab = 'activity' | 'sessions' | 'tools' | 'health' | 'repos' | 'agent' | 'billing' | 'readiness' | 'worktrees' | 'insights' | 'corrections';

/** Narrows an arbitrary tab name (e.g. from the what's-new catalog) to one `showUsageAnalysisOnTab` accepts. */
export function isUsageAnalysisTab(tab: string): tab is UsageAnalysisTab {
	return (['activity', 'sessions', 'tools', 'health', 'repos', 'agent', 'billing', 'readiness', 'worktrees', 'insights', 'corrections'] as string[]).includes(tab);
}

/**
 * Pre-set filter the Recent Sessions tab should apply when it is opened from
 * elsewhere — today only `nearContextLimit`, which narrows the table to the very
 * sessions the "nearly ran out of context window" insight counts.
 */
export type SessionsTabPreset = { filter: 'nearContextLimit'; lookback: 'last30' };
