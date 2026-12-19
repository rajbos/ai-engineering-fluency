/**
 * Sessions started by another session (Claude desktop `start_session` / `spawn_task` briefs,
 * `Agent` / `Task` subagents) are left out of Skill Suggestions: their first prompt was written
 * by an orchestrating agent, so look-alike briefs are not a task the user keeps typing.
 * All fixtures are synthetic.
 */
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { buildRepeatedTaskReport, buildRepeatedTaskReportInSlices, spawnedPromptKey, SPAWNED_PROMPT_KEY_LENGTH, type RepeatedTaskSessionSource } from '../repeatedTasks';
import { ClaudeCodeDataAccess } from '../claudecode';
import { ClaudeDesktopDataAccess } from '../claudedesktop';
import { ClaudeCodeAdapter, recordSpawnedSessionPrompt } from '../adapters/claudeCodeAdapter';
import { ClaudeDesktopAdapter } from '../adapters/claudeDesktopAdapter';
import { createEmptySessionUsageAnalysis, setFirstUserPrompt } from '../usageAnalysis';

const BRIEF_A = 'Repo: sample-project (extension in ext/, shared code in src/). Read AGENTS.md first. Branch from latest origin/main. '
	+ '1. Cost tiers shown twice in one band: keep the data in the cost panel and remove the repeated block.';
const BRIEF_B = 'Rename the tools tab in sample-project and move curation to the health view, keeping its tests. '
	+ 'Read AGENTS.md first and branch from latest origin/main.';
const WORKTREE_REMINDER = '<system-reminder>\nYou are operating in a git worktree.\nWorktree path: /work/trees/example\n</system-reminder>\n\n';

// ---------------------------------------------------------------------------
// spawnedPromptKey
// ---------------------------------------------------------------------------

test('spawnedPromptKey: the brief and the started session\'s first prompt share a key', () => {
	const key = spawnedPromptKey(BRIEF_A);
	assert.ok(key);
	// The started session's prompt carries injected context and the host's whitespace.
	assert.equal(spawnedPromptKey(WORKTREE_REMINDER + BRIEF_A.replace('. ', '.\n\n')), key);
});

test('spawnedPromptKey: covers only the prefix, so a truncated stored prompt still matches', () => {
	const stored = (WORKTREE_REMINDER + BRIEF_A).slice(0, WORKTREE_REMINDER.length + SPAWNED_PROMPT_KEY_LENGTH + 5);
	assert.equal(spawnedPromptKey(stored), spawnedPromptKey(BRIEF_A));
});

test('spawnedPromptKey: different briefs get different keys; short prompts get none', () => {
	assert.notEqual(spawnedPromptKey(BRIEF_A), spawnedPromptKey(BRIEF_B));
	assert.equal(spawnedPromptKey('fix the failing test please'), null);
	assert.equal(spawnedPromptKey(WORKTREE_REMINDER), null);
});

test('spawnedPromptKey: sibling briefs sharing a long preamble share a key (both were started by an agent)', () => {
	const sibling = BRIEF_A.replace('Cost tiers shown twice', 'Account budgets have two renderers');
	assert.equal(spawnedPromptKey(sibling), spawnedPromptKey(BRIEF_A));
});

test('stored first prompt: a long injected reminder does not push the brief out of the 500-character limit', () => {
	const longReminder = `<system-reminder>\n${'Linked sessions now: worker-session (running). '.repeat(10)}\n</system-reminder>\n\n`;
	assert.ok(longReminder.length > 440, 'fixture reminder is long enough to crowd out the brief');
	const analysis = createEmptySessionUsageAnalysis();
	setFirstUserPrompt(analysis, longReminder + BRIEF_A);
	assert.ok(analysis.firstUserPrompt);
	assert.equal(analysis.firstUserPrompt.includes('system-reminder'), false);
	assert.equal(spawnedPromptKey(analysis.firstUserPrompt), spawnedPromptKey(BRIEF_A));
});

// ---------------------------------------------------------------------------
// recordSpawnedSessionPrompt
// ---------------------------------------------------------------------------

test('recordSpawnedSessionPrompt: records session and subagent briefs, once each', () => {
	const analysis = createEmptySessionUsageAnalysis();
	recordSpawnedSessionPrompt(analysis, 'mcp__ccd_session__start_session', { title: 't', prompt: BRIEF_A });
	recordSpawnedSessionPrompt(analysis, 'mcp__ccd_session__spawn_task', { title: 't', prompt: BRIEF_A });
	recordSpawnedSessionPrompt(analysis, 'Agent', { description: 'd', prompt: BRIEF_B });
	assert.deepEqual(analysis.spawnedSessionPromptKeys, [spawnedPromptKey(BRIEF_A), spawnedPromptKey(BRIEF_B)]);
});

test('recordSpawnedSessionPrompt: ignores other tools, missing or short briefs', () => {
	const analysis = createEmptySessionUsageAnalysis();
	recordSpawnedSessionPrompt(analysis, 'Bash', { prompt: BRIEF_A });
	recordSpawnedSessionPrompt(analysis, 'mcp__other__start_sessions', { prompt: BRIEF_A });
	recordSpawnedSessionPrompt(analysis, 'Agent', { prompt: 'short' });
	recordSpawnedSessionPrompt(analysis, 'Agent', { prompt: 42 });
	recordSpawnedSessionPrompt(analysis, 'Agent', null);
	assert.equal(analysis.spawnedSessionPromptKeys, undefined);
});

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

function orchestratorLines(): string[] {
	const usage = { input_tokens: 10, output_tokens: 20 };
	return [
		{ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'Review the layout and split the work into sessions' } },
		{ type: 'assistant', timestamp: '2026-01-01T00:00:01.000Z', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-4-5', usage,
			content: [
				{ type: 'tool_use', id: 't1', name: 'mcp__ccd_session__start_session', input: { title: 'Cost tiers', prompt: BRIEF_A } },
				{ type: 'tool_use', id: 't2', name: 'Agent', input: { description: 'Rename', prompt: BRIEF_B } },
			] } },
	].map(l => JSON.stringify(l));
}

async function withTempSession<T>(lines: string[], fn: (file: string) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(__dirname, 'spawned-sessions-'));
	const projectDir = path.join(dir, 'projects', 'proj');
	fs.mkdirSync(projectDir, { recursive: true });
	const file = path.join(projectDir, 'session.jsonl');
	fs.writeFileSync(file, lines.join('\n') + '\n');
	const previous = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = dir;
	try { return await fn(file); }
	finally {
		if (previous === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = previous; }
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

test('Claude Code adapter: an orchestrator session records the briefs it started sessions with', async () => {
	await withTempSession(orchestratorLines(), async file => {
		const analysis = await new ClaudeCodeAdapter(new ClaudeCodeDataAccess()).analyzeUsage(file, { modelPricing: {}, toolNameMap: {} } as never);
		assert.deepEqual(analysis.spawnedSessionPromptKeys, [spawnedPromptKey(BRIEF_A), spawnedPromptKey(BRIEF_B)]);
	});
});

test('Claude Desktop adapter: an orchestrator session records the briefs it started sessions with', async () => {
	await withTempSession(orchestratorLines(), async file => {
		const adapter = new ClaudeDesktopAdapter(new ClaudeDesktopDataAccess(() => []), () => false, () => '', () => 0);
		const analysis = await adapter.analyzeUsage(file, { modelPricing: {}, toolNameMap: {} } as never);
		assert.deepEqual(analysis.spawnedSessionPromptKeys, [spawnedPromptKey(BRIEF_A), spawnedPromptKey(BRIEF_B)]);
	});
});

// ---------------------------------------------------------------------------
// Repeated-task report
// ---------------------------------------------------------------------------

function source(file: string, firstUserPrompt: string, extra: Partial<RepeatedTaskSessionSource> = {}): RepeatedTaskSessionSource {
	return { file, firstUserPrompt, mtime: Date.parse('2026-01-02T00:00:00Z'), lastInteraction: '2026-01-02T00:00:00Z', ...extra };
}

test('buildRepeatedTaskReport: sessions an orchestrator started do not form a suggestion', () => {
	// Sibling briefs from one orchestrator: a shared preamble, different findings.
	const sibling = BRIEF_A.replace('Cost tiers shown twice in one band', 'Account budgets rendered twice in one band');
	const sources = [
		source('/s/orchestrator.jsonl', 'Review the layout and split the work into sessions',
			{ spawnedPromptKeys: [spawnedPromptKey(BRIEF_A)!] }),
		source('/s/child-a.jsonl', WORKTREE_REMINDER + BRIEF_A),
		source('/s/child-b.jsonl', WORKTREE_REMINDER + sibling),
	];
	// Without the orchestrator's keys, the two look-alike briefs cluster as a repeated task.
	assert.equal(buildRepeatedTaskReport(sources.slice(1))?.clusters.length, 1);
	assert.equal(buildRepeatedTaskReport(sources), undefined);
});

test('buildRepeatedTaskReport: hand-typed repeats still cluster and the excluded count is reported', () => {
	const typed = 'Run the release checklist for the extension and bump the version in package.json';
	const report = buildRepeatedTaskReport([
		source('/s/orchestrator.jsonl', 'Review the layout and split the work into sessions', { spawnedPromptKeys: [spawnedPromptKey(BRIEF_A)!] }),
		source('/s/child-a.jsonl', WORKTREE_REMINDER + BRIEF_A),
		source('/s/typed-1.jsonl', typed),
		source('/s/typed-2.jsonl', typed),
	]);
	assert.ok(report);
	assert.equal(report.clusters.length, 1);
	assert.deepEqual(report.clusters[0].sessions.map(s => s.file).sort(), ['/s/typed-1.jsonl', '/s/typed-2.jsonl']);
	assert.equal(report.spawnedSessionsExcluded, 1);
	assert.equal(report.sessionsScanned, 3, 'the started session is not counted as scanned');
});

test('buildRepeatedTaskReportInSlices: leaves started sessions out the same way', async () => {
	const sources = [
		source('/s/orchestrator.jsonl', 'Review the layout and split the work into sessions',
			{ spawnedPromptKeys: [spawnedPromptKey(BRIEF_A)!, spawnedPromptKey(BRIEF_B)!] }),
		source('/s/child-a.jsonl', WORKTREE_REMINDER + BRIEF_A),
		source('/s/child-b.jsonl', WORKTREE_REMINDER + BRIEF_B),
	];
	assert.equal(await buildRepeatedTaskReportInSlices(sources, async () => {}), undefined);
});
