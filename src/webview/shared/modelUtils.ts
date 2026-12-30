import { getWindowData } from './dataLoader';

type PricingEntry = { displayNames?: string[] };

// Build display name map from pricing JSON injected by the extension host as window.__MODEL_PRICING__.
// This is the single source of truth so it stays in sync with the nightly JSON refresh.
const _pricingData = getWindowData<{ pricing: Record<string, PricingEntry> }>('__MODEL_PRICING__');
// Null-prototype: model ids come from session data, so a model literally named
// `constructor`, `toString` or `valueOf` would otherwise hit Object.prototype and
// resolve to a *function* instead of a display name — which then throws inside
// escapeHtml() and takes the whole view's render down with it.
const _modelNames: Record<string, string> = buildModelDisplayNameMap(_pricingData?.pricing);

/**
 * Builds a model id → display name map from a pricing table (first `displayNames` entry).
 * Null-prototype for the same reason as `_modelNames` above.
 */
export function buildModelDisplayNameMap(pricing: Record<string, PricingEntry> | undefined): Record<string, string> {
    const names: Record<string, string> = Object.create(null);
    for (const [modelId, entry] of Object.entries(pricing ?? {})) {
        if (entry.displayNames && entry.displayNames.length > 0 && entry.displayNames[0]) {
            names[modelId] = entry.displayNames[0];
        }
    }
    return names;
}

/**
 * Display names for Copilot's synthetic routers, which have no pricing entry
 * (each turn is billed at the rate of whichever real model served it).
 */
const ROUTER_DISPLAY_NAMES: Record<string, string> = Object.assign(Object.create(null), {
    hydrafusion: 'Copilot Fusion',
    auto: 'Auto',
});

/** Suffix appended to the user-chosen provider name so custom endpoints are recognizable as such. */
const CUSTOM_PROVIDER_SUFFIX = ' (Custom)';

/**
 * A model served by a user-configured custom endpoint (BYOK), parsed from its
 * three-part model identifier.
 */
export interface CustomProviderModel {
    /** The host/extension that registered the endpoint, e.g. `customendpoint`, `unify-chat-provider`. */
    source: string;
    /** The provider name the user typed when registering the endpoint, e.g. `Mistral`. */
    providerName: string;
    /** The model identifier sent to the endpoint, e.g. `mistral-medium-latest`. */
    modelId: string;
}

/** URI-decodes a single model-ID segment, falling back to the raw text when it is malformed. */
function decodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

/**
 * Parses a custom-endpoint model identifier.
 *
 * Models added through a user-configured endpoint (VS Code "custom endpoint" / BYOK,
 * unify-chat-provider, …) arrive as three slash-separated parts:
 *
 *   `<source>/<user-chosen provider name>/<model id>`
 *   e.g. `customendpoint/Mistral/mistral-medium-latest`
 *
 * Both the provider name and the model id are free text typed by the user, so the
 * two are only split apart when all three parts are present — a plain model id
 * (`gpt-4o`) or a two-part id is left untouched.
 *
 * @returns the parsed parts, or `undefined` when the id is not a three-part custom-endpoint id.
 */
export function parseCustomProviderModel(model: string): CustomProviderModel | undefined {
    const parts = model.split('/');
    if (parts.length !== 3 || parts.some(part => part.trim() === '')) { return undefined; }
    return {
        source: decodeSegment(parts[0]),
        providerName: decodeSegment(parts[1]),
        modelId: decodeSegment(parts[2]),
    };
}

/** Matches a leading `<uuid>/` prefix, e.g. org-scoped Copilot model catalog ids. */
const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i;

/** Trailing reasoning-effort suffix of a model id, e.g. `-high` in `gemini-helium-high`. */
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|extra)$/;

/**
 * Returns candidate model ids to try when looking up a raw model id in the
 * pricing JSON, most specific first. Handles the id variants seen in session
 * logs that all refer to the same underlying model:
 *
 * - `copilot/` prefix stripping
 * - custom-endpoint ids (`<source>/<provider>/<model>`) → the model part
 * - org-scoped Copilot catalog ids (`<uuid>/<model>`) → the model part
 * - dash-separated version numbers (`claude-opus-4-8` → `claude-opus-4.8`),
 *   applied to each of the above
 * - a trailing reasoning-effort suffix (`gemini-helium-high` → `gemini-helium`), last
 */
export function getModelLookupCandidates(model: string): string[] {
	const candidates: string[] = [];
	const add = (id: string) => { if (id && !candidates.includes(id)) { candidates.push(id); } };
	const addWithVersionVariant = (id: string) => {
		add(id);
		// Some logs emit version numbers dash-separated (claude-opus-4-8) where the
		// pricing JSON uses dots (claude-opus-4.8). Only convert the first
		// digit-dash-digit run so date suffixes (…-4-5-20251001) stay intact.
		add(id.replace(/(\d+)-(\d+)(?=-|$)/, '$1.$2'));
	};

	const base = model.replace(/^copilot\//, '');
	addWithVersionVariant(base);
	const custom = parseCustomProviderModel(base);
	if (custom) { addWithVersionVariant(custom.modelId); }
	if (UUID_PREFIX.test(base)) { addWithVersionVariant(base.replace(UUID_PREFIX, '')); }
	// Reasoning-effort variants (Antigravity's `gemini-helium-high`) fall back to the base
	// model's pricing. Tried last, so an exact entry for the variant always wins.
	for (const id of [...candidates]) { add(id.replace(EFFORT_SUFFIX, '')); }
	return candidates;
}

/**
 * Returns the provider group for a custom-endpoint model — the user-chosen provider
 * name marked as custom, e.g. `Mistral (Custom)` for
 * `customendpoint/Mistral/mistral-medium-latest`.
 *
 * @returns `undefined` for models that do not come from a custom endpoint.
 */
export function getCustomProviderGroup(model: string): string | undefined {
    const parsed = parseCustomProviderModel(model);
    return parsed ? `${parsed.providerName}${CUSTOM_PROVIDER_SUFFIX}` : undefined;
}

/** Whether a provider/billing group name was produced by `getCustomProviderGroup`. */
export function isCustomProviderGroup(group: string): boolean {
    return group.endsWith(CUSTOM_PROVIDER_SUFFIX);
}

/**
 * Returns a human-friendly display name for a given model identifier.
 *
 * `names` defaults to the map built from the pricing data the extension injects
 * into a webview. Code that runs outside a webview (extension host, CLI) has no
 * such window data and must pass a map built from the bundled pricing JSON — see
 * `getBundledModelDisplayName` in `src/modelDisplayNames.ts`.
 *
 * Custom-endpoint ids are reduced to their model part (the user-chosen provider
 * name is surfaced separately as a provider group), so
 * `customendpoint/Mistral/mistral-medium-latest` displays as the friendly name of
 * `mistral-medium-latest`. Org-scoped catalog ids (`<uuid>/model`) and
 * dash/dot version variants are resolved via `getModelLookupCandidates`.
 *
 * If the model ID is not in the pricing JSON, it falls back to URI-decoding
 * the raw ID (e.g. unify-chat-provider names contain %20-encoded segments),
 * with known prefix forms (custom endpoint, org UUID) stripped.
 */
export function getModelDisplayName(model: string, names: Record<string, string> = _modelNames): string {
    if (ROUTER_DISPLAY_NAMES[model]) { return ROUTER_DISPLAY_NAMES[model]; }
    const effort = EFFORT_SUFFIX.exec(model)?.[0];
    for (const candidate of getModelLookupCandidates(model)) {
    	const name = names[candidate];
    	if (typeof name !== 'string' || !name) { continue; }
    	// Matched the base model through the effort fallback: keep the effort in the name
    	// ("Gemini Helium (High)") so effort variants stay separate series.
    	if (effort && !candidate.endsWith(effort)) { return `${name} (${effort.charAt(1).toUpperCase()}${effort.slice(2)})`; }
    	return name;
    }
    const custom = parseCustomProviderModel(model);
    if (custom) { return custom.modelId; }
    if (UUID_PREFIX.test(model)) { return model.replace(UUID_PREFIX, ''); }
    return decodeSegment(model);
}

/** A whole token that is only a version or size, e.g. `5`, `4.6`, `4o`, `o3`, `K3`, `V4`, `3B`. */
const VERSION_TOKEN = /^[a-z]?\d+(?:\.\d+)*[a-z]?$/i;
/** A name with a version glued on, e.g. `Qwen2.5`. */
const GLUED_VERSION = /^([a-z]{2,})\d+(?:\.\d+)*$/i;

/**
 * Groups a model display name into its family by dropping version numbers,
 * release dates and qualifiers in parentheses, so every release of one model
 * line lands in one group: `Claude Opus 4.6` and `Claude Opus 4.7 (Fast)` →
 * `Claude Opus`; `Gemini 2.5 Pro` and `Gemini 3.1 Pro (Preview)` → `Gemini Pro`;
 * `GPT-5.1 Codex` → `GPT Codex`; `GPT-4o mini` → `GPT Mini`.
 *
 * Takes the display name (not the raw id) so it works the same in a webview and
 * in host code; pass the result of `getModelDisplayName`.
 */
export function getModelFamilyName(displayName: string): string {
    const cleaned = displayName
        .replace(/\[\^[^\]]*\]/g, '')     // footnote markers, e.g. [^mai-code-1-flash]
        .replace(/\([^)]*\)/g, ' ')         // (Preview), (Fast), (2025-10-01)
        .trim();
    // OpenAI's o-series (o1-preview, o3-mini, o4-mini) has no name besides the version.
    if (/^o\d/i.test(cleaned)) { return 'OpenAI o-series'; }
    const words = cleaned
        .split(/[\s\-_/]+/)
        .filter(word => word !== '' && !VERSION_TOKEN.test(word))
        .map(word => word.replace(GLUED_VERSION, '$1'))
        // `mini` and `Mini` are the same family.
        .map(word => word.charAt(0).toUpperCase() + word.slice(1));
    return words.length > 0 ? words.join(' ') : displayName;
}
