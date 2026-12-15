import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	ASK_MIN_INTERACTIONS, CACHE_MIN_BREAKS, CORRECTIONS_MIN, EDIT_MIN_TURNS, MAX_TAKEAWAYS, REPEATED_MIN_SESSIONS, TOOL_MIN_CALLS,
	buildWrappedTakeaways, rankWrappedTakeaways, type TakeawayOptions, type TakeawaySession,
} from '../wrappedTakeaways';
import type { CacheBreak, CacheBreakCause } from '../cacheBreakage';
import type { ModelEfficiencyCounters, SessionFileCache, SessionUsageAnalysis } from '../types';
import type { WrappedTakeaway, WrappedTakeawayId } from '../wrappedData';

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const OPTIONS: TakeawayOptions = {
	now: NOW,
	// Cache reads at a tenth of the input price, cache writes above it, as Anthropic prices them.
	modelPricing: { 'model-a': { inputCostPerMillion: 3, outputCostPerMillion: 15, cachedInputCostPerMillion: 0.3, cacheCreationCostPerMillion: 3.75, cacheCreation1hCostPerMillion: 6 } },
	toolNameMap: { edit: 'Edit File', Edit: 'Edit File', web_fetch: 'Fetch Web Page' },
	periodCostUsd: 100,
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

function many<T>(count: number, make: (index: number) => T): T[] {
	return Array.from({ length: count }, (_, index) => make(index));
}

function find<Id extends WrappedTakeawayId>(takeaways: readonly WrappedTakeaway[], id: Id): Extract<WrappedTakeaway, { id: Id }> | undefined {
	return takeaways.find((takeaway): takeaway is Extract<WrappedTakeaway, { id: Id }> => takeaway.id === id);
}

function near(actual: number, expected: number, message?: string): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `expected ${actual} to be ${expected}`);
}

// ── Prompt cache expiry ──────────────────────────────────────────────────────

function cacheBreak(cause: CacheBreakCause, tokensRewritten: number, ttlMs = 5 * 60 * 1000, model = 'model-a'): CacheBreak {
	return { turnIndex: 1, cause, model, tokensRewritten, gapMs: ttlMs * 2, ttlMs };
}

/** A session's cache breakage: the listed breaks and counts for them (or `counted`, when the list is capped). */
function breakage(breaks: CacheBreak[], counted?: { breaks: number; tokensRewritten: number }): Partial<SessionUsageAnalysis> {
	const counts = {
		'model-switch': { breaks: 0, tokensRewritten: 0 }, compaction: { breaks: 0, tokensRewritten: 0 },
		'ttl-expiry': { breaks: 0, tokensRewritten: 0 }, 'prefix-invalidated': { breaks: 0, tokensRewritten: 0 },
	};
	for (const item of breaks) {
		counts[item.cause].breaks += 1;
		counts[item.cause].tokensRewritten += item.tokensRewritten;
	}
	if (counted) { counts['ttl-expiry'] = counted; }
	return { cacheBreakage: { breaks, counts, tokensWritten: 0, peakContextTokens: 0, rewriteFactor: 1 } };
}

test('cacheExpiry: counts the returns after the cache expired and prices the re-write over a cache read', () => {
	const sessions = [
		own(breakage([cacheBreak('ttl-expiry', 400_000), cacheBreak('ttl-expiry', 300_000), cacheBreak('ttl-expiry', 100_000)])),
		own(breakage([cacheBreak('ttl-expiry', 100_000), cacheBreak('ttl-expiry', 100_000)])),
		own(),
	];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'cacheExpiry');
	assert.ok(takeaway);
	assert.equal(takeaway.breaks, 5);
	assert.equal(takeaway.sessions, 2, 'only the sessions that had an expiry');
	assert.equal(takeaway.tokensRewritten, 1_000_000);
	// 1M tokens written at $3.75/M instead of read at $0.30/M.
	near(takeaway.extraCostUsd, 3.45);
	// $3.45 of a $100 period is 3.45% of the spend, against the 5% at which it is as strong as it gets.
	near(takeaway.score, 0.69);
});

test('cacheExpiry: a one-hour cache is priced at the one-hour write rate', () => {
	const hour = 60 * 60 * 1000;
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000, hour))))];
	// 1M tokens at $6/M instead of $0.30/M.
	near(find(buildWrappedTakeaways(sessions, OPTIONS), 'cacheExpiry')!.extraCostUsd, 5.7);
});

test('cacheExpiry: other causes of a cache break are not counted', () => {
	const sessions = [own(breakage([
		...many(CACHE_MIN_BREAKS, () => cacheBreak('model-switch', 400_000)),
		cacheBreak('compaction', 900_000), cacheBreak('prefix-invalidated', 900_000),
	]))];
	assert.equal(find(buildWrappedTakeaways(sessions, OPTIONS), 'cacheExpiry'), undefined);
});

test('cacheExpiry: needs enough breaks and enough tokens', () => {
	const fewBreaks = [own(breakage(many(CACHE_MIN_BREAKS - 1, () => cacheBreak('ttl-expiry', 900_000))))];
	assert.equal(find(buildWrappedTakeaways(fewBreaks, OPTIONS), 'cacheExpiry'), undefined);
	const smallBreaks = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 1000))))];
	assert.equal(find(buildWrappedTakeaways(smallBreaks, OPTIONS), 'cacheExpiry'), undefined);
});

test('cacheExpiry: the cost of a capped break list is scaled to the counted tokens', () => {
	// The list holds 1M tokens of breaks, the session's counts say 2M were written again.
	const listed = many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 200_000));
	const takeaway = find(buildWrappedTakeaways([own(breakage(listed, { breaks: 10, tokensRewritten: 2_000_000 }))], OPTIONS), 'cacheExpiry')!;
	assert.equal(takeaway.breaks, 10);
	assert.equal(takeaway.tokensRewritten, 2_000_000);
	near(takeaway.extraCostUsd, 6.9);
});

test('cacheExpiry: a model without a price still counts, with no cost and the lowest score', () => {
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 300_000, undefined, 'private-model'))))];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'cacheExpiry')!;
	assert.equal(takeaway.extraCostUsd, 0);
	near(takeaway.score, 0.2);
});

test('cacheExpiry: a model named after an Object.prototype member is skipped, not priced', () => {
	const sessions = [own(breakage(many(CACHE_MIN_BREAKS, () => cacheBreak('ttl-expiry', 300_000, undefined, '__proto__'))))];
	assert.equal(find(buildWrappedTakeaways(sessions, OPTIONS), 'cacheExpiry')!.extraCostUsd, 0);
	assert.equal(({} as Record<string, unknown>).inputTokens, undefined, 'Object.prototype is untouched');
});

// ── Corrections ──────────────────────────────────────────────────────────────

function corrected(userCorrections: number, repository?: string, escalatedUserCorrections = 0): TakeawaySession {
	const correctionCounts = { userCorrections, editRetries: 0, editSelfCorrections: 0, toolErrors: 0, toolErrorsRetried: 0, agentSelfCorrections: 0, escalatedUserCorrections };
	return own({ correctionCounts }, repository ? { repository } : {});
}

test('corrections: sums the corrections, the sessions they happened in and the escalations', () => {
	const sessions = [corrected(3, undefined, 1), corrected(2), corrected(0), own(), own(), own(), own(), own(), own(), own()];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'corrections')!;
	assert.equal(takeaway.corrections, 5);
	assert.equal(takeaway.sessions, 2);
	assert.equal(takeaway.escalated, 1);
	assert.equal(takeaway.topRepository, null, 'no session had a repository');
	// 2 of 10 sessions is past the 15% at which the takeaway is as strong as it gets: its full weight.
	near(takeaway.score, 0.9);
});

test('corrections: names the repository most of them happened in, across spellings of its URL', () => {
	const sessions = [
		corrected(3, 'https://github.com/acme/shop.git'), corrected(2, 'git@github.com:acme/shop.git'),
		corrected(3, 'https://github.com/acme/docs'), corrected(2, 'https://github.com/acme/tools'),
	];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'corrections')!;
	assert.deepEqual(takeaway.topRepository, { name: 'acme/shop', share: 0.5 });
});

test('corrections: no repository is named when none holds enough of them', () => {
	const repositories = ['a', 'b', 'c', 'd', 'e'].map(name => `https://github.com/acme/${name}`);
	const takeaway = find(buildWrappedTakeaways(repositories.map(repository => corrected(2, repository)), OPTIONS), 'corrections')!;
	assert.equal(takeaway.corrections, 10);
	assert.equal(takeaway.topRepository, null, 'each repository has a fifth of the corrections');
});

test('corrections: below the minimum there is no takeaway', () => {
	assert.equal(find(buildWrappedTakeaways([corrected(CORRECTIONS_MIN - 1)], OPTIONS), 'corrections'), undefined);
});

// ── Repeated prompts ─────────────────────────────────────────────────────────

const DEPENDABOT_PROMPT = 'review the open dependabot pull requests and merge the green ones';
const RELEASE_PROMPT = 'prepare the release notes for the next version of the extension';

function prompted(firstUserPrompt: string, day: number, more: Partial<TakeawaySession> = {}): TakeawaySession {
	return own({ firstUserPrompt }, { lastInteraction: new Date(Date.UTC(2026, 10, day, 9)).toISOString() }, more);
}

test('repeatedPrompts: counts the sessions that opened with a request made at least three times', () => {
	const sessions = [
		...many(4, index => prompted(DEPENDABOT_PROMPT, 2 + index * 7)),
		...many(3, () => prompted(RELEASE_PROMPT, 5)),
		// Made twice: repeated, but not often enough to count.
		...many(2, () => prompted('explain how the session cache is invalidated after a schema change', 6)),
		prompted('a one-off question about the build pipeline and its caching', 7),
	];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'repeatedPrompts')!;
	assert.equal(takeaway.requests, 2);
	assert.equal(takeaway.sessions, 7);
	assert.equal(takeaway.recurring, 1, 'the weekly one; three sessions on one day are not a rhythm');
	// 7 of 10 sessions: past the 20% at which the takeaway is as strong as it gets.
	near(takeaway.score, 0.8);
});

test('repeatedPrompts: runs of a scheduled automation are not requests the user typed', () => {
	const typed = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index));
	assert.ok(find(buildWrappedTakeaways(typed, OPTIONS), 'repeatedPrompts'));
	const automated = many(REPEATED_MIN_SESSIONS, index => prompted(DEPENDABOT_PROMPT, 1 + index, { automation: 'Dependabot review' }));
	assert.equal(find(buildWrappedTakeaways(automated, OPTIONS), 'repeatedPrompts'), undefined);
	const claudeScheduled = many(REPEATED_MIN_SESSIONS, index => prompted(`<scheduled-task name="nightly" file="x">${DEPENDABOT_PROMPT}</scheduled-task>`, 1 + index));
	assert.equal(find(buildWrappedTakeaways(claudeScheduled, OPTIONS), 'repeatedPrompts'), undefined);
});

test('repeatedPrompts: too few repeated sessions give no takeaway', () => {
	const sessions = many(REPEATED_MIN_SESSIONS - 1, index => prompted(DEPENDABOT_PROMPT, 1 + index));
	assert.equal(find(buildWrappedTakeaways(sessions, OPTIONS), 'repeatedPrompts'), undefined);
});

// ── Edit rework ──────────────────────────────────────────────────────────────

function edits(model: string, editTurns: number, oneShotEditTurns: number): TakeawaySession {
	const counters = { calls: editTurns, editTurns, oneShotEditTurns, retries: editTurns - oneShotEditTurns, selfCorrections: 0, editToolCalls: editTurns, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cost: 0 } as ModelEfficiencyCounters;
	return own({ modelEfficiency: { [model]: counters } });
}

test('editRework: the share of edit turns that were not one-shot, and the families furthest apart', () => {
	const sessions = [edits('claude-opus-4.5', 60, 30), edits('claude-opus-4.6', 40, 20), edits('gpt-5.1', 100, 90), edits('gemini-2.5-pro', 10, 0)];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'editRework')!;
	assert.equal(takeaway.editTurns, 210);
	near(takeaway.reworkedShare, 70 / 210);
	assert.deepEqual(takeaway.best, { name: 'GPT', oneShotShare: 0.9 });
	assert.deepEqual(takeaway.worst, { name: 'Claude Opus', oneShotShare: 0.5 }, 'both Opus versions count as one family; Gemini has too few edit turns to compare');
	near(takeaway.score, 0.7 * ((70 / 210) / 0.5));
});

test('editRework: no families are named when they are close together or only one has enough edit turns', () => {
	const close = find(buildWrappedTakeaways([edits('claude-opus-4.5', 100, 60), edits('gpt-5.1', 100, 70)], OPTIONS), 'editRework')!;
	assert.equal(close.best, null);
	assert.equal(close.worst, null);
	const single = find(buildWrappedTakeaways([edits('claude-opus-4.5', 100, 60)], OPTIONS), 'editRework')!;
	assert.equal(single.best, null);
	near(single.reworkedShare, 0.4);
});

test('editRework: a family with a sliver of the edit turns, or no model name, is not compared', () => {
	// 60 edit turns is enough on its own, but under 5% of the 2,060 here: an afternoon's experiment.
	const sessions = [edits('claude-opus-4.5', 1000, 600), edits('gpt-5.1', 1000, 620), edits('deepseek-v4-flash', 60, 0), edits('unknown', 400, 400)];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'editRework')!;
	assert.equal(takeaway.editTurns, 2460, 'turns without a model name still count towards the share');
	assert.equal(takeaway.best, null, 'the two families left are 2 points apart');
	assert.equal(takeaway.worst, null);
});

test('editRework: needs enough edit turns and enough of them reworked', () => {
	assert.equal(find(buildWrappedTakeaways([edits('gpt-5.1', EDIT_MIN_TURNS - 1, 0)], OPTIONS), 'editRework'), undefined);
	assert.equal(find(buildWrappedTakeaways([edits('gpt-5.1', 100, 80)], OPTIONS), 'editRework'), undefined, '20% reworked is under the 25% it takes');
});

// ── Tool failures ────────────────────────────────────────────────────────────

function tools(completedByTool: Record<string, number>, failuresByTool: Record<string, number>): TakeawaySession {
	return own({ toolCalls: { total: 0, byTool: {}, completedByTool, failuresByTool } });
}

test('toolFailures: the tool with the most failed calls among those that fail often', () => {
	const sessions = [
		tools({ web_fetch: 100, create_pull_request: 40, bash: 1000 }, { web_fetch: 30, create_pull_request: 20, bash: 50 }),
		tools({ web_fetch: 100 }, { web_fetch: 20 }),
	];
	const takeaway = find(buildWrappedTakeaways(sessions, OPTIONS), 'toolFailures')!;
	assert.equal(takeaway.tool, 'Fetch Web Page', 'by its display name');
	assert.equal(takeaway.calls, 200);
	assert.equal(takeaway.failed, 50, 'bash failed as often but only 5% of the time; create_pull_request failed half the time but less often');
	near(takeaway.failureShare, 0.25);
	near(takeaway.score, 0.6 * (0.25 / 0.4));
});

test('toolFailures: spellings of one tool are merged on its display name', () => {
	const takeaway = find(buildWrappedTakeaways([tools({ edit: 20, Edit: 20 }, { edit: 5, Edit: 5 })], OPTIONS), 'toolFailures')!;
	assert.equal(takeaway.tool, 'Edit File');
	assert.equal(takeaway.calls, 40);
	assert.equal(takeaway.failed, 10);
});

test('toolFailures: a tool called too rarely, or failing too rarely, gives no takeaway', () => {
	assert.equal(find(buildWrappedTakeaways([tools({ deploy: TOOL_MIN_CALLS - 1 }, { deploy: TOOL_MIN_CALLS - 1 })], OPTIONS), 'toolFailures'), undefined);
	assert.equal(find(buildWrappedTakeaways([tools({ bash: 1000 }, { bash: 100 })], OPTIONS), 'toolFailures'), undefined);
	assert.equal(find(buildWrappedTakeaways([tools({ bash: 1000 }, {})], OPTIONS), 'toolFailures'), undefined);
});

// ── Mostly ask mode ──────────────────────────────────────────────────────────

function modes(modeUsage: Partial<SessionUsageAnalysis['modeUsage']>): TakeawaySession {
	return own({ modeUsage: { ask: 0, agent: 0, plan: 0, customAgent: 0, cli: 0, ...modeUsage } });
}

test('askOnly: applies when nearly every prompt was in ask mode', () => {
	const takeaway = find(buildWrappedTakeaways([modes({ ask: 95, agent: 5 })], OPTIONS), 'askOnly')!;
	assert.equal(takeaway.interactions, 100);
	near(takeaway.askShare, 0.95);
	// 5% in agent modes is two thirds of the way from the 15% limit to none at all.
	near(takeaway.score, 0.75 * (0.1 / 0.15));
});

test('askOnly: prompts in the desktop and IDE surfaces of the CLI agents count as agent work', () => {
	for (const surface of ['cli', 'cliApp', 'claudeDesktop', 'claudeVsCode', 'plan', 'customAgent'] as const) {
		assert.equal(find(buildWrappedTakeaways([modes({ ask: 40, [surface]: 400 })], OPTIONS), 'askOnly'), undefined, surface);
	}
});

test('askOnly: needs enough prompts', () => {
	assert.equal(find(buildWrappedTakeaways([modes({ ask: ASK_MIN_INTERACTIONS - 1 })], OPTIONS), 'askOnly'), undefined);
});

// ── Selection ────────────────────────────────────────────────────────────────

test('buildWrappedTakeaways: nothing to say gives an empty list', () => {
	assert.deepEqual(buildWrappedTakeaways([], OPTIONS), []);
	assert.deepEqual(buildWrappedTakeaways([own(), own()], OPTIONS), []);
});

test('buildWrappedTakeaways: the strongest come first and at most three are shown', () => {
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
	assert.deepEqual(rankWrappedTakeaways(sessions, OPTIONS).map(takeaway => takeaway.id), ['corrections', 'askOnly', 'editRework', 'toolFailures']);
	const takeaways = buildWrappedTakeaways(sessions, OPTIONS);
	assert.equal(takeaways.length, MAX_TAKEAWAYS);
	assert.deepEqual(takeaways.map(takeaway => takeaway.id), ['corrections', 'askOnly', 'editRework']);
	assert.ok(takeaways.every((takeaway, index) => index === 0 || takeaway.score <= takeaways[index - 1].score));
	assert.ok(takeaways.every(takeaway => takeaway.score > 0 && takeaway.score <= 1));
});

test('buildWrappedTakeaways: sub-agent transcripts are left out', () => {
	const transcripts = many(4, () => ({ ...corrected(5), countsAsSession: false }));
	assert.deepEqual(buildWrappedTakeaways(transcripts, OPTIONS), []);
	// And they are not part of the sessions a share is taken of: 1 of 1, not 1 of 5.
	near(find(buildWrappedTakeaways([...transcripts, corrected(5)], OPTIONS), 'corrections')!.score, 0.9);
});
