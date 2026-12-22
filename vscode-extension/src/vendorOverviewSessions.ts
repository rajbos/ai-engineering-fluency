/**
 * Extension-host side of the Efficiency view's Vendors tab.
 *
 * The Efficiency build already walks every session of its window once, to collect the
 * behavioural inputs it caches (the stats store's `sessionSample`). The vendor overview needs a few
 * more fields from those same sessions (repository, workspace folder, model usage), which must
 * not travel in that array: it is posted to the webview as `sessionSamples`, documented as
 * numbers only.
 *
 * So the vendor inputs ride alongside it in a side table keyed by that array. They are
 * collected in the same loop, live exactly as long as the cached array does, and are dropped
 * with it whenever the caches are invalidated. No second walk, no second cache to invalidate.
 */
import type { EfficiencySessionInput } from '../../src/efficiencyAnalysis';
import type { EfficiencyViewInputs } from '../../src/efficiencyViewBuilder';
import type { VendorOverviewSessionInput } from '../../src/vendorOverview';
import { toVendorOverviewSessionInput, type VendorOverviewSessionSource } from '../../src/vendorOverviewBuilder';
import { gatherVendorOverviewInputs } from '../../src/vendorOverviewInputs';

const vendorSessionsByInputs = new WeakMap<EfficiencySessionInput[], VendorOverviewSessionInput[]>();

/** Records one session's vendor-overview input next to the efficiency inputs being collected. */
export function addVendorSession(inputs: EfficiencySessionInput[], session: VendorOverviewSessionSource, dayKey: string, editor: string): void {
	let sessions = vendorSessionsByInputs.get(inputs);
	if (!sessions) {
		sessions = [];
		vendorSessionsByInputs.set(inputs, sessions);
	}
	sessions.push(toVendorOverviewSessionInput(session, dayKey, editor));
}

/** The `vendorOverview` input of `buildEfficiencyViewData()` for the sessions collected with `inputs`. */
export function gatherVendorOverview(inputs: EfficiencySessionInput[], warn: (message: string) => void): Promise<NonNullable<EfficiencyViewInputs['vendorOverview']>> {
	return gatherVendorOverviewInputs(vendorSessionsByInputs.get(inputs) ?? [], message => warn(`Repo groups ignored: ${message}`));
}
