#!/usr/bin/env node
/**
 * Prints the exact AI Credit (AIC) usage of the Copilot CLI sessions a workflow job ran, in the
 * `Copilot usage:` block GitHub's AI security scan prints. `parseAiScanUsage` in
 * src/creditLedger.ts reads that block back from a run's job log, so the `credit-ledger` command,
 * the extension's Billing tab and the `ai-workflow-credits` skill can all count these runs.
 *
 *   Copilot usage:
 *     total: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits
 *     claude-opus-5.5:high: 812345 input, 4321 output, 790000 cache-read, 22000 cache-write, 12.345678 AI credits
 *   Copilot usage JSON: {"type":"ai_credits","amount":12345678000,...}
 *
 * One stage line per model and reasoning effort (`<model>:<effort>`, or `<model>` when the log
 * does not say). The JSON line mirrors the agent tasks API's session `usage` (`type`, `amount` in
 * nano AI Credits, 1e9 = 1 credit) plus model, effort and tokens.
 *
 * Only exact billing data is reported, read from the CLI's own session logs
 * (`$COPILOT_HOME/session-state/<id>/events.jsonl`, default `~/.copilot`):
 * - `session.usage_record` events (CLI 1.0.93+): one per model call, with the model, reasoning
 *   effort, tokens and `copilotUsage.totalNanoAiu`. Deduplicated by `accounting.usageId`.
 * - Otherwise the last `session.shutdown` event's `modelMetrics` (per-model tokens and
 *   `totalNanoAiu`, no effort).
 * Nothing is estimated: a session without either prints no block.
 *
 * Usage: node copilot-usage-block.mjs [--copilot-home DIR] [--summary FILE]
 *   --summary  also append a Markdown table to this file (pass "$GITHUB_STEP_SUMMARY").
 * Always exits 0: reporting cost must never fail the job it reports on.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NANO_PER_CREDIT = 1e9;

function num(value) {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A stage name the usage-block parser accepts: `[A-Za-z0-9:._-]+`. */
export function stageName(model, effort) {
	const clean = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
	return effort ? `${clean(model)}:${clean(effort)}` : clean(model);
}

const TOTAL_KEYS = ['nanoAiu', 'calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];

function emptyTotals() {
	return Object.fromEntries(TOTAL_KEYS.map(key => [key, 0]));
}

function addTo(target, from) {
	for (const key of TOTAL_KEYS) { target[key] += from[key]; }
}

/**
 * Exact usage of one session's events.jsonl text. Returns null when it has no billing data.
 * `{ source, status, models: Map<stage, {model, reasoningEffort, ...totals}> }`
 */
export function sessionUsage(text) {
	const models = new Map();
	const seen = new Set();
	let lastShutdown = null;
	let incomplete = false;
	for (const line of text.split('\n')) {
		if (!line.includes('"session.usage_record"') && !line.includes('"session.shutdown"')) { continue; }
		let event;
		try { event = JSON.parse(line); } catch { continue; }
		if (!isRecord(event) || !isRecord(event.data)) { continue; }
		if (event.type === 'session.shutdown') { lastShutdown = event.data; continue; }
		if (event.type !== 'session.usage_record' || !isRecord(event.data.usage)) { continue; }
		const usage = event.data.usage;
		const usageId = isRecord(usage.accounting) ? usage.accounting.usageId : undefined;
		if (typeof usageId === 'string') {
			if (seen.has(usageId)) { continue; }
			seen.add(usageId);
		}
		const nanoAiu = num(isRecord(usage.copilotUsage) ? usage.copilotUsage.totalNanoAiu : undefined);
		if (typeof usage.model !== 'string' || !usage.model) { continue; }
		if (usage.aiCreditsStatus !== undefined && usage.aiCreditsStatus !== 'complete') { incomplete = true; }
		const effort = typeof usage.reasoningEffort === 'string' && usage.reasoningEffort ? usage.reasoningEffort : null;
		addModel(models, usage.model, effort, {
			nanoAiu,
			calls: 1,
			inputTokens: num(usage.inputTokens),
			outputTokens: num(usage.outputTokens),
			cacheReadTokens: num(usage.cacheReadTokens),
			cacheWriteTokens: num(usage.cacheWriteTokens),
		});
	}
	if (models.size > 0) { return { source: 'session.usage_record', status: incomplete ? 'incomplete' : 'complete', models }; }
	return shutdownUsage(lastShutdown);
}

function addModel(models, model, effort, totals) {
	const key = stageName(model, effort);
	if (!models.has(key)) { models.set(key, { model, reasoningEffort: effort, ...emptyTotals() }); }
	addTo(models.get(key), totals);
}

/** Per-model usage from a `session.shutdown` event (older CLIs), or null. */
function shutdownUsage(data) {
	if (!isRecord(data)) { return null; }
	const snapshot = isRecord(data.accountingSnapshot) ? data.accountingSnapshot : data;
	const metrics = isRecord(snapshot.modelMetrics) ? snapshot.modelMetrics : data.modelMetrics;
	if (!isRecord(metrics)) { return null; }
	const models = new Map();
	let incomplete = false;
	for (const [model, entry] of Object.entries(metrics)) {
		if (!isRecord(entry) || num(entry.totalNanoAiu) <= 0) { continue; }
		if (entry.aiCreditsStatus !== undefined && entry.aiCreditsStatus !== 'complete') { incomplete = true; }
		const usage = isRecord(entry.usage) ? entry.usage : {};
		addModel(models, model, null, {
			nanoAiu: num(entry.totalNanoAiu),
			calls: num(isRecord(entry.requests) ? entry.requests.count : undefined),
			inputTokens: num(usage.inputTokens),
			outputTokens: num(usage.outputTokens),
			cacheReadTokens: num(usage.cacheReadTokens),
			cacheWriteTokens: num(usage.cacheWriteTokens),
		});
	}
	return models.size > 0 ? { source: 'session.shutdown', status: incomplete ? 'incomplete' : 'complete', models } : null;
}

/** Sums the usage of every session's events.jsonl text into one report, or null when none had billing data. */
export function combineSessions(texts) {
	const models = new Map();
	const sources = new Set();
	let sessions = 0;
	let incomplete = false;
	for (const text of texts) {
		const usage = sessionUsage(text);
		if (!usage) { continue; }
		sessions++;
		sources.add(usage.source);
		if (usage.status !== 'complete') { incomplete = true; }
		for (const [key, m] of usage.models) {
			if (!models.has(key)) { models.set(key, { model: m.model, reasoningEffort: m.reasoningEffort, ...emptyTotals() }); }
			addTo(models.get(key), m);
		}
	}
	if (sessions === 0) { return null; }
	const total = emptyTotals();
	for (const m of models.values()) { addTo(total, m); }
	const stages = [...models.entries()].sort((a, b) => b[1].nanoAiu - a[1].nanoAiu);
	return { sessions, source: [...sources].sort().join('+'), status: incomplete ? 'incomplete' : 'complete', total, stages };
}

const credits = (nanoAiu) => (nanoAiu / NANO_PER_CREDIT).toFixed(6);

function usageLine(name, t) {
	return `  ${name}: ${t.inputTokens} input, ${t.outputTokens} output, ${t.cacheReadTokens} cache-read, ${t.cacheWriteTokens} cache-write, ${credits(t.nanoAiu)} AI credits`;
}

/** The log lines: the usage block, then one JSON line. */
export function formatUsageBlock(report) {
	const json = {
		type: 'ai_credits',
		amount: Math.round(report.total.nanoAiu),
		credits: Number(credits(report.total.nanoAiu)),
		status: report.status,
		source: report.source,
		sessions: report.sessions,
		calls: report.total.calls,
		inputTokens: report.total.inputTokens,
		outputTokens: report.total.outputTokens,
		cacheReadTokens: report.total.cacheReadTokens,
		cacheWriteTokens: report.total.cacheWriteTokens,
		models: report.stages.map(([, m]) => ({
			model: m.model,
			reasoningEffort: m.reasoningEffort,
			amount: Math.round(m.nanoAiu),
			credits: Number(credits(m.nanoAiu)),
			calls: m.calls,
			inputTokens: m.inputTokens,
			outputTokens: m.outputTokens,
			cacheReadTokens: m.cacheReadTokens,
			cacheWriteTokens: m.cacheWriteTokens,
		})),
	};
	return [
		'Copilot usage:',
		usageLine('total', report.total),
		...report.stages.map(([name, m]) => usageLine(name, m)),
		`Copilot usage JSON: ${JSON.stringify(json)}`,
	];
}

/** A Markdown table for the job summary. */
export function formatSummary(report) {
	const rows = report.stages.map(([, m]) =>
		`| ${m.model} | ${m.reasoningEffort ?? '-'} | ${m.calls} | ${m.inputTokens} | ${m.outputTokens} | ${m.cacheReadTokens} | ${m.cacheWriteTokens} | ${credits(m.nanoAiu)} |`);
	return [
		'## Copilot AI Credit usage',
		'',
		`**${credits(report.total.nanoAiu)} AI Credits** (exact, from the Copilot CLI's \`${report.source}\` events; status: ${report.status}).`,
		'',
		'| Model | Reasoning effort | Calls | Input | Output | Cache read | Cache write | AI Credits |',
		'|---|---|---:|---:|---:|---:|---:|---:|',
		...rows,
		'',
	];
}

/** Every `session-state/<id>/events.jsonl` under the Copilot home directory. */
export function findSessionLogs(copilotHome) {
	const root = path.join(copilotHome, 'session-state');
	let entries;
	try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
	return entries
		.filter(e => e.isDirectory())
		.map(e => path.join(root, e.name, 'events.jsonl'))
		.filter(f => fs.existsSync(f));
}

function parseArgs(argv) {
	const args = { copilotHome: process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), summary: null };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--copilot-home') { args.copilotHome = argv[++i]; }
		else if (argv[i] === '--summary') { args.summary = argv[++i] || null; }
	}
	return args;
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const files = findSessionLogs(args.copilotHome);
	const report = combineSessions(files.map(f => fs.readFileSync(f, 'utf8')));
	if (!report) {
		console.log(`No exact Copilot AI Credit usage found: ${files.length} session log(s) under ${path.join(args.copilotHome, 'session-state')} carry no billing data.`);
		return;
	}
	console.log(formatUsageBlock(report).join('\n'));
	if (args.summary) { fs.appendFileSync(args.summary, formatSummary(report).join('\n') + '\n'); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { main(); } catch (error) {
		console.log(`::warning::Could not report Copilot AI Credit usage: ${error instanceof Error ? error.message : String(error)}`);
	}
}
