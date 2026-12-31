/**
 * Tokens an estimated cost total leaves out: usage of a model without a pricing entry adds $0.
 * Free of pricing data and Node modules, because the Details webview bundles it.
 */
import { getBillingGroup } from './chartDataBuilder';
import type { ModelUsage, PeriodStats } from './types';

/** Below this share of a period's tokens the gap is not worth a note (same threshold as Wrapped). */
export const UNPRICED_NOTE_MIN_SHARE = 0.01;

/** `inputTokens` already includes cached tokens. A reconciled remainder can be negative. */
function usageTokens(usage: ModelUsage[string]): number {
	return Math.max(0, usage.inputTokens + usage.outputTokens);
}

/**
 * Counts the unpriced tokens of a period, split the way its cost is built: Copilot usage that is
 * estimated (`copilotUsageNoExact`, so without exactly billed sessions), and everything billed by
 * another provider. Undefined when every model has a price.
 */
export function computeUnpricedTokens(
	editorModelUsage: { [editor: string]: ModelUsage } | undefined,
	copilotUsageNoExact: ModelUsage,
	hasPrice: (model: string) => boolean,
): { copilot: number; other: number } | undefined {
	let copilot = 0;
	for (const [model, usage] of Object.entries(copilotUsageNoExact)) {
		if (!hasPrice(model)) { copilot += usageTokens(usage); }
	}
	let other = 0;
	for (const [editor, modelUsage] of Object.entries(editorModelUsage ?? {})) {
		for (const [model, usage] of Object.entries(modelUsage)) {
			if (getBillingGroup(editor, model) !== 'GitHub Copilot' && !hasPrice(model)) { other += usageTokens(usage); }
		}
	}
	return copilot > 0 || other > 0 ? { copilot, other } : undefined;
}

/**
 * The number of left-out tokens to show for a period, or 0 when no note is needed. When GitHub's
 * own quota figure raised the Copilot cost, that figure already covers the unpriced Copilot usage.
 */
export function unpricedTokensToShow(period: PeriodStats): number {
	if (!period.unpricedTokens) { return 0; }
	const { copilot, other } = period.unpricedTokens;
	const leftOut = other + ((period.untrackedCopilotCostUsd ?? 0) > 0 ? 0 : copilot);
	const total = Object.values(period.modelUsage).reduce((sum, usage) => sum + usageTokens(usage), 0);
	return leftOut > 0 && leftOut >= total * UNPRICED_NOTE_MIN_SHARE ? leftOut : 0;
}
