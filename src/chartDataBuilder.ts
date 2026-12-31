import type { DailyTokenStats, ChartDataPayload, ModelUsage } from './types';
import { addModelUsage, COPILOT_EDITOR_NAMES } from './statsHelpers';
import { mergeDailyModelEfficiency } from './modelEfficiency';
import { getModelDisplayName, getModelFamilyName, getCustomProviderGroup, getModelLookupCandidates } from './webview/shared/modelUtils';
import { TASK_CATEGORIES, type TaskCategory } from './taskClassification';
import { isUnsafeObjectKey } from './utils/protoGuard';
import { countDistinctSessions, LAST_30_DAYS } from './sessionCounting';

// Re-exported for existing consumers; the set lives in statsHelpers so the
// period accumulator can use it without a circular import.
export { COPILOT_EDITOR_NAMES } from './statsHelpers';

/** Returns the pricing source to use for cost estimation for a given editor. */
export function getPricingSourceForEditor(editor: string): 'provider' | 'copilot' {
	return COPILOT_EDITOR_NAMES.has(editor) ? 'copilot' : 'provider';
}

/** Prefix-to-billing-provider lookup table, checked in order. */
const MODEL_PROVIDER_PREFIXES: Array<[string, string]> = [
	['anthropic', 'Anthropic'],
	['claude', 'Anthropic'],
	['codestral', 'Mistral AI'],
	['devstral', 'Mistral AI'],
	['gemini', 'Google'],
	['glm', 'Z.ai'],
	['goldeneye', 'xAI'],
	['google', 'Google'],
	['gpt', 'OpenAI'],
	['grok', 'xAI'],
	['magistral', 'Mistral AI'],
	['mai-', 'Microsoft'],
	['ministral', 'Mistral AI'],
	['mistral', 'Mistral AI'],
	['o1', 'OpenAI'],
	['o3', 'OpenAI'],
	['o4', 'OpenAI'],
	['pixtral', 'Mistral AI'],
	['qwen', 'Alibaba'],
	['raptor', 'xAI'],
];

/**
 * Maps a model ID to its billing provider name.
 * Used for non-Copilot surfaces where the bill goes directly to the model vendor.
 * Models from a user-configured custom endpoint get their own group named after the
 * provider name the user typed (e.g. "Mistral (Custom)").
 */
export function getModelBillingProvider(modelId: string): string {
	const customGroup = getCustomProviderGroup(modelId);
	if (customGroup) { return customGroup; }
	// Copilot Fusion is Copilot's own router, not any vendor's model: the real models
	// behind it vary per turn, so the only honest provider is the one running it.
	// The bare `auto` id is deliberately *not* mapped here — Kiro CLI records every
	// session under `auto` too, and this helper has no editor context to tell them apart.
	if (modelId === 'hydrafusion') { return 'GitHub Copilot'; }
	const match = getModelLookupCandidates(modelId)
		.flatMap(candidate => MODEL_PROVIDER_PREFIXES.filter(([prefix]) => candidate.toLowerCase().startsWith(prefix)))
		.at(0);
	return match ? match[1] : 'Other';
}

/**
 * Returns the billing group for a (editor, modelId) pair:
 * - Custom endpoints (BYOK) → the user's own provider group ("Mistral (Custom)"), on every
 *   surface: these calls go straight to the user's endpoint with their own key, so they are
 *   billed by that provider and not through Copilot's AI-Credit system
 * - Other models on Copilot surfaces → always "GitHub Copilot" regardless of underlying model
 * - All other surfaces → the model's provider (Anthropic, Google, Mistral AI, OpenAI, etc.)
 */
export function getBillingGroup(editor: string, modelId: string): string {
	const customGroup = getCustomProviderGroup(modelId);
	if (customGroup) { return customGroup; }
	if (COPILOT_EDITOR_NAMES.has(editor)) { return 'GitHub Copilot'; }
	return getModelBillingProvider(modelId);
}

/** Chart.js-compatible colour palette for dataset series. */
export const MODEL_COLORS = [
	{ bg: "rgba(54, 162, 235, 0.6)", border: "rgba(54, 162, 235, 1)" },
	{ bg: "rgba(255, 99, 132, 0.6)", border: "rgba(255, 99, 132, 1)" },
	{ bg: "rgba(75, 192, 192, 0.6)", border: "rgba(75, 192, 192, 1)" },
	{ bg: "rgba(153, 102, 255, 0.6)", border: "rgba(153, 102, 255, 1)" },
	{ bg: "rgba(255, 159, 64, 0.6)", border: "rgba(255, 159, 64, 1)" },
	{ bg: "rgba(255, 205, 86, 0.6)", border: "rgba(255, 205, 86, 1)" },
	{ bg: "rgba(201, 203, 207, 0.6)", border: "rgba(201, 203, 207, 1)" },
	{ bg: "rgba(100, 181, 246, 0.6)", border: "rgba(100, 181, 246, 1)" },
];

/** Returns the colour entry for the given series index, wrapping around the palette. */
export function getModelColor(index: number): { bg: string; border: string } {
	return MODEL_COLORS[index % MODEL_COLORS.length];
}

/** Dependencies injected into buildChartData to decouple it from extension state. */
export interface ChartDataBuilderDeps {
	/** Format a raw repository URL into a short display name (e.g. "owner/repo"). */
	getRepoDisplayName: (url: string) => string;
	/** Estimate USD cost for the given model usage. */
	calculateEstimatedCost: (modelUsage: ModelUsage, pricingSource: 'provider' | 'copilot') => number;
	/** Whether a backend (Azure Storage or team server) is currently configured. */
	backendConfigured: boolean;
	/** Whether compact number formatting is enabled in extension settings. */
	compactNumbers: boolean;
	/** Current date/time. Defaults to `new Date()` when omitted; injectable for testing. */
	now?: Date;
	/**
	 * Friendly display name for a model id. Hosts pass `getBundledModelDisplayName`
	 * (src/modelDisplayNames.ts): outside a webview the default lookup has no pricing
	 * data and returns the raw id.
	 */
	getModelDisplayName?: (model: string) => string;
}

type BucketEntry = { label: string; key: string; stats: DailyTokenStats };

function fmtKey(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function emptyEntry(date: string): DailyTokenStats {
	return { date, tokens: 0, sessions: 0, interactions: 0, modelUsage: {}, editorUsage: {}, repositoryUsage: {}, taskCategoryUsage: {}, modelUntrackedSessions: {} };
}

function mergeUsageGroup(
	target: Record<string, { tokens: number; sessions: number; linesAdded?: number; linesRemoved?: number }>,
	src: Record<string, { tokens: number; sessions: number; linesAdded?: number; linesRemoved?: number }>
): void {
	for (const [k, u] of Object.entries(src)) {
		// Keys are editor, repository and task names, and daily stats can come back from a
		// JSON cache, where JSON.parse creates an own "__proto__" key — see protoGuard.ts.
		if (isUnsafeObjectKey(k)) { continue; }
		if (!Object.hasOwn(target, k) || !target[k]) { target[k] = { tokens: 0, sessions: 0 }; }
		target[k].tokens += u.tokens;
		target[k].sessions += u.sessions;
		if (u.linesAdded !== undefined) { target[k].linesAdded = (target[k].linesAdded ?? 0) + u.linesAdded; }
		if (u.linesRemoved !== undefined) { target[k].linesRemoved = (target[k].linesRemoved ?? 0) + u.linesRemoved; }
	}
}

function mergeLanguageUsage(target: DailyTokenStats, src: DailyTokenStats): void {
	if (!src.languageUsage) { return; }
	if (!target.languageUsage) { target.languageUsage = {}; }
	for (const [ext, usage] of Object.entries(src.languageUsage)) {
		if (isUnsafeObjectKey(ext)) { continue; }
		if (!Object.hasOwn(target.languageUsage, ext) || !target.languageUsage[ext]) { target.languageUsage[ext] = { linesAdded: 0, linesRemoved: 0 }; }
		target.languageUsage[ext].linesAdded += usage.linesAdded;
		target.languageUsage[ext].linesRemoved += usage.linesRemoved;
	}
}

function mergeEditorModelUsage(target: DailyTokenStats, src: DailyTokenStats): void {
	if (!src.editorModelUsage) { return; }
	if (!target.editorModelUsage) { target.editorModelUsage = {}; }
	for (const [editor, modelUsage] of Object.entries(src.editorModelUsage)) {
		if (isUnsafeObjectKey(editor)) { continue; }
		if (!Object.hasOwn(target.editorModelUsage, editor) || !target.editorModelUsage[editor]) { target.editorModelUsage[editor] = {}; }
		addModelUsage(target.editorModelUsage[editor], modelUsage);
	}
}

/** Adds per-category counters from `src` into `target`, skipping prototype keys. */
function addCategoryCounts(target: Partial<Record<TaskCategory, number>>, src: Partial<Record<TaskCategory, number>>): void {
	for (const [category, value] of Object.entries(src)) {
		if (isUnsafeObjectKey(category)) { continue; }
		const key = category as TaskCategory;
		target[key] = ((Object.hasOwn(target, key) && target[key]) || 0) + (value ?? 0);
	}
}

function mergeTaskCategoryUsage(target: DailyTokenStats, src: DailyTokenStats): void {
	if (src.taskCategoryTokens) {
		target.taskCategoryTokens = target.taskCategoryTokens ?? {};
		addCategoryCounts(target.taskCategoryTokens, src.taskCategoryTokens);
	}
	if (src.taskCategorySessions) {
		target.taskCategorySessions = target.taskCategorySessions ?? {};
		addCategoryCounts(target.taskCategorySessions, src.taskCategorySessions);
	}
	if (!src.taskCategoryModelUsage) { return; }
	target.taskCategoryModelUsage = target.taskCategoryModelUsage ?? {};
	for (const [category, usage] of Object.entries(src.taskCategoryModelUsage)) {
		if (isUnsafeObjectKey(category)) { continue; }
		const key = category as TaskCategory;
		target.taskCategoryModelUsage[key] = (Object.hasOwn(target.taskCategoryModelUsage, key) && target.taskCategoryModelUsage[key]) || {};
		addModelUsage(target.taskCategoryModelUsage[key]!, usage);
	}
}

/**
 * A model's sessions on `entry` that carry no id. A chart bucket keeps the sum over its
 * merged days; a raw day has its counter minus the ids it recorded (all of it on older
 * stats without ids).
 */
function untrackedModelSessions(entry: DailyTokenStats, model: string): number {
	const untracked = entry.modelUntrackedSessions;
	if (untracked) { return Object.hasOwn(untracked, model) ? untracked[model] : 0; }
	const ids = entry.modelSessionIds && Object.hasOwn(entry.modelSessionIds, model) ? entry.modelSessionIds[model] : [];
	return Math.max(0, (entry.modelUsage[model]?.sessions ?? 0) - ids.length);
}

/**
 * Unions the per-model session ids, so a week or month counts a multi-day session once per
 * model, and adds up the sessions without ids, which can't be matched and so count per day.
 */
function mergeModelSessionIds(target: DailyTokenStats, src: DailyTokenStats): void {
	const untracked = target.modelUntrackedSessions ?? (target.modelUntrackedSessions = {});
	for (const model of Object.keys(src.modelUsage)) {
		if (isUnsafeObjectKey(model)) { continue; }
		const n = untrackedModelSessions(src, model);
		if (n > 0) { untracked[model] = (Object.hasOwn(untracked, model) ? untracked[model] : 0) + n; }
	}
	if (!src.modelSessionIds) { return; }
	const byModel = target.modelSessionIds ?? (target.modelSessionIds = {});
	for (const [model, ids] of Object.entries(src.modelSessionIds)) {
		if (isUnsafeObjectKey(model)) { continue; }
		byModel[model] = [...new Set([...(Object.hasOwn(byModel, model) ? byModel[model] : []), ...ids])];
	}
}

function mergeInto(target: DailyTokenStats, src: DailyTokenStats): void {
	target.tokens += src.tokens;
	target.sessions += src.sessions;
	if (src.sessionIds) { target.sessionIds = [...new Set([...(target.sessionIds ?? []), ...src.sessionIds])]; }
	mergeModelSessionIds(target, src);
	target.interactions += src.interactions;
	addModelUsage(target.modelUsage, src.modelUsage);
	mergeUsageGroup(target.editorUsage, src.editorUsage);
	mergeUsageGroup(target.repositoryUsage, src.repositoryUsage);
	if (!target.taskCategoryUsage) { target.taskCategoryUsage = {}; }
	mergeUsageGroup(target.taskCategoryUsage, src.taskCategoryUsage ?? {});
	if (src.linesAdded !== undefined) { target.linesAdded = (target.linesAdded ?? 0) + src.linesAdded; }
	if (src.linesRemoved !== undefined) { target.linesRemoved = (target.linesRemoved ?? 0) + src.linesRemoved; }
	mergeLanguageUsage(target, src);
	mergeEditorModelUsage(target, src);
	mergeTaskCategoryUsage(target, src);
	if (src.modelEfficiency) {
		if (!target.modelEfficiency) { target.modelEfficiency = {}; }
		mergeDailyModelEfficiency(target.modelEfficiency, src.modelEfficiency);
	}
}

/** Two sets of sessions of one day added up, without changing either. */
export function addDailyStats(a: DailyTokenStats, b: DailyTokenStats): DailyTokenStats {
	const total = emptyEntry(a.date);
	mergeInto(total, a);
	mergeInto(total, b);
	return total;
}

function getMondayOfWeek(d: Date): Date {
	const copy = new Date(d); copy.setHours(0, 0, 0, 0);
	const day = copy.getDay();
	copy.setDate(copy.getDate() - (day === 0 ? 6 : day - 1));
	return copy;
}

function fmtWeekLabel(monday: Date): string {
	const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
	if (monday.getMonth() === sunday.getMonth()) {
		return `${monday.toLocaleDateString("en-US", { month: "short" })} ${monday.getDate()}–${sunday.getDate()}`;
	}
	return `${monday.toLocaleDateString("en-US", { month: "short", day: "numeric" })}–${sunday.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
}

function buildDailyBuckets(fullDailyStats: DailyTokenStats[], now: Date): BucketEntry[] {
	const thirtyDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (LAST_30_DAYS - 1));
	let startDate = new Date(thirtyDaysAgo);
	for (const day of fullDailyStats) {
		const d = new Date(day.date + 'T00:00:00');
		if (d < startDate) { startDate = d; }
	}
	const startStr = fmtKey(startDate);
	const todayStr = fmtKey(now);
	const bucketMap = new Map<string, BucketEntry>();
	for (let cursor = new Date(startDate); cursor <= now; cursor.setDate(cursor.getDate() + 1)) {
		const key = fmtKey(new Date(cursor));
		bucketMap.set(key, { key, label: key, stats: emptyEntry(key) });
	}
	for (const day of fullDailyStats) {
		if (day.date >= startStr && day.date <= todayStr) {
			const bucket = bucketMap.get(day.date);
			if (bucket) { mergeInto(bucket.stats, day); }
		}
	}
	return Array.from(bucketMap.values()).sort((a, b) => a.key.localeCompare(b.key));
}

function buildWeeklyBuckets(fullDailyStats: DailyTokenStats[], now: Date): BucketEntry[] {
	const thisMonday = getMondayOfWeek(now);
	let earliestMonday = new Date(thisMonday);
	for (let w = 5; w >= 0; w--) {
		const monday = new Date(thisMonday); monday.setDate(thisMonday.getDate() - w * 7);
		if (monday < earliestMonday) { earliestMonday = monday; }
	}
	for (const day of fullDailyStats) {
		const monday = getMondayOfWeek(new Date(day.date + "T00:00:00"));
		if (monday < earliestMonday) { earliestMonday = monday; }
	}
	const bucketMap = new Map<string, BucketEntry>();
	for (let cursor = new Date(earliestMonday); cursor <= thisMonday; cursor.setDate(cursor.getDate() + 7)) {
		const monday = new Date(cursor);
		const key = fmtKey(monday);
		bucketMap.set(key, { key, label: fmtWeekLabel(monday), stats: emptyEntry(key) });
	}
	for (const day of fullDailyStats) {
		const monday = getMondayOfWeek(new Date(day.date + "T00:00:00"));
		const bucket = bucketMap.get(fmtKey(monday));
		if (bucket) { mergeInto(bucket.stats, day); }
	}
	return Array.from(bucketMap.values()).sort((a, b) => a.key.localeCompare(b.key));
}

function buildMonthlyBuckets(fullDailyStats: DailyTokenStats[], now: Date): BucketEntry[] {
	const bucketMap = new Map<string, BucketEntry>();
	let earliestYear = now.getFullYear();
	let earliestMonth = now.getMonth() - 11;
	while (earliestMonth < 0) { earliestYear--; earliestMonth += 12; }
	for (const day of fullDailyStats) {
		const [year, month] = day.date.split('-').map(Number);
		if (year < earliestYear || (year === earliestYear && month - 1 < earliestMonth)) {
			earliestYear = year;
			earliestMonth = month - 1;
		}
	}
	const monthsCount = (now.getFullYear() - earliestYear) * 12 + (now.getMonth() - earliestMonth);
	for (let i = 0; i <= monthsCount; i++) {
		const monthDate = new Date(earliestYear, earliestMonth + i, 1);
		const key = `${monthDate.getFullYear()}-${String(monthDate.getMonth() + 1).padStart(2, "0")}`;
		const label = monthDate.toLocaleDateString("en-US", { month: "short", year: "numeric" });
		bucketMap.set(key, { key, label, stats: emptyEntry(key) });
	}
	for (const day of fullDailyStats) {
		const monthKey = day.date.slice(0, 7);
		const bucket = bucketMap.get(monthKey);
		if (bucket) { mergeInto(bucket.stats, day); }
	}
	return Array.from(bucketMap.values()).sort((a, b) => a.key.localeCompare(b.key));
}

/** How the "By Model" split groups models: one series per model, or one per model family. */
type ModelGrouping = 'model' | 'family';

const TOP_MODEL_SERIES = 5;
const OTHER_SERIES_COLOR = { backgroundColor: 'rgba(150, 150, 150, 0.5)', borderColor: 'rgba(150, 150, 150, 0.8)', borderWidth: 1 };

/** Series label for a model id under the given grouping. */
function modelSeriesLabel(model: string, grouping: ModelGrouping, deps: ChartDataBuilderDeps): string {
	const displayName = (deps.getModelDisplayName ?? getModelDisplayName)(model);
	return grouping === 'family' ? getModelFamilyName(displayName) : displayName;
}

/**
 * Builds stacked datasets split by model or model family: model ids that share a
 * label (e.g. `claude-sonnet-4.6` and `claude-sonnet-4-6`, or every Claude Opus
 * release for the family grouping) become one series, valued by `valueOf` over
 * the whole group. The top five series by total are kept and the rest are
 * combined into one "Other" series, valued the same way.
 */
function buildGroupedModelDatasets(
	entries: DailyTokenStats[],
	grouping: ModelGrouping,
	deps: ChartDataBuilderDeps,
	valueOf: (entry: DailyTokenStats, models: string[]) => number,
) {
	const modelsByLabel = new Map<string, string[]>();
	for (const entry of entries) {
		for (const model of Object.keys(entry.modelUsage)) {
			const label = modelSeriesLabel(model, grouping, deps);
			const models = modelsByLabel.get(label) ?? [];
			if (!models.includes(model)) { models.push(model); }
			modelsByLabel.set(label, models);
		}
	}
	const series = Array.from(modelsByLabel, ([label, models]) => {
		const data = entries.map(e => valueOf(e, models));
		return { label, models, data, total: data.reduce((a, b) => a + b, 0) };
	}).sort((a, b) => b.total - a.total);
	const datasets = series.slice(0, TOP_MODEL_SERIES).map(({ label, data }, idx) => {
		const color = getModelColor(idx);
		return { label, data, backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
	const rest = series.slice(TOP_MODEL_SERIES);
	if (rest.length > 0) {
		const label = grouping === 'family' ? 'Other model families' : 'Other models';
		const restModels = rest.flatMap(s => s.models);
		datasets.push({ label, data: entries.map(e => valueOf(e, restModels)), ...OTHER_SERIES_COLOR });
	}
	return datasets;
}

function modelTokens(entry: DailyTokenStats, models: string[]): number {
	return models.reduce((sum, model) => {
		const u = entry.modelUsage[model];
		return sum + (u ? u.inputTokens + u.outputTokens : 0);
	}, 0);
}

/**
 * Sessions that used any of `models`, each counted once: a session that used two
 * models in one group (Claude Opus 4.6 and 4.7 under "Claude Opus") is one session,
 * and so is a session active on several days of one week or month. Sessions without
 * an id (older stats) can't be matched up and are added on top, once per day, as
 * `countDistinctSessions` does for days.
 */
function modelSessions(entry: DailyTokenStats, models: string[]): number {
	const byModel = entry.modelSessionIds;
	const ids = new Set<string>();
	let untracked = 0;
	for (const model of models) {
		if (byModel && Object.hasOwn(byModel, model)) { byModel[model].forEach(id => ids.add(id)); }
		untracked += untrackedModelSessions(entry, model);
	}
	return ids.size + untracked;
}

/** Builds token datasets split by model (or model family). */
function buildModelDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps, grouping: ModelGrouping = 'model') {
	return buildGroupedModelDatasets(entries, grouping, deps, modelTokens);
}

/** Builds session-count datasets split by model (or model family). */
function buildModelSessionsDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps, grouping: ModelGrouping = 'model') {
	return buildGroupedModelDatasets(entries, grouping, deps, modelSessions);
}

/** Builds session-count datasets split by editor. */
function buildEditorSessionsDatasets(entries: DailyTokenStats[]) {
	const allEditors = new Set<string>();
	entries.forEach(e => Object.keys(e.editorUsage).forEach(ed => allEditors.add(ed)));
	const editorSessionTotals = new Map<string, number>();
	for (const editor of allEditors) {
		const total = entries.reduce((sum, e) => sum + (e.editorUsage[editor]?.sessions ?? 0), 0);
		editorSessionTotals.set(editor, total);
	}
	const sortedEditors = Array.from(allEditors).sort((a, b) => (editorSessionTotals.get(b) || 0) - (editorSessionTotals.get(a) || 0));
	return sortedEditors.map((editor, idx) => {
		const color = getModelColor(idx);
		return { label: editor, data: entries.map(e => e.editorUsage[editor]?.sessions ?? 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
}

/** Aggregates per-editor-model session counts up to billing provider groups. */
function aggregateBillingGroupSessions(entry: DailyTokenStats): Record<string, number> {
	const result: Record<string, number> = {};
	const editorModelUsage = entry.editorModelUsage;
	if (!editorModelUsage) { return result; }
	for (const [editor, modelUsage] of Object.entries(editorModelUsage)) {
		for (const [modelId, usage] of Object.entries(modelUsage)) {
			const group = getBillingGroup(editor, modelId);
			result[group] = (result[group] ?? 0) + usage.sessions;
		}
	}
	return result;
}

/** Builds session-count datasets split by billing provider. */
function buildProviderSessionsDatasets(entries: DailyTokenStats[]) {
	const allGroups = new Set<string>();
	entries.forEach(e => Object.keys(aggregateBillingGroupSessions(e)).forEach(g => allGroups.add(g)));
	const groupTotals = new Map<string, number>();
	for (const group of allGroups) {
		const total = entries.reduce((sum, e) => sum + (aggregateBillingGroupSessions(e)[group] ?? 0), 0);
		groupTotals.set(group, total);
	}
	const sortedGroups = Array.from(allGroups).sort((a, b) => (groupTotals.get(b) || 0) - (groupTotals.get(a) || 0));
	return sortedGroups.map((group, idx) => {
		const color = getModelColor(idx);
		return { label: group, data: entries.map(e => aggregateBillingGroupSessions(e)[group] ?? 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
}

/**
 * Builds cost datasets split by editor/hosting surface.
 * Each dataset holds per-bucket estimated costs for one editor type, using the
 * appropriate pricing source (Copilot AI-Credit pricing for GitHub Copilot surfaces;
 * direct provider pricing for all others).
 */
function buildEditorCostDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps) {
	const allEditors = new Set<string>();
	entries.forEach(e => { if (e.editorModelUsage) { Object.keys(e.editorModelUsage).forEach(ed => allEditors.add(ed)); } });
	const editorTotals = new Map<string, number>();
	for (const editor of allEditors) {
		const total = entries.reduce((sum, e) => sum + deps.calculateEstimatedCost(e.editorModelUsage?.[editor] ?? {}, getPricingSourceForEditor(editor)), 0);
		editorTotals.set(editor, total);
	}
	const sortedEditors = Array.from(allEditors).sort((a, b) => (editorTotals.get(b) || 0) - (editorTotals.get(a) || 0));
	return sortedEditors.map((editor, idx) => {
		const color = getModelColor(idx);
		return {
			label: editor,
			data: entries.map(e => deps.calculateEstimatedCost(e.editorModelUsage?.[editor] ?? {}, getPricingSourceForEditor(editor))),
			backgroundColor: color.bg,
			borderColor: color.border,
			borderWidth: 1,
		};
	});
}

function buildTaskCategoryTokenDatasets(entries: DailyTokenStats[]) {
	return TASK_CATEGORIES.map((category, idx) => {
		const color = getModelColor(idx);
		return {
			label: category,
			data: entries.map(e => e.taskCategoryTokens?.[category] || 0),
			backgroundColor: color.bg,
			borderColor: color.border,
			borderWidth: 1,
		};
	}).filter(ds => ds.data.some(v => v > 0));
}

function buildTaskCategorySessionDatasets(entries: DailyTokenStats[]) {
	return TASK_CATEGORIES.map((category, idx) => {
		const color = getModelColor(idx);
		return {
			label: category,
			data: entries.map(e => e.taskCategorySessions?.[category] || 0),
			backgroundColor: color.bg,
			borderColor: color.border,
			borderWidth: 1,
		};
	}).filter(ds => ds.data.some(v => v > 0));
}

function buildTaskCategoryCostDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps) {
	return TASK_CATEGORIES.map((category, idx) => {
		const color = getModelColor(idx);
		return {
			label: category,
			data: entries.map(e => deps.calculateEstimatedCost(e.taskCategoryModelUsage?.[category] ?? {}, 'copilot')),
			backgroundColor: color.bg,
			borderColor: color.border,
			borderWidth: 1,
		};
	}).filter(ds => ds.data.some(v => v > 0));
}

/**
 * Aggregates model usage per billing group from a day's editorModelUsage.
 *
 * For Copilot surfaces (VS Code, JetBrains, Visual Studio, …) all models are
 * lumped into "GitHub Copilot" regardless of the underlying model.
 * For every other surface the billing group is the model's vendor
 * (Anthropic, Google, Mistral AI, OpenAI, xAI, …).
 */
export function aggregateEditorModelUsageByBillingGroup(editorModelUsage: { [editor: string]: ModelUsage } | undefined): Record<string, ModelUsage> {
	const result: Record<string, ModelUsage> = {};
	if (!editorModelUsage) { return result; }
	for (const [editor, modelUsage] of Object.entries(editorModelUsage)) {
		for (const [modelId, usage] of Object.entries(modelUsage)) {
			const group = getBillingGroup(editor, modelId);
			if (!Object.hasOwn(result, group) || !result[group]) { result[group] = {}; }
			addModelUsage(result[group], { [modelId]: usage });
		}
	}
	return result;
}

function aggregateBillingGroupModelUsage(entry: DailyTokenStats): Record<string, ModelUsage> {
	return aggregateEditorModelUsageByBillingGroup(entry.editorModelUsage);
}

/**
 * Returns the pricing source for a billing group.
 * "GitHub Copilot" bills through GitHub's AI-Credit system; all others are direct provider rates.
 */
export function getPricingSourceForBillingGroup(group: string): 'provider' | 'copilot' {
	return group === 'GitHub Copilot' ? 'copilot' : 'provider';
}

/**
 * Computes estimated costs grouped by billing provider for a period.
 * `estimatedCostCopilot` is an optional host-provided Copilot-only total, such as exact
 * nano-AIU billing; when supplied it replaces the estimated GitHub Copilot group.
 */
export function computeBillingGroupCosts(
	editorModelUsage: { [editor: string]: ModelUsage } | undefined,
	estimatedCostCopilot: number | undefined,
	calculateCost: ChartDataBuilderDeps['calculateEstimatedCost'],
): Record<string, number> {
	const groupModelUsage = aggregateEditorModelUsageByBillingGroup(editorModelUsage);
	const result: Record<string, number> = {};
	for (const [group, modelUsage] of Object.entries(groupModelUsage)) {
		result[group] = calculateCost(modelUsage, getPricingSourceForBillingGroup(group));
	}
	if (estimatedCostCopilot !== undefined && (estimatedCostCopilot > 0 || result['GitHub Copilot'] !== undefined)) {
		result['GitHub Copilot'] = estimatedCostCopilot;
	}
	return result;
}

/**
 * Computes the estimated cost of one model's usage within a single day/bucket entry,
 * applying the correct pricing source per editor the model was used from.
 * Falls back to Copilot pricing when no per-editor breakdown is available.
 */
function computeModelCostForEntry(entry: DailyTokenStats, model: string, deps: ChartDataBuilderDeps): number {
	const editorModelUsage = entry.editorModelUsage;
	if (!editorModelUsage) {
		const usage = entry.modelUsage[model];
		return usage ? deps.calculateEstimatedCost({ [model]: usage }, 'copilot') : 0;
	}
	let total = 0;
	for (const [editor, modelUsage] of Object.entries(editorModelUsage)) {
		const usage = modelUsage[model];
		if (usage) { total += deps.calculateEstimatedCost({ [model]: usage }, getPricingSourceForEditor(editor)); }
	}
	return total;
}

/**
 * Builds cost datasets split by model (or model family) — one dataset per top series
 * (by total cost), with a combined "Other" dataset for the remainder.
 * Each model's usage is priced using the correct pricing source per editor it was used from
 * (e.g. the same Claude model costs differently via GitHub Copilot vs. a direct API surface).
 */
function buildModelCostDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps, grouping: ModelGrouping = 'model') {
	return buildGroupedModelDatasets(entries, grouping, deps, (e, models) => models.reduce((sum, m) => sum + computeModelCostForEntry(e, m, deps), 0));
}

/** Aggregates per-editor-model token counts up to billing provider groups. */
function aggregateBillingGroupTokens(entry: DailyTokenStats): Record<string, number> {
	const result: Record<string, number> = {};
	const editorModelUsage = entry.editorModelUsage;
	if (!editorModelUsage) { return result; }
	for (const [editor, modelUsage] of Object.entries(editorModelUsage)) {
		for (const [modelId, usage] of Object.entries(modelUsage)) {
			const group = getBillingGroup(editor, modelId);
			result[group] = (result[group] ?? 0) + usage.inputTokens + usage.outputTokens;
		}
	}
	return result;
}

/** Builds token datasets split by billing/hosting provider. */
function buildProviderTokensDatasets(entries: DailyTokenStats[]) {
	const allGroups = new Set<string>();
	entries.forEach(e => Object.keys(aggregateBillingGroupTokens(e)).forEach(g => allGroups.add(g)));
	const groupTotals = new Map<string, number>();
	for (const group of allGroups) {
		const total = entries.reduce((sum, e) => sum + (aggregateBillingGroupTokens(e)[group] ?? 0), 0);
		groupTotals.set(group, total);
	}
	const sortedGroups = Array.from(allGroups).sort((a, b) => (groupTotals.get(b) || 0) - (groupTotals.get(a) || 0));
	return sortedGroups.map((group, idx) => {
		const color = getModelColor(idx);
		return { label: group, data: entries.map(e => aggregateBillingGroupTokens(e)[group] ?? 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
}

/**
 * Builds cost datasets split by billing/hosting provider.
 * One dataset per billing group (e.g. "GitHub Copilot", "Anthropic", "Google", …),
 * using the correct pricing source for each group.
 */
function buildBillingGroupCostDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps) {
	const allGroups = new Set<string>();
	entries.forEach(e => { Object.keys(aggregateBillingGroupModelUsage(e)).forEach(g => allGroups.add(g)); });
	const groupTotals = new Map<string, number>();
	for (const group of allGroups) {
		const total = entries.reduce((sum, e) => {
			const grouped = aggregateBillingGroupModelUsage(e);
			return sum + deps.calculateEstimatedCost(grouped[group] ?? {}, getPricingSourceForBillingGroup(group));
		}, 0);
		groupTotals.set(group, total);
	}

	const sortedGroups = Array.from(allGroups).sort((a, b) => (groupTotals.get(b) || 0) - (groupTotals.get(a) || 0));
	return sortedGroups.map((group, idx) => {
		const color = getModelColor(idx);
		return {
			label: group,
			data: entries.map(e => {
				const grouped = aggregateBillingGroupModelUsage(e);
				return deps.calculateEstimatedCost(grouped[group] ?? {}, getPricingSourceForBillingGroup(group));
			}),
			backgroundColor: color.bg,
			borderColor: color.border,
			borderWidth: 1,
		};
	});
}

/** Lines added plus lines removed; missing counts are zero. */
function locOf(usage: { linesAdded?: number; linesRemoved?: number } | undefined): number {
	return (usage?.linesAdded ?? 0) + (usage?.linesRemoved ?? 0);
}

/** The editors that report lines changed on at least one entry (lines present, even as 0). */
function editorsMeasuringLoc(entries: DailyTokenStats[]): Set<string> {
	const measured = new Set<string>();
	for (const e of entries) {
		for (const [editor, usage] of Object.entries(e.editorUsage)) {
			if (usage.linesAdded !== undefined || usage.linesRemoved !== undefined) { measured.add(editor); }
		}
	}
	return measured;
}

/** Splits the editors seen in `stats` into those that measure lines changed and those that cannot. */
export function summarizeChartLocCoverage(stats: DailyTokenStats[]): { measured: string[]; unmeasured: string[] } {
	const measured = editorsMeasuringLoc(stats);
	const seen = new Set<string>();
	stats.forEach(e => Object.keys(e.editorUsage).forEach(editor => { if (editor !== 'Unknown') { seen.add(editor); } }));
	return { measured: [...measured].sort(), unmeasured: [...seen].filter(editor => !measured.has(editor)).sort() };
}

/** Per-editor token and lines-of-code datasets, one series per editor seen in any period. */
function buildEditorDatasets(entries: DailyTokenStats[]) {
	const allEditors = new Set<string>();
	entries.forEach(e => Object.keys(e.editorUsage).forEach(ed => allEditors.add(ed)));
	const editors = Array.from(allEditors);
	const editorDatasets = editors.map((editor, idx) => {
		const color = getModelColor(idx);
		return { label: editor, data: entries.map(e => e.editorUsage[editor]?.tokens || 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
	// Only editors that measure lines get an Output series: an editor that cannot detect edits is
	// "not measured" and must not appear as a row of zero bars.
	const measuredEditors = editorsMeasuringLoc(entries);
	const locEditorDatasets = editors.flatMap((editor, idx) => {
		if (!measuredEditors.has(editor)) { return []; }
		const color = getModelColor(idx);
		return [{ label: editor, data: entries.map(e => locOf(e.editorUsage[editor])), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 }];
	});
	return { editorDatasets, locEditorDatasets };
}

/** Per-repository token and lines-of-code datasets; the "Unknown" repository is never charted. */
function buildRepositoryDatasets(entries: DailyTokenStats[], deps: ChartDataBuilderDeps) {
	const allRepos = new Set<string>();
	entries.forEach(e => Object.keys(e.repositoryUsage).filter(r => r !== 'Unknown').forEach(r => allRepos.add(r)));
	const repos = Array.from(allRepos);
	const repositoryDatasets = repos.map((repo, idx) => {
		const color = getModelColor(idx);
		return { label: deps.getRepoDisplayName(repo), fullRepo: repo, data: entries.map(e => e.repositoryUsage[repo]?.tokens || 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
	const locRepositoryDatasets = repos.map((repo, idx) => {
		const color = getModelColor(idx);
		return { label: deps.getRepoDisplayName(repo), fullRepo: repo, data: entries.map(e => locOf(e.repositoryUsage[repo])), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
	return { repositoryDatasets, locRepositoryDatasets };
}

/** Per-language lines-of-code datasets. */
function buildLanguageDatasets(entries: DailyTokenStats[]) {
	const allLanguages = new Set<string>();
	entries.forEach(e => { if (e.languageUsage) { Object.keys(e.languageUsage).forEach(l => allLanguages.add(l)); } });
	return Array.from(allLanguages).map((lang, idx) => {
		const color = getModelColor(idx);
		return { label: lang, data: entries.map(e => locOf(e.languageUsage?.[lang])), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
}

/** Per-task-category token datasets from the precomputed `taskCategoryUsage`. */
function buildTaskCategoryDatasets(entries: DailyTokenStats[]) {
	const allTaskCategories = new Set<string>();
	entries.forEach(e => Object.keys(e.taskCategoryUsage ?? {}).forEach(tc => allTaskCategories.add(tc)));
	return Array.from(allTaskCategories).map((category, idx) => {
		const color = getModelColor(idx);
		return { label: category, data: entries.map(e => e.taskCategoryUsage?.[category]?.tokens || 0), backgroundColor: color.bg, borderColor: color.border, borderWidth: 1 };
	});
}

/** Lines-of-code series per period, plus the totals and per-period average. */
function buildLocSeries(entries: DailyTokenStats[]) {
	// null (not 0) for a bar whose editors could not measure lines.
	const measured = (e: DailyTokenStats): boolean => e.linesAdded !== undefined || e.linesRemoved !== undefined;
	const locData = entries.map(e => measured(e) ? locOf(e) : null);
	const linesAddedData = entries.map(e => measured(e) ? e.linesAdded ?? 0 : null);
	const linesRemovedData = entries.map(e => measured(e) ? e.linesRemoved ?? 0 : null);
	const totalLinesAdded = entries.reduce((s, e) => s + (e.linesAdded ?? 0), 0);
	const totalLinesRemoved = entries.reduce((s, e) => s + (e.linesRemoved ?? 0), 0);
	const totalLoc = totalLinesAdded + totalLinesRemoved;
	const measuredCount = entries.filter(measured).length;
	const avgLocPerPeriod = measuredCount > 0 ? totalLoc / measuredCount : 0;
	return { locData, linesAddedData, linesRemovedData, totalLinesAdded, totalLinesRemoved, avgLocPerPeriod };
}

function buildPeriodData(buckets: BucketEntry[], deps: ChartDataBuilderDeps) {
	const entries = buckets.map(b => b.stats);
	const labels = buckets.map(b => b.label);
	const periodKeys = buckets.map(b => b.key);
	const tokensData = entries.map(e => e.tokens);
	// A bar spanning several days counts a session once, not once per day.
	const sessionsData = entries.map(e => (e.sessionIds?.length ? e.sessionIds.length : e.sessions));
	const sessionIdsData = entries.some(e => e.sessionIds?.length) ? entries.map(e => e.sessionIds ?? []) : undefined;
	const modelDatasets = buildModelDatasets(entries, deps);
	const { editorDatasets, locEditorDatasets } = buildEditorDatasets(entries);
	const { repositoryDatasets, locRepositoryDatasets } = buildRepositoryDatasets(entries, deps);
	const totalTokens = tokensData.reduce((a, b) => a + b, 0);
	const totalSessions = countDistinctSessions(entries);
	const periodCount = buckets.length;
	const costData = entries.map(e => deps.calculateEstimatedCost(e.modelUsage, 'copilot'));
	const totalCost = costData.reduce((a, b) => a + b, 0);
	const { locData, linesAddedData, linesRemovedData, totalLinesAdded, totalLinesRemoved, avgLocPerPeriod } = buildLocSeries(entries);
	const languageDatasets = buildLanguageDatasets(entries);
	const editorCostDatasets = buildEditorCostDatasets(entries, deps);
	const billingGroupCostDatasets = buildBillingGroupCostDatasets(entries, deps);
	const modelCostDatasets = buildModelCostDatasets(entries, deps);
	const modelSessionsDatasets = buildModelSessionsDatasets(entries, deps);
	const modelFamilyDatasets = buildModelDatasets(entries, deps, 'family');
	const modelFamilyCostDatasets = buildModelCostDatasets(entries, deps, 'family');
	const modelFamilySessionsDatasets = buildModelSessionsDatasets(entries, deps, 'family');
	const editorSessionsDatasets = buildEditorSessionsDatasets(entries);
	const providerSessionsDatasets = buildProviderSessionsDatasets(entries);
	const providerTokensDatasets = buildProviderTokensDatasets(entries);
	const taskCategoryTokenDatasets = buildTaskCategoryTokenDatasets(entries);
	const taskCategorySessionDatasets = buildTaskCategorySessionDatasets(entries);
	const taskCategoryCostDatasets = buildTaskCategoryCostDatasets(entries, deps);
	const taskCategoryDatasets = buildTaskCategoryDatasets(entries);
	return {
		labels,
		periodKeys,
		tokensData,
		sessionsData,
		...(sessionIdsData ? { sessionIdsData } : {}),
		modelDatasets,
		editorDatasets,
		repositoryDatasets,
		periodCount,
		totalTokens,
		totalSessions,
		avgPerPeriod: periodCount > 0 ? Math.round(totalTokens / periodCount) : 0,
		costData,
		totalCost,
		avgCostPerPeriod: periodCount > 0 ? totalCost / periodCount : 0,
		locData,
		linesAddedData,
		linesRemovedData,
		languageDatasets,
		locEditorDatasets,
		locRepositoryDatasets,
		totalLinesAdded,
		totalLinesRemoved,
		avgLocPerPeriod,
		editorCostDatasets,
		billingGroupCostDatasets,
		modelCostDatasets,
		modelSessionsDatasets,
		modelFamilyDatasets,
		modelFamilyCostDatasets,
		modelFamilySessionsDatasets,
		editorSessionsDatasets,
		providerSessionsDatasets,
		providerTokensDatasets,
		taskCategoryDatasets,
		taskCategoryTokenDatasets,
		taskCategorySessionDatasets,
		taskCategoryCostDatasets,
	};
};

function computeSummaryTotals(dailyBuckets: BucketEntry[], deps: ChartDataBuilderDeps) {
	const editorTotalsMap: Record<string, number> = {};
	dailyBuckets.forEach(b => {
		Object.entries(b.stats.editorUsage).forEach(([editor, usage]) => {
			if (isUnsafeObjectKey(editor)) { return; }
			editorTotalsMap[editor] = ((Object.hasOwn(editorTotalsMap, editor) && editorTotalsMap[editor]) || 0) + usage.tokens;
		});
	});
	const repositoryTotalsMap: Record<string, number> = {};
	dailyBuckets.forEach(b => {
		Object.entries(b.stats.repositoryUsage).filter(([repo]) => repo !== 'Unknown').forEach(([repo, usage]) => {
			const displayName = deps.getRepoDisplayName(repo);
			// A display name is derived from the repository string (e.g. "host:__proto__").
			if (isUnsafeObjectKey(displayName)) { return; }
			repositoryTotalsMap[displayName] = ((Object.hasOwn(repositoryTotalsMap, displayName) && repositoryTotalsMap[displayName]) || 0) + usage.tokens;
		});
	});
	return { editorTotalsMap, repositoryTotalsMap };
}

/**
 * Aggregate daily token stats into the chart payload used by the chart webview.
 * Produces daily, weekly, and monthly period data covering at least the recent default
 * window (30 days / 6 weeks / 12 months) and extending back to the earliest available
 * session so the "All time" time-window option can display the full history.
 */
export function buildChartData(fullDailyStats: DailyTokenStats[], deps: ChartDataBuilderDeps): ChartDataPayload {
	const now = deps.now ?? new Date();
	const dailyBuckets = buildDailyBuckets(fullDailyStats, now);
	const weeklyBuckets = buildWeeklyBuckets(fullDailyStats, now);
	const monthlyBuckets = buildMonthlyBuckets(fullDailyStats, now);
	const dailyPeriod = buildPeriodData(dailyBuckets, deps);
	const weeklyPeriod = buildPeriodData(weeklyBuckets, deps);
	const monthlyPeriod = buildPeriodData(monthlyBuckets, deps);
	const { editorTotalsMap, repositoryTotalsMap } = computeSummaryTotals(dailyBuckets, deps);
	const hasLocData = dailyBuckets.some(b => (b.stats.linesAdded ?? 0) + (b.stats.linesRemoved ?? 0) > 0)
		|| fullDailyStats.some(d => (d.linesAdded ?? 0) + (d.linesRemoved ?? 0) > 0);
	const locCoverage = summarizeChartLocCoverage(fullDailyStats);
	return {
		labels: dailyPeriod.labels,
		tokensData: dailyPeriod.tokensData,
		sessionsData: dailyPeriod.sessionsData,
		modelDatasets: dailyPeriod.modelDatasets,
		modelFamilyDatasets: dailyPeriod.modelFamilyDatasets,
		editorDatasets: dailyPeriod.editorDatasets,
		repositoryDatasets: dailyPeriod.repositoryDatasets,
		taskCategoryDatasets: dailyPeriod.taskCategoryDatasets,
		editorTotalsMap,
		repositoryTotalsMap,
		dailyCount: dailyPeriod.periodCount,
		totalTokens: dailyPeriod.totalTokens,
		avgTokensPerDay: dailyPeriod.avgPerPeriod,
		totalSessions: dailyPeriod.totalSessions,
		lastUpdated: now.toISOString(),
		backendConfigured: deps.backendConfigured,
		compactNumbers: deps.compactNumbers,
		periods: {
			day: dailyPeriod,
			week: weeklyPeriod,
			month: monthlyPeriod,
		},
		hasLocData,
		locCoverage,
	};
}
