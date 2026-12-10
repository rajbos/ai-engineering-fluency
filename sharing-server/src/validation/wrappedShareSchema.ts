/**
 * Validation for POST /api/wrapped-shares: the public projection of a Wrapped review.
 *
 * What is stored is rebuilt here field by field from an allowlist, never the request body, so
 * nothing outside this shape can reach the anonymous page. The shape deliberately has no
 * place for a name, login, repository, workspace, machine, MCP server or cost.
 */
import { MAX_WRAPPED_IMAGE_BYTES, MAX_WRAPPED_IMAGE_HEIGHT, MAX_WRAPPED_IMAGE_WIDTH } from '../config.js';

export const WRAPPED_PERIOD_IDS = ['year', 'last90', 'last30'] as const;
export const WRAPPED_ARCHETYPES = ['delegator', 'terminalNative', 'toolsmith', 'contextCurator', 'conversationalist', 'pairProgrammer'] as const;
export const WRAPPED_CHRONOTYPES = ['earlyBird', 'daytime', 'evening', 'nightOwl'] as const;
export const WRAPPED_FLUENCY_CATEGORIES = ['promptEngineering', 'contextEngineering', 'agentic', 'toolUsage', 'customization', 'workflowIntegration'] as const;

export interface WrappedShareRanked {
	name: string;
	/** Share of the period total, 0-1. */
	share: number;
}

export interface WrappedSharePayload {
	version: 1;
	period: { id: typeof WRAPPED_PERIOD_IDS[number]; year?: number; startDay: string; endDay: string };
	totals: { tokens: number; sessions: number; interactions: number; activeDays: number; streakDays: number };
	weeklyTokens: number[];
	models: WrappedShareRanked[];
	tools: WrappedShareRanked[];
	archetype: typeof WRAPPED_ARCHETYPES[number] | null;
	chronotype: typeof WRAPPED_CHRONOTYPES[number] | null;
	/** Busiest local hour 0-23, or -1 when unknown. */
	peakHour: number;
	fluency: {
		quarters: Array<{ quarter: number; overall: number; stages: number[] }>;
		growth: { category: typeof WRAPPED_FLUENCY_CATEGORIES[number]; from: number; to: number } | null;
	} | null;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Model and tool display names: letters, digits and a little punctuation. No markup, no control characters. */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._:()/+#@-]{0,79}$/u;
const MAX_TOKENS = 1e15;
const MAX_COUNT = 1e9;
const MAX_WEEKS = 54;
const MAX_RANKED = 3;
const PNG_PREFIX = 'data:image/png;base64,';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
const isStage = (value: unknown): value is number => isCount(value, 4) && value >= 1;

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
	const extra = Object.keys(value).find(key => !allowed.includes(key));
	return extra === undefined ? null : `Unknown field "${extra}" in ${where}.`;
}

function readPeriod(raw: unknown): Validated<WrappedSharePayload['period']> {
	if (!isRecord(raw)) { return fail('"period" must be an object.'); }
	const extra = onlyKeys(raw, ['id', 'year', 'startDay', 'endDay'], '"period"');
	if (extra) { return fail(extra); }
	const id = WRAPPED_PERIOD_IDS.find(candidate => candidate === raw.id);
	if (!id) { return fail('"period.id" must be "year", "last90" or "last30".'); }
	if (typeof raw.startDay !== 'string' || !DAY_RE.test(raw.startDay) || typeof raw.endDay !== 'string' || !DAY_RE.test(raw.endDay) || raw.startDay > raw.endDay) {
		return fail('"period.startDay" and "period.endDay" must be YYYY-MM-DD days in order.');
	}
	if (id !== 'year') {
		return raw.year === undefined ? { ok: true, value: { id, startDay: raw.startDay, endDay: raw.endDay } } : fail('"period.year" is only valid for the year period.');
	}
	if (!isCount(raw.year, 2200) || raw.year < 2020) { return fail('"period.year" must be a year from 2020 on.'); }
	return { ok: true, value: { id, year: raw.year, startDay: raw.startDay, endDay: raw.endDay } };
}

function readTotals(raw: unknown): Validated<WrappedSharePayload['totals']> {
	if (!isRecord(raw)) { return fail('"totals" must be an object.'); }
	const extra = onlyKeys(raw, ['tokens', 'sessions', 'interactions', 'activeDays', 'streakDays'], '"totals"');
	if (extra) { return fail(extra); }
	const { tokens, sessions, interactions, activeDays, streakDays } = raw;
	if (!isCount(tokens, MAX_TOKENS)) { return fail('"totals.tokens" must be a non-negative integer.'); }
	if (!isCount(sessions, MAX_COUNT) || !isCount(interactions, MAX_COUNT)) { return fail('"totals.sessions" and "totals.interactions" must be non-negative integers.'); }
	if (!isCount(activeDays, 366) || !isCount(streakDays, 366)) { return fail('"totals.activeDays" and "totals.streakDays" must be between 0 and 366.'); }
	return { ok: true, value: { tokens, sessions, interactions, activeDays, streakDays } };
}

function readRanked(raw: unknown, field: string): Validated<WrappedShareRanked[]> {
	if (!Array.isArray(raw) || raw.length > MAX_RANKED) { return fail(`"${field}" must be an array of at most ${MAX_RANKED} items.`); }
	const items: WrappedShareRanked[] = [];
	for (const item of raw) {
		if (!isRecord(item) || onlyKeys(item, ['name', 'share'], field)) { return fail(`"${field}" items must be { name, share }.`); }
		if (typeof item.name !== 'string' || !NAME_RE.test(item.name)) { return fail(`"${field}" names must be 1-80 letters, digits or . _ : ( ) / + # @ - characters.`); }
		if (typeof item.share !== 'number' || !(item.share >= 0 && item.share <= 1)) { return fail(`"${field}" shares must be between 0 and 1.`); }
		items.push({ name: item.name, share: item.share });
	}
	return { ok: true, value: items };
}

function readFluency(raw: unknown): Validated<WrappedSharePayload['fluency']> {
	if (raw === null || raw === undefined) { return { ok: true, value: null }; }
	if (!isRecord(raw) || onlyKeys(raw, ['quarters', 'growth'], '"fluency"')) { return fail('"fluency" must be { quarters, growth } or null.'); }
	if (!Array.isArray(raw.quarters) || raw.quarters.length < 1 || raw.quarters.length > 4) { return fail('"fluency.quarters" must hold 1 to 4 quarters.'); }
	const quarters: NonNullable<WrappedSharePayload['fluency']>['quarters'] = [];
	for (const quarter of raw.quarters) {
		if (!isRecord(quarter) || onlyKeys(quarter, ['quarter', 'overall', 'stages'], '"fluency.quarters"')) { return fail('"fluency.quarters" items must be { quarter, overall, stages }.'); }
		const previous = quarters.at(-1)?.quarter ?? 0;
		if (!isStage(quarter.quarter) || quarter.quarter <= previous) { return fail('"fluency.quarters" must be quarters 1-4 in ascending order.'); }
		if (!isStage(quarter.overall)) { return fail('"fluency" stages must be integers from 1 to 4.'); }
		if (!Array.isArray(quarter.stages) || quarter.stages.length !== WRAPPED_FLUENCY_CATEGORIES.length || !quarter.stages.every(isStage)) {
			return fail(`"fluency.quarters[].stages" must hold ${WRAPPED_FLUENCY_CATEGORIES.length} stages from 1 to 4.`);
		}
		quarters.push({ quarter: quarter.quarter, overall: quarter.overall, stages: [...quarter.stages] as number[] });
	}
	if (raw.growth === null || raw.growth === undefined) { return { ok: true, value: { quarters, growth: null } }; }
	const growth = raw.growth;
	if (!isRecord(growth) || onlyKeys(growth, ['category', 'from', 'to'], '"fluency.growth"')) { return fail('"fluency.growth" must be { category, from, to } or null.'); }
	const category = WRAPPED_FLUENCY_CATEGORIES.find(candidate => candidate === growth.category);
	if (!category || !isStage(growth.from) || !isStage(growth.to) || growth.to <= growth.from) { return fail('"fluency.growth" must name a category and a stage increase.'); }
	return { ok: true, value: { quarters, growth: { category, from: growth.from, to: growth.to } } };
}

function readWeeks(raw: unknown): Validated<number[]> {
	if (!Array.isArray(raw) || raw.length > MAX_WEEKS || !raw.every(week => isCount(week, MAX_TOKENS))) {
		return fail(`"weeklyTokens" must be at most ${MAX_WEEKS} non-negative integers.`);
	}
	return { ok: true, value: [...raw] as number[] };
}

function readLabels(raw: Record<string, unknown>): Validated<Pick<WrappedSharePayload, 'archetype' | 'chronotype' | 'peakHour'>> {
	const archetype = raw.archetype === null ? null : WRAPPED_ARCHETYPES.find(candidate => candidate === raw.archetype);
	if (archetype === undefined) { return fail('"archetype" must be a known archetype id or null.'); }
	const chronotype = raw.chronotype === null ? null : WRAPPED_CHRONOTYPES.find(candidate => candidate === raw.chronotype);
	if (chronotype === undefined) { return fail('"chronotype" must be a known chronotype id or null.'); }
	if (typeof raw.peakHour !== 'number' || !Number.isInteger(raw.peakHour) || raw.peakHour < -1 || raw.peakHour > 23) { return fail('"peakHour" must be an hour 0-23, or -1.'); }
	return { ok: true, value: { archetype, chronotype, peakHour: raw.peakHour } };
}

/** Validates the share payload and returns a copy holding only the allowlisted fields. */
export function validateWrappedSharePayload(raw: unknown): Validated<WrappedSharePayload> {
	if (!isRecord(raw)) { return fail('"payload" must be an object.'); }
	const extra = onlyKeys(raw, ['version', 'period', 'totals', 'weeklyTokens', 'models', 'tools', 'archetype', 'chronotype', 'peakHour', 'fluency'], '"payload"');
	if (extra) { return fail(extra); }
	if (raw.version !== 1) { return fail('"payload.version" must be 1.'); }
	const period = readPeriod(raw.period);
	if (!period.ok) { return period; }
	const totals = readTotals(raw.totals);
	if (!totals.ok) { return totals; }
	const weeklyTokens = readWeeks(raw.weeklyTokens);
	if (!weeklyTokens.ok) { return weeklyTokens; }
	const models = readRanked(raw.models, 'models');
	if (!models.ok) { return models; }
	const tools = readRanked(raw.tools, 'tools');
	if (!tools.ok) { return tools; }
	const labels = readLabels(raw);
	if (!labels.ok) { return labels; }
	const fluency = readFluency(raw.fluency);
	if (!fluency.ok) { return fluency; }
	return {
		ok: true,
		value: { version: 1, period: period.value, totals: totals.value, weeklyTokens: weeklyTokens.value, models: models.value, tools: tools.value, ...labels.value, fluency: fluency.value },
	};
}

/**
 * Decodes the summary image: a PNG data URL within the size and pixel limits. Only the
 * container is checked (signature, IHDR chunk, dimensions); the pixels are whatever the
 * authenticated uploader drew, which is why publishing needs a signed-in member.
 */
export function decodeWrappedImage(raw: unknown): Validated<Buffer | null> {
	if (raw === null || raw === undefined) { return { ok: true, value: null }; }
	if (typeof raw !== 'string' || !raw.startsWith(PNG_PREFIX)) { return fail('"image" must be a PNG data URL.'); }
	const base64 = raw.slice(PNG_PREFIX.length);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) { return fail('"image" is not valid base64.'); }
	const bytes = Buffer.from(base64, 'base64');
	if (bytes.length > MAX_WRAPPED_IMAGE_BYTES) { return fail(`"image" too large (max ${MAX_WRAPPED_IMAGE_BYTES} bytes).`); }
	const isPng = bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) && bytes.subarray(12, 16).toString('latin1') === 'IHDR';
	if (!isPng) { return fail('"image" is not a PNG.'); }
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	if (width < 1 || height < 1 || width > MAX_WRAPPED_IMAGE_WIDTH || height > MAX_WRAPPED_IMAGE_HEIGHT) {
		return fail(`"image" must be at most ${MAX_WRAPPED_IMAGE_WIDTH} x ${MAX_WRAPPED_IMAGE_HEIGHT} pixels.`);
	}
	return { ok: true, value: bytes };
}

/** The storage key of a share's period: one share per member per period. */
export function wrappedPeriodKey(period: WrappedSharePayload['period']): string {
	return period.id === 'year' ? `year-${period.year}` : period.id;
}
