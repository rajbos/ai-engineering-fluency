import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	ASK_MIN_INTERACTIONS, CACHE_MIN_BREAKS, CORRECTIONS_MIN, EDIT_MIN_TURNS, MAX_TAKEAWAYS, REPEATED_MIN_SESSIONS, TOOL_MIN_CALLS,
	addWrappedTakeaways, buildWrappedTakeaways, rankWrappedTakeaways, recordsAskMode, type TakeawayOptions, type TakeawaySession,
} from '../wrappedTakeaways';
import { buildWrappedData, type WrappedBuildOptions, type WrappedSessionInput } from '../wrappedBuilder';
import type { CacheBreak, CacheBreakCause } from '../cacheBreakage';
import type { ModelEfficiencyCounters, SessionFileCache, SessionUsageAnalysis } from '../types';
import type { WrappedTakeaway, WrappedTakeawayId } from '../wrappedData';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const PRICING = {
	// Cache reads at a tenth of the input price, cache writes above it, as Anthropic prices them.
	'model-a': { inputCostPerMillion: 3, outputCostPerMillion: 15, cachedInputCostPerMillion: 0.3, cacheCreationCostPerMillion: 3.75, cacheCreation1hCostPerMillion: 6 },
	// A dollar per million tokens, so a session's cost is easy to set.
	'model-b': { inputCostPerMillion: 1, outputCostPerMillion: 1 },
};
const OPTIONS: TakeawayOptions = {
	modelPricing: PRICING,
	toolNameMap: { edit: 'Edit File', Edit: 'Edit File', web_fetch: 'Fetch Web Page' },
	// No real turns of the event loop: the tests only need the result.
	pause: async () => { /* hand-over skipped */ },
};

function analysis(overrides: Partial<SessionUsageAnalysis> = {}): SessionUsageAnalysis {
	return {
		toolCalls: { total: 0, byTool: {} },
		modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0 },
		mcpTools: { total: 0, byServer: {}, byTool: {} },
		...overrides,
	} as SessionUsageAnalysis;
}

let nextFile = 0;

/** One of the user's own sessions with the given usage analysis. */
function own(usage: Partial<SessionUsageAnalysis> = {}, extra: Partial<SessionFileCache> = {}, more: Partial<TakeawaySession> = {}): TakeawaySession {
	const session: SessionFileCache = { tokens: 1000, interactions: 2, modelUsage: {}, mtime: NOW.getTime(), usageAnalysis: analysis(usage), ...extra };
	return { editor: 'VS Code', session, sessionFile: `/logs/${String(nextFile++).padStart(4, '0')}.jsonl`, countsAsSession: true, ...more };
}

/** What a session with this much input on `model-b` costs: a dollar per million tokens. */
function costing(usd: number): Partial<SessionFileCache> {
	return { modelUsage: { 'model-b': { inputTokens: usd * 1_000_000, outputTokens: 0, sessions: 1 } } };
}

function many<T>(count: number, make: (index: number) => T): T[] {
	return Array.from({ length: count }, (_, index) => make(index));
}

function find<Id extends WrappedTakeawayId>(takeaways: readonly WrappedTakeaway[], id: Id): Extract<WrappedTakeaway, { id: Id }> | undefined {
	return takeaways.find((takeaway): takeaway is Extract<WrappedTakeaway, { id: Id }> => takeaway.id === id);
}

/** The takeaway `id` among those shown for the sessions, if it is one of them. */
async function shown<Id extends WrappedTakeawayId>(sessions: readonly TakeawaySession[], id: Id): Promise<Extract<WrappedTakeaway, { id: Id }> | undefined> {
	return find(await buildWrappedTakeaways(sessions, OPTIONS), id);
}

function near(actual: number, expected: number, message?: string): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `expected ${actual} to be ${expected}`);
}

// ── Prompt cache expiry ──────────────────────────────────────────────────────

const FIVE_MINUTES = 5 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

function cacheBreak(cause: CacheBreakCause, tokensRewritten: number, more: Partial<CacheBreak> = {}): CacheBreak {
	return { turnIndex: 1, cause, model: 'model-a', tokensRewritten, gapMs: 2 * ONE_HOUR, ttlMs: FIVE_MINUTES, ...more };
}

/** A session's cache breakage: the listed breaks and counts for them (or `expired`, when the list is capped). */
function breakage(breaks: CacheBreak[], expired?: { breaks: number; tokensRewritten: number }): Partial<SessionUsageAnalysis> {
	const counts = {
		'model-switch': { breaks: 0, tokensRewritten: 0 }, compaction: { breaks: 0, tokensRewritten: 0 },
		'ttl-expiry': { breaks: 0, tokensRewritten: 0 }, 'prefix-invalidated': { breaks: 0, tokensRewritten: 0 },
	};
	for (const item of breaks) {
		counts[item.cause].breaks += 1;
		counts[item.cause].tokensRewritten += item.tokensRewritten;
	}
	if (expired) { counts['ttl-expiry'] = expired; }
	return { cacheBreakage: { breaks, counts, tokensWritten: 0, peakContextTokens: 0, rewriteFactor: 1 } };
}

test('cacheExpiry: counts the returns after the cache expired and prices the re-write over a cache read', async () => {
	const sessions = [
		own(breakage([cacheBreak('ttl-expiry', 400_000), cacheBreak('ttl-expiry', 300_000), cacheBreak('ttl-expiry', 100_000)]), costing(60)),
		own(breakage([cacheBreak('ttl-expiry', 100_000), cacheBreak('ttl-expiry', 100_000)]), costing(30)),
		own({}, costing(10)),
	];
	const takeaway = await shown(sessions, 'cacheExpiry');
	assert.ok(takeaway);
	assert.equal(takeaway.breaks, 5);
	assert.equal(takeaway.sessions, 2, 'only the sessions that had an expiry');
	assert.equal(takeaway.tokensRewritten, 1_000_000);
	// 1M tokens written at $3.75/M instead of read at $0.30/M.
	near(takeaway.extraCostUsd, 3.45);
	// $3.45 against the $100 these sessions cost is 3.45%, of the 5% at which it is as strong as it gets.
	near(takeaway.score, 0.69);
});

test('cacheExpiry: the cost is held against what the same sessions cost, whole, sub-agent transcripts included', async () => {
	const expiries = breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000)));
	// The session cost $50 and its sub-agent transcript another $50: $3.45 of $100.
	const withTranscript = [own(expiries, costing(50)), own({}, costing(50), { countsAsSession: false })];
	near((await shown(withTranscript, 'cacheExpiry'))!.score, 0.69);
	// On its own the same session is $3.45 of $50, past the 5% where the score stops growing.
	near((await shown([own(expiries, costing(50))], 'cacheExpiry'))!.score, 1);
});

test('cacheExpiry: a one-hour cache is priced at the one-hour write rate', async () => {
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000, { ttlMs: ONE_HOUR, oneHourWriteShare: 1 }))))];
	// 1M tokens at $6/M instead of $0.30/M.
	near((await shown(sessions, 'cacheExpiry'))!.extraCostUsd, 5.7);
});

test('cacheExpiry: a turn that wrote under both cache lifetimes is priced by its split', async () => {
	// A quarter of the turn's cache writes went to the one-hour cache: 0.75 x $3.75 + 0.25 x $6 = $4.3125/M.
	const mixed = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000, { ttlMs: ONE_HOUR, oneHourWriteShare: 0.25 }))))];
	near((await shown(mixed, 'cacheExpiry'))!.extraCostUsd, 4.3125 - 0.3);
});

test('cacheExpiry: a one-hour break recorded without its split is priced at the cheaper rate, never the dearer', async () => {
	const older = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000, { ttlMs: ONE_HOUR }))))];
	near((await shown(older, 'cacheExpiry'))!.extraCostUsd, 3.45);
});

test('cacheExpiry: other causes of a cache break are not counted', async () => {
	const sessions = [own(breakage([
		...many(CACHE_MIN_BREAKS, () => cacheBreak('model-switch', 400_000)),
		cacheBreak('compaction', 900_000), cacheBreak('prefix-invalidated', 900_000),
	]))];
	assert.equal(await shown(sessions, 'cacheExpiry'), undefined);
});

test('cacheExpiry: needs enough breaks and enough tokens', async () => {
	const fewBreaks = [own(breakage(many(CACHE_MIN_BREAKS - 1, () => cacheBreak('ttl-expiry', 900_000))))];
	assert.equal(await shown(fewBreaks, 'cacheExpiry'), undefined);
	const smallBreaks = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 1000))))];
	assert.equal(await shown(smallBreaks, 'cacheExpiry'), undefined);
});

test('cacheExpiry: expiries the capped break list no longer holds are priced like the listed ones', async () => {
	// The list holds 1M tokens of expiries, the session's counts say 2M were written again.
	const listed = many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000));
	const takeaway = (await shown([own(breakage(listed, { breaks: 10, tokensRewritten: 2_000_000 }))], 'cacheExpiry'))!;
	assert.equal(takeaway.breaks, 10);
	assert.equal(takeaway.tokensRewritten, 2_000_000);
	near(takeaway.extraCostUsd, 6.9);
});

test('cacheExpiry: when the capped list holds no expiry at all, they are priced at the model the session used most', async () => {
	// Fifty model switches filled the list before the first expiry; the counts still have them.
	const switches = many(50, () => cacheBreak('model-switch', 30_000, { model: 'model-b', previousModel: 'model-a' }));
	const modelUsage = {
		'model-a': { inputTokens: 9_000_000, outputTokens: 0, sessions: 1 },
		'model-b': { inputTokens: 1_000_000, outputTokens: 0, sessions: 1 },
	};
	const takeaway = (await shown([own(breakage(switches, { breaks: 9, tokensRewritten: 2_000_000 }), { modelUsage })], 'cacheExpiry'))!;
	assert.equal(takeaway.breaks, 9);
	// 2M tokens on model-a at the five-minute rate: 2 x ($3.75 - $0.30).
	near(takeaway.extraCostUsd, 6.9);
	assert.ok(takeaway.score > 0.2, 'a priced model does not fall back to the lowest score');
});

test('cacheExpiry: a model without a price still counts, with no cost and the lowest score', async () => {
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 300_000, { model: 'private-model' }))))];
	const takeaway = (await shown(sessions, 'cacheExpiry'))!;
	assert.equal(takeaway.extraCostUsd, 0);
	near(takeaway.score, 0.2);
});

test('cacheExpiry: a model named after an Object.prototype member is skipped, not priced', async () => {
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 300_000, { model: '__proto__' }))))];
	assert.equal((await shown(sessions, 'cacheExpiry'))!.extraCostUsd, 0);
	assert.equal(({} as Record<string, unknown>).inputTokens, undefined, 'Object.prototype is untouched');
});

// ── Corrections ──────────────────────────────────────────────────────────────

function corrected(userCorrections: number, repository?: string, escalatedUserCorrections = 0): TakeawaySession {
	const correctionCounts = { userCorrections, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections };
	return own({ correctionCounts }, repository ? { repository } : {});
}

test('corrections: sums the corrections, the sessions they happened in and the escalations', async () => {
	const sessions = [corrected(3, undefined, 1), corrected(2), corrected(0), own(), own(), own(), own(), own(), own(), own()];
	const takeaway = (await shown(sessions, 'corrections'))!;
	assert.equal(takeaway.corrections, 5);
	assert.equal(takeaway.sessions, 2);
	assert.equal(takeaway.escalated, 1);
	assert.equal(takeaway.topRepository, null, 'no session had a repository');
	// 2 of 10 sessions is past the 15% at which the takeaway is as strong as it gets: its full weight.
	near(takeaway.score, 0.9);
});

test('corrections: names the repository most of them happened in, across spellings of its URL', async () => {
	const sessions = [
		corrected(3, 'https://github.com/acme/shop.git'), corrected(2, 'git@github.com:acme/shop.git'),
		corrected(3, 'https://github.com/acme/docs'), corrected(2, 'https://github.com/acme/tools'),
	];
	assert.deepEqual((await shown(sessions, 'corrections'))!.topRepository, { name: 'acme/shop', share: 0.5 });
});

test('corrections: no repository is named when none holds enough of them', async () => {
	const repositories = ['a', 'b', 'c', 'd', 'e'].map(name => `https://github.com/acme/${name}`);
	const takeaway = (await shown(repositories.map(repository => corrected(2, repository)), 'corrections'))!;
	assert.equal(takeaway.corrections, 10);
	assert.equal(takeaway.topRepository, null, 'each repository has a fifth of the corrections');
});

test('corrections: below the minimum there is no takeaway', async () => {
	assert.equal(await shown([corrected(CORRECTIONS_MIN - 1)], 'corrections'), undefined);
});

// ── Repeated prompts ─────────────────────────────────────────────────────────

const DEPENDABOT_PROMPT = 'review the open dependabot pull requests and merge the green ones';
const RELEASE_PROMPT = 'prepare the release notes for the next version of the extension';

function november(day: number): string {
	return new Date(Date.UTC(2026, 10, day, 9)).toISOString();
}

/** A session that opened with the prompt on `startDay` of November and was last active on `lastDay`. */
function prompted(firstUserPrompt: string, startDay: number, more: Partial<TakeawaySession> = {}, lastDay = startDay): TakeawaySession {
	return own({ firstUserPrompt }, { firstInteraction: november(startDay), lastInteraction: november(lastDay) }, more);
}

test('repeatedPrompts: counts the sessions that opened with a request made at least three times', async () => {
	const sessions = [
		...many(4, index => prompted(DEPENDABOT_PROMPT, 2 + index * 7)),
		...many(3, () => prompted(RELEASE_PROMPT, 5)),
		// Made twice: repeated, but not often enough to count.
		...many(2, () => prompted('explain how the session cache is invalidated after a schema change', 6)),
		prompted('a one-off question about the build pipeline and its caching', 7),
	];
	const takeaway = (await shown(sessions, 'repeatedPrompts'))!;
	assert.equal(takeaway.requests, 2);
	assert.equal(takeaway.sessions, 7);
	assert.equal(takeaway.recurring, 1, 'the weekly one; three sessions on one day are not a rhythm');
	// 7 of 10 sessions: past the 20% at which the takeaway is as strong as it gets.
	near(takeaway.score, 0.8);
});

test('repeatedPrompts: a request is dated by when its session started, not by when the session was last picked up', async () => {
	// Typed six times on one day; the sessions were continued a week apart. That is not a weekly request.
	const startedTogether = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 2, {}, 2 + index * 7));
	assert.equal((await shown(startedTogether, 'repeatedPrompts'))!.recurring, 0);
	// Typed every four days, each session last touched on the same day: that is a rhythm.
	const startedRegularly = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 2 + index * 4, {}, 28));
	assert.equal((await shown(startedRegularly, 'repeatedPrompts'))!.recurring, 1);
	// A log without a start time falls back to the last activity.
	const undated = many(REPEATED_MIN_SESSIONS, index => own({ firstUserPrompt: DEPENDABOT_PROMPT }, { lastInteraction: november(2 + index * 4) }));
	assert.equal((await shown(undated, 'repeatedPrompts'))!.recurring, 1);
});

test('repeatedPrompts: runs of a scheduled automation are not requests the user typed', async () => {
	const typed = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index));
	assert.ok(await shown(typed, 'repeatedPrompts'));
	const automated = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index, { automation: 'Dependabot review' }));
	assert.equal(await shown(automated, 'repeatedPrompts'), undefined);
	const claudeScheduled = many(REPEATED_MIN_SESSIONS, index => prompted(`<scheduled-task name="nightly" file="x">${DEPENDABOT_PROMPT}</scheduled-task>`, 1 + index));
	assert.equal(await shown(claudeScheduled, 'repeatedPrompts'), undefined);
});

test('repeatedPrompts: too few repeated sessions give no takeaway', async () => {
	const sessions = many(REPEATED_MIN_SESSIONS - 1, index => prompted(DEPENDABOT_PROMPT, 1 + index));
	assert.equal(await shown(sessions, 'repeatedPrompts'), undefined);
});

// ── Edit rework ──────────────────────────────────────────────────────────────

function edits(model: string, editTurns: number, oneShotEditTurns: number): TakeawaySession {
	const counters = { calls: editTurns, editTurns, oneShotEditTurns, retries: editTurns - oneShotEditTurns, selfCorrections: 0, editToolCalls: editTurns, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 } as ModelEfficiencyCounters;
	return own({ modelEfficiency: { [model]: counters } });
}

test('editRework: the share of edit turns that were not one-shot, and the families furthest apart', async () => {
	const sessions = [edits('claude-opus-4.5', 60, 30), edits('claude-opus-4.6', 40, 20), edits('gpt-5.1', 100, 90), edits('gemini-2.5-pro', 10, 0)];
	const takeaway = (await shown(sessions, 'editRework'))!;
	assert.equal(takeaway.editTurns, 210);
	near(takeaway.reworkedShare, 70 / 210);
	assert.deepEqual(takeaway.best, { name: 'GPT', oneShotShare: 0.9 });
	assert.deepEqual(takeaway.worst, { name: 'Claude Opus', oneShotShare: 0.5 }, 'both Opus versions count as one family; Gemini has too few edit turns to compare');
	near(takeaway.score, 0.7 * ((70 / 210) / 0.5));
});

test('editRework: no families are named when they are close together or only one has enough edit turns', async () => {
	const close = (await shown([edits('claude-opus-4.5', 100, 60), edits('gpt-5.1', 100, 70)], 'editRework'))!;
	assert.equal(close.best, null);
	assert.equal(close.worst, null);
	const single = (await shown([edits('claude-opus-4.5', 100, 60)], 'editRework'))!;
	assert.equal(single.best, null);
	near(single.reworkedShare, 0.4);
});

test('editRework: thresholds met exactly are met, whatever floating point makes of them', async () => {
	// 0.70 - 0.55 is 0.1499999999999999 in floating point: still the 15 points it takes to name both.
	const gap = (await shown([edits('claude-opus-4.5', 100, 55), edits('gpt-5.1', 100, 70)], 'editRework'))!;
	assert.deepEqual(gap.best, { name: 'GPT', oneShotShare: 0.7 });
	assert.deepEqual(gap.worst, { name: 'Claude Opus', oneShotShare: 0.55 });
	// Exactly a quarter of the edit turns reworked is the 25% it takes; 1 - 0.7 would be 0.30000000000000004.
	assert.equal((await shown([edits('gpt-5.1', 100, 75)], 'editRework'))!.reworkedShare, 0.25);
	assert.equal((await shown([edits('gpt-5.1', 100, 70)], 'editRework'))!.reworkedShare, 0.3);
	// A family with exactly 5% of the edit turns is compared: 100 of 2,000.
	const sliver = (await shown([edits('claude-opus-4.5', 1900, 1140), edits('gpt-5.1', 100, 90)], 'editRework'))!;
	assert.equal(sliver.best?.name, 'GPT');
});

test('editRework: a family with a sliver of the edit turns, or no model name, is not compared', async () => {
	// 60 edit turns is enough on its own, but under 5% of the 2,460 here: an afternoon's experiment.
	const sessions = [edits('claude-opus-4.5', 1000, 600), edits('gpt-5.1', 1000, 620), edits('deepseek-v4-flash', 60, 0), edits('unknown', 400, 400)];
	const takeaway = (await shown(sessions, 'editRework'))!;
	assert.equal(takeaway.editTurns, 2460, 'turns without a model name still count towards the share');
	assert.equal(takeaway.best, null, 'the two families left are 2 points apart');
	assert.equal(takeaway.worst, null);
});

test('editRework: needs enough edit turns and enough of them reworked', async () => {
	assert.equal(await shown([edits('gpt-5.1', EDIT_MIN_TURNS - 1, 0)], 'editRework'), undefined);
	assert.equal(await shown([edits('gpt-5.1', 100, 80)], 'editRework'), undefined, '20% reworked is under the 25% it takes');
});

// ── Tool failures ────────────────────────────────────────────────────────────

function tools(completedByTool: Record<string, number>, failuresByTool: Record<string, number>): TakeawaySession {
	return own({ toolCalls: { total: 0, byTool: {}, completedByTool, failuresByTool } });
}

test('toolFailures: the tool with the most failed calls among those that fail often', async () => {
	const sessions = [
		tools({ web_fetch: 100, create_pull_request: 40, bash: 1000 }, { web_fetch: 30, create_pull_request: 20, bash: 50 }),
		tools({ web_fetch: 100 }, { web_fetch: 20 }),
	];
	const takeaway = (await shown(sessions, 'toolFailures'))!;
	assert.equal(takeaway.tool, 'Fetch Web Page', 'by its display name');
	assert.equal(takeaway.calls, 200);
	assert.equal(takeaway.failed, 50, 'bash failed as often but only 5% of the time; create_pull_request failed half the time but less often');
	near(takeaway.failureShare, 0.25);
	near(takeaway.score, 0.6 * (0.25 / 0.4));
});

test('toolFailures: spellings of one tool are merged on its display name', async () => {
	const takeaway = (await shown([tools({ edit: 20, Edit: 20 }, { edit: 5, Edit: 5 })], 'toolFailures'))!;
	assert.equal(takeaway.tool, 'Edit File');
	assert.equal(takeaway.calls, 40);
	assert.equal(takeaway.failed, 10);
});

test('toolFailures: a tool called too rarely, or failing too rarely, gives no takeaway', async () => {
	assert.equal(await shown([tools({ deploy: TOOL_MIN_CALLS - 1 }, { deploy: TOOL_MIN_CALLS - 1 })], 'toolFailures'), undefined);
	assert.equal(await shown([tools({ bash: 1000 }, { bash: 100 })], 'toolFailures'), undefined);
	assert.equal(await shown([tools({ bash: 1000 }, {})], 'toolFailures'), undefined);
});

test('toolFailures: a tool named after an Object.prototype member reads no inherited call count', async () => {
	assert.equal(await shown([tools({}, { toString: 40, constructor: 40 })], 'toolFailures'), undefined);
});

// ── Mostly ask mode ──────────────────────────────────────────────────────────

function modes(modeUsage: Partial<SessionUsageAnalysis['modeUsage']>, editor = 'VS Code'): TakeawaySession {
	return own({ modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0, ...modeUsage } }, {}, { editor });
}

test('askOnly: applies when nearly every prompt was in ask mode', async () => {
	const takeaway = (await shown([modes({ ask: 95, agent: 5 })], 'askOnly'))!;
	assert.equal(takeaway.interactions, 100);
	near(takeaway.askShare, 0.95);
	// 5% in agent modes is two thirds of the way from the 15% limit to none at all.
	near(takeaway.score, 0.75 * (0.1 / 0.15));
});

test('askOnly: prompts in the desktop and IDE surfaces of the CLI agents count as agent work', async () => {
	for (const surface of ['cli', 'cliApp', 'claudeDesktop', 'claudeVsCode', 'plan', 'customAgent'] as const) {
		assert.equal(await shown([modes({ ask: 40, [surface]: 400 })], 'askOnly'), undefined, surface);
	}
});

test('askOnly: an editor that books every prompt as ask for want of a mode says nothing about asking', async () => {
	for (const editor of ['Visual Studio', 'Continue', 'Claude Desktop Cowork', 'Unknown']) {
		assert.equal(recordsAskMode(editor), false, editor);
		assert.equal(await shown([modes({ ask: 400 }, editor)], 'askOnly'), undefined, `${editor}: 400 prompts with no recorded mode`);
	}
	for (const editor of ['VS Code', 'VS Code Insiders', 'VSCodium', 'JetBrains', 'Eclipse']) {
		assert.equal(recordsAskMode(editor), true, editor);
		assert.ok(await shown([modes({ ask: 400 }, editor)], 'askOnly'), editor);
	}
	// Only the prompts with a recorded mode are counted: 40 asked in VS Code, 400 unknown elsewhere.
	const mixed = (await shown([modes({ ask: 40 }), modes({ ask: 400 }, 'Claude Desktop Cowork')], 'askOnly'))!;
	assert.equal(mixed.interactions, 40);
	// Agent prompts are a recorded mode in every editor.
	assert.equal(await shown([modes({ ask: 40 }), modes({ agent: 400 }, 'Visual Studio')], 'askOnly'), undefined);
});

test('askOnly: needs enough prompts', async () => {
	assert.equal(await shown([modes({ ask: ASK_MIN_INTERACTIONS - 1 })], 'askOnly'), undefined);
});

// ── Selection ────────────────────────────────────────────────────────────────

test('buildWrappedTakeaways: nothing to say gives an empty list', async () => {
	assert.deepEqual(await buildWrappedTakeaways([], OPTIONS), []);
	assert.deepEqual(await buildWrappedTakeaways([own(), own()], OPTIONS), []);
});

test('buildWrappedTakeaways: the strongest come first and at most three are shown', async () => {
	const sessions = [
		// corrections: 2 of 6 sessions, its full weight of 0.9.
		corrected(3), corrected(3),
		// askOnly: no agent prompts at all, its full weight of 0.75.
		modes({ ask: 60 }),
		// editRework: 40% reworked of the 50% at which it peaks, 0.56.
		edits('gpt-5.1', 100, 60),
		// toolFailures: 20% failing of the 40% at which it peaks, 0.3.
		tools({ deploy: 100 }, { deploy: 20 }),
		own(),
	];
	assert.deepEqual((await rankWrappedTakeaways(sessions, OPTIONS)).map(takeaway => takeaway.id), ['corrections', 'askOnly', 'editRework', 'toolFailures']);
	const takeaways = await buildWrappedTakeaways(sessions, OPTIONS);
	assert.equal(takeaways.length, MAX_TAKEAWAYS);
	assert.deepEqual(takeaways.map(takeaway => takeaway.id), ['corrections', 'askOnly', 'editRework']);
	assert.ok(takeaways.every((takeaway, index) => index === 0 || takeaway.score <= takeaways[index - 1].score));
	assert.ok(takeaways.every(takeaway => takeaway.score > 0 && takeaway.score <= 1));
});

test('buildWrappedTakeaways: sub-agent transcripts are left out of the patterns', async () => {
	const transcripts = many(4, () => ({ ...corrected(5), countsAsSession: false }));
	assert.deepEqual(await buildWrappedTakeaways(transcripts, OPTIONS), []);
	// And they are not part of the sessions a share is taken of: 1 of 1, not 1 of 5.
	near((await shown([...transcripts, corrected(5)], 'corrections'))!.score, 0.9);
});

/** A session whose log file is gone: its tokens were kept, its usage analysis was not. */
function retained(extra: Partial<SessionFileCache> = {}): TakeawaySession {
	const { session, ...rest } = own({}, extra);
	const { usageAnalysis: _gone, ...kept } = session;
	return { ...rest, session: kept };
}

test('buildWrappedTakeaways: sessions without a usage analysis are not what a share is taken of', async () => {
	// Two analysed sessions, both corrected, and forty whose logs are gone: 2 of 2, not 2 of 42.
	const logsGone = many(40, () => retained());
	near((await shown([corrected(3), corrected(3), ...logsGone], 'corrections'))!.score, 0.9);
	// Six analysed sessions that all repeat a request, among forty that cannot say: 6 of 6.
	const repeated = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index));
	near((await shown([...repeated, ...logsGone], 'repeatedPrompts'))!.score, 0.8);
	// Nor does what they cost dilute a cost found in the sessions that could be read.
	const expiries = breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000)));
	near((await shown([own(expiries, costing(100)), retained(costing(900))], 'cacheExpiry'))!.score, 0.69);
	// With nothing analysed there is nothing to say.
	assert.deepEqual(await buildWrappedTakeaways(logsGone, OPTIONS), []);
});

test('buildWrappedTakeaways: hands the thread back between its parts, and by default to the event loop', async () => {
	const sessions = [corrected(3), corrected(3), ...many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index))];
	let pauses = 0;
	const counted = await buildWrappedTakeaways(sessions, { ...OPTIONS, pause: async () => { pauses += 1; } });
	assert.ok(pauses >= 3, `${pauses} hand-overs`);
	// Something else the host has queued, as a click would be.
	let hostRan = false;
	setImmediate(() => { hostRan = true; });
	await buildWrappedTakeaways(sessions, OPTIONS);
	assert.equal(hostRan, false, 'with the hand-overs skipped, nothing else gets a turn');
	// Without a `pause` of its own it waits for real turns of the event loop, and finds the same.
	const { pause: _skipped, ...defaults } = OPTIONS;
	assert.deepEqual(await buildWrappedTakeaways(sessions, defaults), counted);
	assert.equal(hostRan, true, 'the host got its turn while the takeaways were worked out');
});

// ── The payload ──────────────────────────────────────────────────────────────

const BUILD: WrappedBuildOptions = { now: NOW, modelPricing: PRICING, toolNameMap: {}, localHour: ms => new Date(ms).getUTCHours() };

/** A session active on the given day, as the builder and the takeaways both read it. */
function input(day: string, usage: Partial<SessionUsageAnalysis>, file: string, more: Partial<WrappedSessionInput> = {}): WrappedSessionInput {
	const modelUsage = { 'model-b': { inputTokens: 500, outputTokens: 500, sessions: 1 } };
	const session: SessionFileCache = {
		tokens: 1000, interactions: 2, modelUsage, mtime: NOW.getTime(), usageAnalysis: analysis(usage),
		dailyRollups: { [day]: { tokens: 1000, actualTokens: 0, thinkingTokens: 0, interactions: 2, modelUsage } },
	};
	return { editor: 'VS Code', session, sessionFile: file, ...more };
}

const THREE_CORRECTIONS = { correctionCounts: { userCorrections: 3, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections: 0 } };

test('addWrappedTakeaways: each period gets the takeaways of the sessions that ended in it', async () => {
	const inputs = [input('2026-03-02', THREE_CORRECTIONS, '/logs/a.json'), input('2026-03-03', THREE_CORRECTIONS, '/logs/b.json'), input('2026-12-01', {}, '/logs/c.json')];
	const built = buildWrappedData(inputs, BUILD);
	assert.equal(built.periods.year.takeaways, undefined, 'the synchronous build does not work them out');
	const data = await addWrappedTakeaways(built, inputs, OPTIONS);
	assert.equal(data, built, 'the payload is completed in place');
	assert.deepEqual(data.periods.year.takeaways?.map(takeaway => takeaway.id), ['corrections']);
	const [takeaway] = data.periods.year.takeaways!;
	assert.ok(takeaway.id === 'corrections' && takeaway.corrections === 6 && takeaway.sessions === 2);
	assert.equal(takeaway.recent, false, 'nothing like it in the last 30 days, which is all its dashboard shows');
	assert.deepEqual(data.periods.last90.takeaways, [], 'the corrections were in March');
	assert.deepEqual(data.periods.last30.takeaways, []);
	const empty = await addWrappedTakeaways(buildWrappedData([], BUILD), [], OPTIONS);
	assert.deepEqual(empty.periods.year.takeaways, []);
});

test('addWrappedTakeaways: a takeaway is recent when the last 30 days show the pattern too', async () => {
	// Corrections in March and in December; edit rework only in March.
	const rework = { modelEfficiency: { 'gpt-5.1': { calls: 100, editTurns: 100, oneShotEditTurns: 50, retries: 50, selfCorrections: 0, editToolCalls: 100, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 } as ModelEfficiencyCounters } };
	const inputs = [
		input('2026-03-02', { ...THREE_CORRECTIONS, ...rework }, '/logs/a.json'),
		input('2026-12-01', THREE_CORRECTIONS, '/logs/b.json'), input('2026-12-02', THREE_CORRECTIONS, '/logs/c.json'),
	];
	const data = await addWrappedTakeaways(buildWrappedData(inputs, BUILD), inputs, OPTIONS);
	const recent = (id: 'year' | 'last90' | 'last30') => Object.fromEntries((data.periods[id].takeaways ?? []).map(takeaway => [takeaway.id, takeaway.recent]));
	assert.deepEqual(recent('year'), { corrections: true, editRework: false });
	assert.deepEqual(recent('last90'), { corrections: true });
	assert.deepEqual(recent('last30'), { corrections: true });
});

test('addWrappedTakeaways: a run of a scheduled automation is not a request the user typed again', async () => {
	const runs = (automation?: string) => many(REPEATED_MIN_SESSIONS, index => input(`2026-12-0${index + 1}`, { firstUserPrompt: DEPENDABOT_PROMPT }, `/logs/run-${index}.jsonl`, automation ? { automation } : {}));
	const typed = await addWrappedTakeaways(buildWrappedData(runs(), BUILD), runs(), OPTIONS);
	assert.deepEqual(typed.periods.last30.takeaways?.map(takeaway => takeaway.id), ['repeatedPrompts']);
	const scheduled = await addWrappedTakeaways(buildWrappedData(runs('Dependabot review'), BUILD), runs('Dependabot review'), OPTIONS);
	assert.deepEqual(scheduled.periods.last30.takeaways, []);
});

test('addWrappedTakeaways: a session the takeaways cannot read costs those slides, not the review', async () => {
	// A cache entry in a shape nobody expected: the list of cache breaks is not a list.
	const cacheBreakage = { breaks: 'corrupt', counts: { 'ttl-expiry': { breaks: 9, tokensRewritten: 5_000_000 } } };
	const inputs = [input('2026-03-02', { cacheBreakage } as never, '/logs/broken.jsonl'), input('2026-12-01', THREE_CORRECTIONS, '/logs/fine.json'), input('2026-12-02', THREE_CORRECTIONS, '/logs/fine-too.json')];
	const errors: unknown[] = [];
	const data = await addWrappedTakeaways(buildWrappedData(inputs, BUILD), inputs, { ...OPTIONS, onError: error => { errors.push(error); } });
	assert.equal(data.periods.year.totals.sessions, 3, 'the review itself is intact');
	assert.deepEqual(data.periods.year.takeaways, []);
	assert.equal(errors.length, 1, 'reported once: only the year holds the March session');
	assert.ok(errors[0] instanceof TypeError);
	assert.deepEqual(data.periods.last30.takeaways?.map(takeaway => takeaway.id), ['corrections'], 'a period without that session is not affected');
	// Without a listener the failure is still contained.
	const quiet = await addWrappedTakeaways(buildWrappedData(inputs, BUILD), inputs, OPTIONS);
	assert.deepEqual(quiet.periods.year.takeaways, []);
});
