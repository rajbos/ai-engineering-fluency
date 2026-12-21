/**
 * Pure helpers for the "AI Billing Coverage" section in the usage panel.
 * Extracted from main.ts (no DOM / CSS dependencies) so they can be unit-tested in Node.js.
 *
 * billingOtherSessionsCostUsd() computes the Copilot spend the API reports but the extension
 * has no local session data for (github.com/copilot web chat, cloud agent, review agent, or a
 * different device/environment). The per-provider cost breakdown lives in Details › Cost by
 * Provider; billingDetailsLinkHtml() points there, so this GitHub tab holds only GitHub API data
 * and the Copilot figures needed to compare against it.
 */

import { escapeHtml } from '../shared/formatUtils';
import { localize } from '../shared/localization';
import type { CopilotApiBalance } from './billingStatsSanitizer';
import type { GitHubConnectionStatus } from '../../githubConnectionState';

/** Cost of Copilot usage the API reports but the extension has no local session data for
 *  (github.com/copilot web chat, cloud agent, review agent, or a different device/environment). */
export function billingOtherSessionsCostUsd(groupCosts: Record<string, number>, api: CopilotApiBalance | null | undefined): number {
	if (!api) { return 0; }
	const copilotCostUsd = groupCosts['GitHub Copilot'] ?? 0;
	return Math.max(0, (api.usedAiCredits * 0.01) - copilotCostUsd);
}

export const BILLING_DETAILS_BUTTON_ID = 'btn-billing-details';

/** Points at Details › Cost by Provider, which owns the per-provider cost breakdown. */
export function billingDetailsLinkHtml(): string {
	return `
		<div style="margin-top:12px; font-size:12px; color:var(--text-secondary);">
			${escapeHtml(localize('usage.billing.providerCostsHint'))}
			<button type="button" id="${BILLING_DETAILS_BUTTON_ID}" style="background:none; border:none; padding:0; font:inherit; color:var(--link-color); text-decoration:underline; cursor:pointer;">${escapeHtml(localize('usage.billing.openDetails'))}</button>
		</div>`;
}

/** Which empty-state message the Billing tab shows, keyed by localization key. */
export function billingEmptyStateKeys(connection: GitHubConnectionStatus | undefined): { titleKey: string; hintKey: string; icon: string } {
	if (connection === 'signed-out') { return { titleKey: 'usage.billing.signInRequired', hintKey: 'usage.billing.signInHint', icon: '🔒' }; }
	if (connection === 'lookups-failing') { return { titleKey: 'usage.billing.couldNotLoad', hintKey: 'usage.billing.couldNotLoadHint', icon: '⚠️' }; }
	return { titleKey: 'usage.billing.noDataYet', hintKey: 'usage.billing.noDataYetHint', icon: 'ℹ️' };
}

/**
 * Body of the GitHub › Billing tab. `sectionHtml` is the data-gated AI Billing Coverage section;
 * it is empty when there is no API balance and no multi-account budgets. What the empty state then
 * says depends on why: the sign-in hint only when the extension is not signed in to GitHub, "could
 * not load" when it is signed in but GitHub lookups fail, and "no data yet" otherwise (the lookup
 * is still running, or the plan has no metered quota). Locally tracked provider costs do not need
 * GitHub, so each variant still links to them.
 */
export function billingTabBodyHtml(sectionHtml: string, connection?: GitHubConnectionStatus): string {
	if (sectionHtml) { return sectionHtml; }
	const { titleKey, hintKey, icon } = billingEmptyStateKeys(connection);
	return `
		<div class="section" id="section-billing-coverage">
			<div class="section-title"><span>💳</span><span>${escapeHtml(localize('usage.billing.title'))}</span></div>
			<div id="billing-empty-state" data-empty-state="${escapeHtml(connection ?? 'unknown')}" style="margin-top:12px; padding:12px; background:var(--bg-tertiary); border:1px solid var(--border-color); border-radius:6px; font-size:12px; color:var(--text-secondary);">
				<strong>${icon} ${escapeHtml(localize(titleKey))}</strong><br/>
				${escapeHtml(localize(hintKey))}
			</div>
			${billingDetailsLinkHtml()}
		</div>`;
}
