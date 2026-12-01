/**
 * Node-side gathering for the vendor overview: reads the user's repo-group rules and checks the
 * disk facts the repository grouping needs, so a host only has to supply its sessions. The
 * result is the `vendorOverview` input of `buildEfficiencyViewData()`.
 */
import type { EfficiencyViewInputs } from './efficiencyViewBuilder';
import { repoCostEntries, type RepoGroupRule } from './repoCostReport';
import { loadRepoGroupRules } from './repoGroupRulesFile';
import type { VendorOverviewSessionInput } from './vendorOverview';
import { prefetchWorkspaceGroupingProbes } from './workspaceGroupingProbes';

/**
 * A rules file that does not parse must not take the whole view down: it is reported through
 * `onRulesError` and the overview falls back to one group per repository.
 */
export async function gatherVendorOverviewInputs(
	sessions: VendorOverviewSessionInput[],
	onRulesError: (message: string) => void,
	rulesFile?: string,
): Promise<NonNullable<EfficiencyViewInputs['vendorOverview']>> {
	let rules: RepoGroupRule[] = [];
	try {
		rules = await loadRepoGroupRules(rulesFile);
	} catch (e) {
		onRulesError((e as Error).message);
	}
	return { sessions, probes: await prefetchWorkspaceGroupingProbes(repoCostEntries(sessions)), rules };
}
