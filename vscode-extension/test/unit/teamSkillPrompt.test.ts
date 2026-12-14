import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as vscode from 'vscode';
import {
	createTeamSkillCandidatePrompt,
	quotePromptForNotification,
	TEAM_SKILL_DISMISSED_KEY,
	teamSkillPromptMessage,
	withDismissedId,
} from '../../src/teamSkillPrompt';
import type { TeamSkillCandidateMatch } from '../../../src/teamSkillCandidates';

const mock = (vscode as any).__mock;

function match(id: string, prompt = 'run the full test suite and fix all failures', teammates = 3): TeamSkillCandidateMatch {
	return {
		id, teammates, teamSessions: 10,
		cluster: { representativePrompt: prompt, sessionCount: 4, repositories: [], sessions: [], sharedKeywords: ['fix', 'run', 'suite', 'test'], examplePrompts: ['fix the failing tests'] },
	};
}

function fakeContext(dismissed?: string[]) {
	const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'team-skill-prompt-'));
	const state = new Map<string, unknown>(dismissed ? [[TEAM_SKILL_DISMISSED_KEY, dismissed]] : []);
	const context = {
		globalStorageUri: { fsPath: storage },
		globalState: {
			get: (key: string, fallback?: unknown) => state.has(key) ? state.get(key) : fallback,
			update: async (key: string, value: unknown) => { state.set(key, value); },
		},
	} as unknown as vscode.ExtensionContext;
	return { context, state, cleanup: () => fs.rmSync(storage, { recursive: true, force: true }) };
}

async function withCommandSpy(run: (calls: unknown[][]) => Promise<void>): Promise<void> {
	const commands = vscode.commands as any;
	const original = commands.executeCommand;
	const calls: unknown[][] = [];
	commands.executeCommand = async (...args: unknown[]) => { calls.push(args); };
	try { await run(calls); } finally { commands.executeCommand = original; }
}

test('quotePromptForNotification: one line, capped with an ellipsis', () => {
	assert.equal(quotePromptForNotification('  fix\n the   tests '), 'fix the tests');
	const long = quotePromptForNotification('x'.repeat(200));
	assert.equal(long.length, 80);
	assert.ok(long.endsWith('…'));
});

test('withDismissedId: appends once, most recent last, capped', () => {
	assert.deepEqual(withDismissedId(['a', 'b'], 'a'), ['b', 'a']);
	const many = Array.from({ length: 250 }, (_, i) => `id${i}`);
	const capped = withDismissedId(many, 'new');
	assert.equal(capped.length, 200);
	assert.equal(capped[capped.length - 1], 'new');
});

test('teamSkillPromptMessage: quotes the prompt and counts teammates', () => {
	mock.setLanguage('en');
	assert.equal(teamSkillPromptMessage(match('a', 'fix the tests', 4)),
		'You often start sessions with \u201cfix the tests\u201d, and 4 teammates repeat the same task. Turn it into a skill everyone can reuse?');
});

test('team skill prompt: "Draft skill" drafts the skill prompt in a new agent chat and remembers the candidate', async () => {
	mock.reset();
	const { context, state, cleanup } = fakeContext(['dismissed1']);
	try {
		await withCommandSpy(async (calls) => {
			mock.setNextPick('Draft skill');
			await createTeamSkillCandidatePrompt(context, () => undefined)([match('dismissed1'), match('next')]);
			assert.equal(mock.state.lastInfoMessages.length, 1);
			assert.match(mock.state.lastInfoMessages[0], /3 teammates/);
			assert.deepEqual(state.get(TEAM_SKILL_DISMISSED_KEY), ['dismissed1', 'next']);
			assert.equal(calls.length, 1);
			const [command, args] = calls[0] as [string, { query: string; isPartialQuery: boolean; mode: string }];
			assert.equal(command, 'workbench.action.chat.open');
			assert.equal(args.isPartialQuery, true, 'drafted for review, never submitted');
			assert.equal(args.mode, 'agent');
			assert.match(args.query, /reusable agent skill/);
			assert.match(args.query, /run the full test suite/);
		});
	} finally { cleanup(); mock.reset(); }
});

test('team skill prompt: rate-limited by the shared budget, and "Not this task" dismisses without drafting', async () => {
	mock.reset();
	const { context, state, cleanup } = fakeContext();
	try {
		await withCommandSpy(async (calls) => {
			const prompt = createTeamSkillCandidatePrompt(context, () => undefined);
			mock.setNextPick('Not this task');
			await prompt([match('a')]);
			assert.deepEqual(state.get(TEAM_SKILL_DISMISSED_KEY), ['a']);
			assert.equal(calls.length, 0);
			mock.setNextPick('Draft skill');
			await prompt([match('b')]);
			assert.equal(mock.state.lastInfoMessages.length, 1, 'the second prompt the same day is held back');
		});
	} finally { cleanup(); mock.reset(); }
});

test('team skill prompt: closing it records nothing; the setting turns it off', async () => {
	mock.reset();
	const closed = fakeContext();
	const off = fakeContext();
	try {
		mock.setNextPick(undefined);
		await createTeamSkillCandidatePrompt(closed.context, () => undefined)([match('a')]);
		assert.equal(closed.state.get(TEAM_SKILL_DISMISSED_KEY), undefined);
		mock.reset();
		mock.setConfig({ 'aiEngineeringFluency.teamSkillCandidates.notificationsEnabled': false });
		await createTeamSkillCandidatePrompt(off.context, () => undefined)([match('a')]);
		assert.deepEqual(mock.state.lastInfoMessages, []);
	} finally { closed.cleanup(); off.cleanup(); mock.reset(); }
});
