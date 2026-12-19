import modelPricingData from './modelPricing.json';
import { buildModelDisplayNameMap, getModelDisplayName, getModelFamilyName } from './webview/shared/modelUtils';

/**
 * Model display names for code that runs outside a webview (extension host, CLI,
 * desktop main process). Webviews read their names from the pricing data the host
 * injects as `window.__MODEL_PRICING__`; host code has no window, so it resolves
 * names from the bundled pricing JSON instead.
 *
 * Kept out of `modelUtils.ts` so webview bundles don't pull in the pricing JSON.
 */
const BUNDLED_MODEL_NAMES = buildModelDisplayNameMap(modelPricingData.pricing as Record<string, { displayNames?: string[] }>);

/** Friendly display name for a model id, from the bundled pricing JSON. */
export function getBundledModelDisplayName(model: string): string {
	return getModelDisplayName(model, BUNDLED_MODEL_NAMES);
}

/** Model family (e.g. `Claude Opus`) for a model id, from the bundled pricing JSON. */
export function getBundledModelFamilyName(model: string): string {
	return getModelFamilyName(getBundledModelDisplayName(model));
}
