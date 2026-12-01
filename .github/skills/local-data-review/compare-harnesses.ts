// Cross-harness comparison report from the Efficiency view's payload
// (EfficiencyViewData). Every table comes from the shared functions the
// Efficiency view's Compare and Models tabs call, so the report and the
// product cannot disagree:
//
//   - per editor and per kind of harness: compareHarnesses()
//   - same model, different harness:      compareModelAcrossHarnesses()
//
// What this file adds is only what the shared code does not expose: picking
// which (model, harness, harness) pairs to compare, the top skill names per
// harness, and the Markdown rendering. It must not compute an indicator of its
// own; a wrong number here is a wrong number in the product.
//
// Output holds numbers plus editor, model and skill names. No prompts, titles,
// paths or repository names (the payload fields read carry none).
//
// Bundled with esbuild and run by local-review.js (and by the tests); not meant
// to be run directly as TypeScript.
import {
	compareHarnesses,
	compareModelAcrossHarnesses,
	listComparableModels,
	listModelHarnesses,
	resolveModelCompareWindow,
	selectModelDaysForEditor,
	UNFILTERED_MODEL_SESSIONS,
	type DeltaUnit,
	type EfficiencySessionInput,
	type EfficiencyViewData,
	type HarnessComparison,
	type HarnessRow,
	type ModelComparison,
	type ModelCompareWindow,
	type ModelCompareWindowId,
	type ModelDailyInput,
} from '../../../src/efficiencyAnalysis';

export const WINDOW_IDS: readonly ModelCompareWindowId[] = ['last30', 'prev30', 'last90', 'thisMonth', 'lastMonth'];

/** A model needs this many tokens in a harness to appear in the same-model section. */
export const MIN_MODEL_TOKENS = 1_000_000;
/** Same-model comparisons shown, most expensive model first. */
const MAX_SAME_MODEL = 10;

export interface SameModelComparison {
	model: string;
	displayName: string;
	/** The harness that used the model most (by tokens): side A of every comparison. */
	baseline: string;
	/** One comparison per other harness that used the model above the token floor: side B. */
	others: { editor: string; comparison: ModelComparison }[];
}

export interface TopSkills {
	editor: string;
	skills: { name: string; calls: number }[];
}

export interface LocalComparison {
	generatedAt: string;
	window: ModelCompareWindow;
	behaviorWindowDays: number | null;
	editors: HarnessComparison;
	kinds: HarnessComparison;
	/** Editors whose sessions record lines changed in this window, and those that do not: from the data, not a fixed list. */
	linesMeasuredBy: string[];
	linesNotMeasuredBy: string[];
	sameModel: SameModelComparison[];
	topSkills: TopSkills[];
}

/** The payload's own clock, the way the Efficiency view resolves windows; the wall clock if it has none. */
export function payloadNow(efficiency: EfficiencyViewData & { lastUpdated?: string }): Date {
	const parsed = new Date(efficiency.lastUpdated ?? '');
	return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function inWindow(days: ModelDailyInput[], window: ModelCompareWindow): ModelDailyInput[] {
	return days.filter(d => d.date >= window.startKey && d.date <= window.endKey);
}

/** Every model used in two or more harnesses above the token floor, each other harness compared with the heaviest one. */
function sameModelComparisons(days: ModelDailyInput[], window: ModelCompareWindow): SameModelComparison[] {
	const windowDays = inWindow(days, window);
	const usage = new Map<string, { displayName: string; cost: number; editors: { editor: string; tokens: number }[] }>();
	for (const editor of listModelHarnesses(windowDays)) {
		for (const m of listComparableModels(selectModelDaysForEditor(windowDays, editor))) {
			if (m.tokens < MIN_MODEL_TOKENS) { continue; }
			const entry = usage.get(m.model) ?? { displayName: m.displayName, cost: 0, editors: [] };
			entry.cost += m.cost;
			entry.editors.push({ editor, tokens: m.tokens });
			usage.set(m.model, entry);
		}
	}
	const result: (SameModelComparison & { cost: number })[] = [];
	for (const [model, entry] of usage) {
		if (entry.editors.length < 2) { continue; }
		const [baseline, ...rest] = entry.editors.sort((a, b) => b.tokens - a.tokens || a.editor.localeCompare(b.editor));
		const others = rest
			.map(o => ({ editor: o.editor, comparison: compareModelAcrossHarnesses(days, model, baseline.editor, o.editor, window, UNFILTERED_MODEL_SESSIONS) }))
			.filter((o): o is { editor: string; comparison: ModelComparison } => o.comparison !== null);
		if (others.length > 0) { result.push({ model, displayName: entry.displayName, baseline: baseline.editor, others, cost: entry.cost }); }
	}
	return result.sort((a, b) => b.cost - a.cost).slice(0, MAX_SAME_MODEL).map(({ cost: _cost, ...rest }) => rest);
}

/** The most-called skill names per harness in the window: the shared skill stats carry counts, not names. */
function topSkillsPerEditor(sessions: EfficiencySessionInput[], window: ModelCompareWindow): TopSkills[] {
	const perEditor = new Map<string, Map<string, number>>();
	for (const s of sessions) {
		if (!s.editor || s.dayKey < window.startKey || s.dayKey > window.endKey) { continue; }
		const skills = perEditor.get(s.editor) ?? new Map<string, number>();
		for (const [name, n] of Object.entries(s.skillCalls ?? {})) {
			if (n > 0) { skills.set(name, (skills.get(name) ?? 0) + n); }
		}
		perEditor.set(s.editor, skills);
	}
	return [...perEditor]
		.filter(([, skills]) => skills.size > 0)
		.map(([editor, skills]) => ({
			editor,
			skills: [...skills].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([name, calls]) => ({ name, calls })),
		}))
		.sort((a, b) => a.editor.localeCompare(b.editor));
}

export function buildComparison(efficiency: EfficiencyViewData, options: { window: ModelCompareWindowId; now: Date }): LocalComparison {
	const days = efficiency.modelDaily ?? [];
	const sessions = efficiency.sessionSamples ?? [];
	const behaviorWindowDays = efficiency.behaviorWindowDays;
	const editors = compareHarnesses(days, sessions, { scope: 'editor', window: options.window }, options.now, behaviorWindowDays);
	const kinds = compareHarnesses(days, sessions, { scope: 'kind', window: options.window }, options.now, behaviorWindowDays);
	return {
		generatedAt: new Date().toISOString(),
		window: editors.window,
		behaviorWindowDays: behaviorWindowDays ?? null,
		editors,
		kinds,
		linesMeasuredBy: [...new Set(editors.rows.flatMap(r => r.linesMeasuredBy))].sort(),
		linesNotMeasuredBy: [...new Set(editors.rows.flatMap(r => r.linesNotMeasuredBy))].sort(),
		sameModel: sameModelComparisons(days, editors.window),
		topSkills: topSkillsPerEditor(sessions, editors.window),
	};
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const num = (value: number | null | undefined, digits = 0): string =>
	value === null || value === undefined || !Number.isFinite(value) ? '—' : value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const usd = (value: number | null | undefined, digits = 2): string => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `$${num(value, digits)}`);
const pct = (value: number | null | undefined): string => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `${num(value * 100, 0)}%`);
/** A name as one Markdown table cell. */
const cellText = (text: string): string => text.replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

function costPer1kLinesCell(row: HarnessRow): string {
	if (row.costPer1kLinesGap === 'not-measured') { return 'not measured'; }
	if (row.costPer1kLinesGap === 'no-lines') { return 'no lines changed'; }
	return usd(row.costPer1kLines);
}

/** Why a row's figures should be read with care: the shared row's own sample and contract flags. */
export function rowFlags(row: HarnessRow): string[] {
	const out: string[] = [];
	if (!row.turnSampleSufficient) { out.push('few turns'); }
	if (!row.editSampleSufficient) { out.push('few edit turns'); }
	if (row.tokensWithoutTurns) { out.push('tokens but no turns'); }
	if (row.cacheContractViolated) { out.push('cached > input'); }
	if (row.linesNotMeasuredBy.length > 0 && row.linesMeasuredBy.length > 0) { out.push(`lines not measured by ${row.linesNotMeasuredBy.join(', ')}`); }
	return out;
}

const HARNESS_HEADER = '| Sessions | Turns | Cost | $/turn | Lines | $/1K lines | $/one-shot edit | One-shot | Retries/edit turn | Fresh input/turn | Cache read | Tools/turn | Tool failures | Skill sessions | Skill calls/100 turns | Flags |';
const HARNESS_RULE = '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';

function harnessCells(row: HarnessRow): string {
	return [
		num(row.sessions), num(row.turns), usd(row.cost), usd(row.costPerTurn, 3),
		row.linesChanged === null ? 'not measured' : num(row.linesChanged), costPer1kLinesCell(row),
		usd(row.costPerOneShotEdit), pct(row.oneShotRate), num(row.retriesPerEditTurn, 2), num(row.freshInputPerTurn),
		pct(row.cacheReadShare), num(row.toolCallsPerTurn, 1), row.toolVerdicts === 0 ? 'not measured' : pct(row.toolFailureRate),
		pct(row.skills?.skillSessionShare), num(row.skills?.skillCallsPer100Turns, 1), cellText(rowFlags(row).join(', ')),
	].join(' | ');
}

function formatValue(value: number | null, unit: DeltaUnit): string {
	switch (unit) {
		case 'currency': return usd(value, 3);
		case 'percent': return value === null ? '—' : `${num(value, 1)}%`;
		case 'ratio': return pct(value);
		case 'seconds': return value === null ? '—' : `${num(value, 1)} s`;
		case 'minutes': return value === null ? '—' : `${num(value, 1)} min`;
		case 'tokensPerSecond': return value === null ? '—' : `${num(value, 1)} tok/s`;
		default: return num(value);
	}
}

function linesSentence(c: LocalComparison): string {
	if (c.linesMeasuredBy.length === 0) {
		return '- No harness in this window records lines changed, so **$/1K lines** is "not measured" everywhere (not zero).';
	}
	const notMeasured = c.linesNotMeasuredBy.length > 0 ? ` Not measured in this window: ${c.linesNotMeasuredBy.join(', ')}.` : '';
	return `- Lines changed are recorded in this window by ${c.linesMeasuredBy.join(', ')}.${notMeasured} "not measured" is a gap, not zero output; a kind row divides only its measuring editors' cost by their lines.`;
}

export function renderComparisonMarkdown(c: LocalComparison): string {
	const lines = [
		'# Harness comparison',
		'',
		`${c.window.label} (${c.window.rangeLabel}), from the Efficiency view's payload, computed by the same shared code as Efficiency › Compare. Costs use provider/API rates.`,
		'',
		'## How to read it',
		'',
		'- **$/turn** and **$/1K lines** are the two headline indicators: what a request costs, and what a changed line costs. Read them together; either alone misleads (a harness that does research has no lines, one that reformats files has many).',
		'- **$/one-shot edit** is cost divided by edit turns that landed without a retry or self-correction: the closest thing here to "cost per result".',
		'- **Fresh input/turn** excludes prompt-cache reads, so harnesses that count cache reads inside input compare on the same basis.',
		'- "—" means below the sample floor or not computable, never zero.',
		linesSentence(c),
		'- A turn is one human request in every adapter, so per-turn ratios are comparable **per editor**. Per **model** they are not always: Copilot CLI books turns on the selected model and tokens on every model that ran (sub-agents included).',
		'- One-shot and retry detection depends on each adapter\'s tool names and on whether it keeps MCP calls, so treat small differences between harnesses as noise.',
	];
	if (c.editors.taskMixDiverges) { lines.push('- These harnesses were used for different kinds of work; gaps may come from the task rather than the harness.'); }
	if (c.editors.behaviorGap) { lines.push(`- Skill and tool columns only cover the last ${c.behaviorWindowDays ?? '?'} days of sessions.`); }
	lines.push(
		'',
		'## Per kind of harness',
		'',
		`| Kind ${HARNESS_HEADER}`,
		`|---${HARNESS_RULE}`,
		...c.kinds.rows.map(r => `| ${cellText(r.id)} (${cellText(r.editors.join(', '))}) | ${harnessCells(r)} |`),
		'',
		'## Per editor',
		'',
		`| Editor | Kind ${HARNESS_HEADER}`,
		`|---|---${HARNESS_RULE}`,
		...c.editors.rows.map(r => `| ${cellText(r.id)} | ${r.kind} | ${harnessCells(r)} |`),
		'',
		'## Same model, different harness',
		'',
		`Each model used in two or more harnesses (at least ${num(MIN_MODEL_TOKENS)} tokens each), the heaviest harness (A) against each other one (B), from Efficiency › Models in "harnesses" mode with no session filter.`,
		'',
	);
	if (c.sameModel.length === 0) {
		lines.push('No model was used in two harnesses above the token floor.', '');
	}
	for (const m of c.sameModel) {
		for (const { editor, comparison } of m.others) {
			lines.push(
				`### ${cellText(m.displayName)}: ${cellText(m.baseline)} (A) vs ${cellText(editor)} (B)`,
				'',
				'| Metric | A | B | Δ B vs A | Better |',
				'|---|---|---|---|---|',
				...comparison.rows.map(r => `| ${cellText(r.label)} | ${formatValue(r.a, r.unit)} | ${formatValue(r.b, r.unit)} | ${r.deltaPct === null ? '—' : `${num(r.deltaPct, 0)}%`} | ${r.significant && r.winner ? r.winner.toUpperCase() : '—'} |`),
				'',
			);
			if (comparison.caveats.length > 0) { lines.push(...comparison.caveats.map(caveat => `> ${cellText(caveat)}`), ''); }
		}
	}
	const topSkills = new Map(c.topSkills.map(t => [t.editor, t.skills]));
	lines.push(
		'## Skills per harness',
		'',
		'From the per-session behaviour samples in the window. A harness with no skill mechanism, or whose adapter does not detect skill calls, shows 0: absence of detection, not proof of absence.',
		'',
		'| Editor | Sessions | With a skill | Share | Skill calls | Calls / 100 turns | Distinct skills | Top skills |',
		'|---|---|---|---|---|---|---|---|',
		...c.editors.rows.filter(r => r.skills).map(r => {
			const s = r.skills!;
			const top = (topSkills.get(r.id) ?? []).map(t => `${cellText(t.name)} (${t.calls})`).join(', ');
			return `| ${cellText(r.id)} | ${num(s.sessions)} | ${num(s.sessionsWithSkill)} | ${pct(s.skillSessionShare)} | ${num(s.skillCalls)} | ${num(s.skillCallsPer100Turns, 1)} | ${num(s.distinctSkills)} | ${top} |`;
		}),
		'',
	);
	return lines.join('\n');
}
