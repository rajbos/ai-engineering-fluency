/**
 * Coarser groupings for the Wrapped rankings: a model's family (its line without the version,
 * so "Claude Opus 4.5" and "Claude Opus 4.6" count together) and an editor's product (the tool
 * the user subscribes to, so "VS Code" and "Copilot CLI" both count as GitHub Copilot).
 *
 * Editor-neutral: no `vscode` import.
 */
import { COPILOT_EDITOR_NAMES } from './statsHelpers';
import { getModelDisplayName, getModelLookupCandidates } from './webview/shared/modelUtils';

/** Product name for the editors GitHub Copilot runs in. */
export const COPILOT_PRODUCT = 'GitHub Copilot';

/** Copilot surfaces that are not in {@link COPILOT_EDITOR_NAMES} (which also drives Copilot pricing). */
const OTHER_COPILOT_EDITORS = new Set(['Eclipse', 'SSMS']);

/** Editors that are one product shipped on several surfaces, by name prefix. */
const PRODUCT_PREFIXES: ReadonlyArray<[string, string]> = [
	['Claude', 'Claude'],
	['Codex', 'OpenAI Codex'],
	['Devin', 'Devin'],
	['Kiro', 'Kiro'],
	['Mistral Vibe', 'Mistral Vibe'],
];

/** The product an editor belongs to: GitHub Copilot, Claude, … or the editor itself when it is its own product. */
export function getEditorProduct(editor: string): string {
	if (COPILOT_EDITOR_NAMES.has(editor) || OTHER_COPILOT_EDITORS.has(editor)) { return COPILOT_PRODUCT; }
	return PRODUCT_PREFIXES.find(([prefix]) => editor.startsWith(prefix))?.[1] ?? editor;
}

/** Shorter Wrapped labels for editors whose full name is clumsy on a card. */
const WRAPPED_EDITOR_NAMES: Readonly<Record<string, string>> = { 'Copilot CLI (App)': 'Copilot App' };

/** The name Wrapped shows for an editor. */
export function getWrappedEditorName(editor: string): string {
	return Object.hasOwn(WRAPPED_EDITOR_NAMES, editor) ? WRAPPED_EDITOR_NAMES[editor] : editor;
}

/**
 * Groups repository keys into one entry per repository. Keys are remote URLs in any spelling
 * or, from sources that only know the folder, a bare name. Spellings that differ only in case
 * count together, and a bare name joins the one `owner/name` repository it matches (it stays
 * on its own when no repository, or several, end in that name).
 */
export function groupRepositories(counts: Record<string, number>, displayName: (key: string) => string): Record<string, number> {
	const byLower = new Map<string, { name: string; value: number }>();
	for (const [key, value] of Object.entries(counts)) {
		const name = displayName(key);
		const lower = name.toLowerCase();
		const entry = byLower.get(lower);
		if (entry) { entry.value += value; } else { byLower.set(lower, { name, value }); }
	}
	const ownersByRepo = new Map<string, string[]>();
	for (const lower of byLower.keys()) {
		const slash = lower.lastIndexOf('/');
		if (slash < 0) { continue; }
		const repo = lower.slice(slash + 1);
		ownersByRepo.set(repo, [...(ownersByRepo.get(repo) ?? []), lower]);
	}
	for (const [lower, entry] of [...byLower.entries()]) {
		if (lower.includes('/')) { continue; }
		const matches = ownersByRepo.get(lower);
		if (matches?.length !== 1) { continue; }
		byLower.get(matches[0])!.value += entry.value;
		byLower.delete(lower);
	}
	const grouped: Record<string, number> = {};
	for (const { name, value } of byLower.values()) { grouped[name] = value; }
	return grouped;
}

/** Id words that say how a model was served, not which model it is. */
const NOISE_WORDS = new Set(['latest', 'preview', 'fast', 'mode', 'free', 'turbo', 'exp', 'experimental']);
/** Words written in capitals in model names. */
const UPPERCASE_WORDS = new Set(['gpt', 'glm', 'mai']);
const WORD_CASING: Record<string, string> = { deepseek: 'DeepSeek', openai: 'OpenAI', 'o-series': 'OpenAI o-series' };

function isVersionWord(word: string): boolean {
	// 4, 2025, 4o, 3b, v4, k2: version numbers, dates, sizes and lettered versions.
	return /^\d+[a-z]?$/.test(word) || /^[vk]\d+$/.test(word) || /^\d{6,8}$/.test(word);
}

function titleWord(word: string): string {
	if (UPPERCASE_WORDS.has(word)) { return word.toUpperCase(); }
	// Own keys only: model ids are session data, and `constructor` must not resolve to a function.
	return Object.hasOwn(WORD_CASING, word) ? WORD_CASING[word] : word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * A model's family: its id with version numbers, dates and serving modes dropped
 * (`claude-opus-4.6-fast` → "Claude Opus", `gpt-5.1-codex-mini` → "GPT Codex Mini",
 * `gemini-2.5-flash-lite` → "Gemini Flash Lite"). Tiers such as mini, pro or flash stay,
 * since they are different models rather than versions of one. Routers keep their display
 * name, and an id with nothing left after the versions falls back to its display name.
 */
export function getModelFamily(model: string): string {
	const display = getModelDisplayName(model);
	if (model === 'auto' || model === 'hydrafusion') { return display; }
	const candidates = getModelLookupCandidates(model);
	const id = (candidates[candidates.length - 1] ?? model)
		.toLowerCase()
		.replace(/\[[^\]]*\]/g, '')
		.replace(/\([^)]*\)/g, '')
		.split('/').pop() ?? '';
	const words: string[] = [];
	for (const raw of id.split(/[\s._-]+/)) {
		if (!raw || NOISE_WORDS.has(raw) || isVersionWord(raw)) { continue; }
		// OpenAI's o-series (o1, o3, o4) is one family; qwen2 → qwen.
		const word = /^o\d$/.test(raw) ? 'o-series' : raw.replace(/(?<=[a-z]{2})\d+$/, '');
		if (word && !words.includes(word)) { words.push(word); }
	}
	return words.length > 0 ? words.map(titleWord).join(' ') : display;
}
