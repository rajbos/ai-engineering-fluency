#!/usr/bin/env node
'use strict';

/**
 * Cross-harness comparison from the Efficiency view's payload (EfficiencyViewData,
 * src/efficiencyAnalysis.ts): per editor, per kind of harness (CLI / IDE / desktop
 * app) and the same model in two or more harnesses.
 *
 * It answers the questions no shipped view answers yet ("is this editor cheaper per
 * turn than that one?", "which harness uses skills and tools more?"). Nothing is
 * re-parsed: every number is a sum or a ratio of counters the payload already
 * carries, so a wrong number here is a wrong counter upstream, which is the point
 * of looking.
 *
 * Output holds numbers plus editor, model and skill names. No prompts, titles,
 * paths or repository names (the payload itself carries none in the fields read).
 *
 * Usage: node compare-harnesses.js <efficiency.json> [--days <n>]   (prints Markdown)
 */

const fs = require('fs');

/**
 * Which kind of harness an editor label is. Kept here, not in src/: it is a reading
 * aid for this report. An editor missing from the list is reported as "Other".
 */
const HARNESS_KIND = {
	'Copilot CLI': 'CLI', 'Claude Code': 'CLI', 'Mistral Vibe': 'CLI', 'Gemini CLI': 'CLI', 'OpenCode': 'CLI',
	'Pi': 'CLI', 'Crush': 'CLI', 'Kiro CLI': 'CLI', 'Hermes': 'CLI',
	'VS Code': 'IDE', 'VS Code Insiders': 'IDE', 'Cursor': 'IDE', 'JetBrains': 'IDE', 'Visual Studio': 'IDE',
	'Cline': 'IDE', 'Kilo Code': 'IDE', 'Continue': 'IDE', 'Eclipse': 'IDE', 'Kiro': 'IDE', 'Antigravity': 'IDE',
	'Claude Desktop': 'Desktop app', 'Claude Desktop Cowork': 'Desktop app', 'Mistral Vibe Desktop': 'Desktop app',
};

/** Below these, a ratio is shown but flagged: too few samples to compare on. */
const MIN_TURNS = 20;
const MIN_EDIT_TURNS = 10;
const MIN_SESSIONS = 5;
/** A model needs this many tokens in a harness to appear in the same-model table. */
const MIN_MODEL_TOKENS = 1_000_000;

const COUNTER_FIELDS = ['calls', 'toolCalls', 'editTurns', 'oneShotEditTurns', 'retries', 'selfCorrections', 'inputTokens', 'outputTokens', 'cachedReadTokens', 'cost', 'sessions', 'linesAdded', 'linesRemoved'];

function emptyCounters() {
	return Object.fromEntries(COUNTER_FIELDS.map((field) => [field, 0]));
}

function addCounters(target, source) {
	for (const field of COUNTER_FIELDS) {
		const value = source[field];
		if (typeof value === 'number' && Number.isFinite(value)) { target[field] += value; }
	}
}

/** `a / b`, or null when the denominator is zero: a gap is not a zero. */
function ratio(a, b) {
	return b > 0 ? a / b : null;
}

/** The derived indicators for one bucket of counters. */
function indicators(c) {
	const loc = c.linesAdded + c.linesRemoved;
	// Adapters disagree on whether input includes cache reads (OpenCode and Kilo
	// report more cached than input); a negative value is reported as unknown.
	const cacheConsistent = c.cachedReadTokens <= c.inputTokens;
	const freshInput = cacheConsistent ? c.inputTokens - c.cachedReadTokens : null;
	return {
		sessions: c.sessions,
		turns: c.calls,
		cost: c.cost,
		costPerTurn: ratio(c.cost, c.calls),
		costPerSession: ratio(c.cost, c.sessions),
		// Only Copilot CLI and VS Code Copilot Chat record lines changed.
		costPer1kLines: loc > 0 ? c.cost / loc * 1000 : null,
		linesChanged: loc,
		costPerEditTurn: ratio(c.cost, c.editTurns),
		costPerOneShotEdit: ratio(c.cost, c.oneShotEditTurns),
		oneShotRate: ratio(c.oneShotEditTurns, c.editTurns),
		retriesPerEditTurn: ratio(c.retries, c.editTurns),
		freshInputPerTurn: freshInput === null ? null : ratio(freshInput, c.calls),
		outputPerTurn: ratio(c.outputTokens, c.calls),
		cacheReadShare: cacheConsistent ? ratio(c.cachedReadTokens, c.inputTokens) : null,
		toolCallsPerTurn: ratio(c.toolCalls, c.calls),
		editTurns: c.editTurns,
		tokensWithoutTurns: c.calls === 0 && c.inputTokens + c.outputTokens > 0,
		cacheInconsistent: !cacheConsistent,
	};
}

function flags(ind) {
	const out = [];
	if (ind.turns < MIN_TURNS) { out.push(`<${MIN_TURNS} turns`); }
	if (ind.sessions < MIN_SESSIONS) { out.push(`<${MIN_SESSIONS} sessions`); }
	if (ind.editTurns < MIN_EDIT_TURNS) { out.push(`<${MIN_EDIT_TURNS} edit turns`); }
	if (ind.tokensWithoutTurns) { out.push('tokens but no turns'); }
	if (ind.cacheInconsistent) { out.push('cached > input'); }
	if (ind.linesChanged === 0) { out.push('no lines recorded'); }
	return out;
}

/** Skill usage per editor from the per-session behaviour samples. */
function skillUsage(sessionSamples) {
	const perEditor = new Map();
	for (const sample of sessionSamples || []) {
		if (!sample.editor) { continue; }
		const entry = perEditor.get(sample.editor) || { sessions: 0, sessionsWithSkill: 0, skillCalls: 0, interactions: 0, skills: {} };
		entry.sessions++;
		entry.interactions += sample.interactions || 0;
		const calls = Object.values(sample.skillCalls || {}).reduce((sum, n) => sum + n, 0);
		if (calls > 0) { entry.sessionsWithSkill++; entry.skillCalls += calls; }
		for (const [name, n] of Object.entries(sample.skillCalls || {})) { entry.skills[name] = (entry.skills[name] || 0) + n; }
		perEditor.set(sample.editor, entry);
	}
	return [...perEditor.entries()].map(([editor, e]) => ({
		editor,
		sessions: e.sessions,
		sessionsWithSkill: e.sessionsWithSkill,
		skillSessionShare: ratio(e.sessionsWithSkill, e.sessions),
		skillCalls: e.skillCalls,
		skillCallsPer100Turns: e.interactions > 0 ? e.skillCalls / e.interactions * 100 : null,
		distinctSkills: Object.keys(e.skills).length,
		topSkills: Object.entries(e.skills).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => ({ name, calls: n })),
	})).sort((a, b) => b.sessions - a.sessions);
}

/**
 * @param {object} efficiency  EfficiencyViewData (the Efficiency view's payload)
 * @param {{ days: number, now: Date }} options
 */
function buildComparison(efficiency, { days, now }) {
	const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
	const perEditor = new Map();
	const perModelEditor = new Map();
	let unattributedRows = 0;
	for (const row of efficiency.modelDaily || []) {
		if (row.date < cutoff) { continue; }
		if (!row.editor) { unattributedRows++; continue; }
		for (const [model, counters] of Object.entries(row.modelEfficiency || {})) {
			if (!perEditor.has(row.editor)) { perEditor.set(row.editor, emptyCounters()); }
			addCounters(perEditor.get(row.editor), counters);
			const key = `${model}\u0000${row.editor}`;
			if (!perModelEditor.has(key)) { perModelEditor.set(key, emptyCounters()); }
			addCounters(perModelEditor.get(key), counters);
		}
	}

	const editors = [...perEditor.entries()]
		.map(([editor, counters]) => ({ editor, kind: HARNESS_KIND[editor] || 'Other', ...indicators(counters), counters }))
		.filter((e) => e.counters.inputTokens + e.counters.outputTokens > 0)
		.sort((a, b) => b.cost - a.cost);

	const kindCounters = new Map();
	for (const e of editors) {
		if (!kindCounters.has(e.kind)) { kindCounters.set(e.kind, emptyCounters()); }
		addCounters(kindCounters.get(e.kind), e.counters);
	}
	const kinds = [...kindCounters.entries()].map(([kind, counters]) => ({ kind, ...indicators(counters) })).sort((a, b) => b.cost - a.cost);

	const byModel = new Map();
	for (const [key, counters] of perModelEditor) {
		const [model, editor] = key.split('\u0000');
		if (counters.inputTokens + counters.outputTokens < MIN_MODEL_TOKENS) { continue; }
		if (!byModel.has(model)) { byModel.set(model, []); }
		byModel.get(model).push({ editor, ...indicators(counters) });
	}
	const sameModel = [...byModel.entries()]
		.filter(([, sides]) => sides.length >= 2)
		.map(([model, sides]) => ({ model, sides: sides.sort((a, b) => b.cost - a.cost) }))
		.sort((a, b) => b.sides.reduce((s, x) => s + x.cost, 0) - a.sides.reduce((s, x) => s + x.cost, 0));

	return {
		generatedAt: now.toISOString(),
		days,
		since: cutoff,
		unattributedRows,
		behaviorWindowDays: efficiency.behaviorWindowDays ?? null,
		editors: editors.map(({ counters, ...rest }) => ({ ...rest, flags: flags(rest) })),
		kinds,
		sameModel: sameModel.map(({ model, sides }) => ({ model, sides: sides.map((s) => ({ ...s, flags: flags(s) })) })),
		skills: skillUsage(efficiency.sessionSamples),
	};
}

const num = (value, digits = 0) => (value === null || value === undefined || !Number.isFinite(value) ? '—' : value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }));
const usd = (value, digits = 2) => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `$${num(value, digits)}`);
const pct = (value) => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `${num(value * 100, 0)}%`);

function indicatorCells(i) {
	return [num(i.sessions), num(i.turns), usd(i.cost), usd(i.costPerTurn, 3), usd(i.costPer1kLines), usd(i.costPerEditTurn), usd(i.costPerOneShotEdit), pct(i.oneShotRate), num(i.retriesPerEditTurn, 2), num(i.freshInputPerTurn), pct(i.cacheReadShare), num(i.toolCallsPerTurn, 1)];
}

const INDICATOR_HEADER = '| Sessions | Turns | Cost | $/turn | $/1K lines | $/edit turn | $/one-shot edit | One-shot | Retries/edit turn | Fresh input/turn | Cache read | Tools/turn | Flags |';
const INDICATOR_RULE = '|---|---|---|---|---|---|---|---|---|---|---|---|---|';

function renderComparisonMarkdown(c) {
	const lines = [
		'# Harness comparison',
		'',
		`Last ${c.days} days (since ${c.since}), from the Efficiency view's payload. Costs use provider/API rates.`,
		'',
		'## How to read it',
		'',
		'- **$/turn** and **$/1K lines** are the two headline indicators: what a request costs, and what a changed line costs. Read them together; either alone misleads (a harness that does research has no lines, one that reformats files has many).',
		'- **$/one-shot edit** is cost divided by edit turns that landed without a retry or self-correction: the closest thing here to "cost per result".',
		'- **Fresh input/turn** excludes prompt-cache reads, so harnesses that count cache reads inside input compare on the same basis.',
		'- A turn is one human request in every adapter, so per-turn ratios are comparable **per editor**. Per **model** they are not always: Copilot CLI books turns on the selected model and tokens on every model that ran (sub-agents included), so a model can show tokens with few or no turns.',
		'- Lines changed are recorded only for Copilot CLI and VS Code Copilot Chat. "no lines recorded" means not measured, not zero output.',
		'- One-shot and retry detection depends on each adapter\'s tool names and on whether it keeps MCP calls, so treat small differences between harnesses as noise.',
		'- Counters land on a session\'s last day while tokens are spread over its active days, so a session crossing the window edge skews both.',
		'',
		'## Per kind of harness',
		'',
		`| Kind ${INDICATOR_HEADER}`,
		`|---${INDICATOR_RULE}`,
		...c.kinds.map((k) => `| ${k.kind} | ${indicatorCells(k).join(' | ')} | |`),
		'',
		'## Per editor',
		'',
		`| Editor | Kind ${INDICATOR_HEADER}`,
		`|---|---${INDICATOR_RULE}`,
		...c.editors.map((e) => `| ${e.editor} | ${e.kind} | ${indicatorCells(e).join(' | ')} | ${e.flags.join(', ')} |`),
		'',
		'## Same model, different harness',
		'',
	];
	if (c.sameModel.length === 0) {
		lines.push('No model was used in two harnesses above the token floor.', '');
	}
	for (const { model, sides } of c.sameModel) {
		lines.push(`### ${model}`, '', `| Editor ${INDICATOR_HEADER}`, `|---${INDICATOR_RULE}`, ...sides.map((s) => `| ${s.editor} | ${indicatorCells(s).join(' | ')} | ${s.flags.join(', ')} |`), '');
	}
	lines.push(
		'## Skills per harness',
		'',
		`From the per-session behaviour samples${c.behaviorWindowDays ? ` (last ${c.behaviorWindowDays} days, regardless of the window above)` : ''}. A harness with no skill mechanism, or whose adapter does not detect skill calls, shows 0: absence of detection, not proof of absence.`,
		'',
		'| Editor | Sessions | With a skill | Share | Skill calls | Calls / 100 turns | Distinct skills | Top skills |',
		'|---|---|---|---|---|---|---|---|',
		...c.skills.map((s) => `| ${s.editor} | ${num(s.sessions)} | ${num(s.sessionsWithSkill)} | ${pct(s.skillSessionShare)} | ${num(s.skillCalls)} | ${num(s.skillCallsPer100Turns, 1)} | ${num(s.distinctSkills)} | ${s.topSkills.map((t) => `${t.name.replace(/\|/g, '/')} (${t.calls})`).join(', ')} |`),
		'',
	);
	return lines.join('\n');
}

if (require.main === module) {
	const [file, ...rest] = process.argv.slice(2);
	if (!file) {
		console.error('usage: node compare-harnesses.js <efficiency.json> [--days <n>]');
		process.exit(2);
	}
	const daysIndex = rest.indexOf('--days');
	const days = daysIndex === -1 ? 90 : Number(rest[daysIndex + 1]);
	if (!Number.isFinite(days) || days < 1) {
		console.error('--days must be a positive number');
		process.exit(2);
	}
	const comparison = buildComparison(JSON.parse(fs.readFileSync(file, 'utf8')), { days, now: new Date() });
	process.stdout.write(renderComparisonMarkdown(comparison));
}

module.exports = { buildComparison, renderComparisonMarkdown, indicators, skillUsage, HARNESS_KIND };
