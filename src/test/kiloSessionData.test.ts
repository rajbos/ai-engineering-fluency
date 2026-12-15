import test from 'node:test';
import assert from 'node:assert/strict';
import { KiloDataAccess } from '../kilo';

const SESSION = 'kilo.db#ses_test';

function sessionData(messages: any[]) {
	const kilo = new KiloDataAccess(null as any);
	kilo.getKiloMessagesForSession = async () => messages;
	return kilo.getKiloSessionData(SESSION);
}

const user = (id: string, created?: unknown) => ({ id, role: 'user', time: { created } });
const reply = (id: string, parentID: string, model: object) => ({
	id, parentID, role: 'assistant', tokens: { total: 10, output: 2, reasoning: 0 }, ...model,
});

test('getKiloSessionData: uses the first message\'s numeric creation time', async () => {
	const first = Date.UTC(2026, 0, 1);
	const result = await sessionData([user('u1', first), user('u2', first + 60_000)]);
	assert.equal(result.timestamp, first);
});

for (const [label, messages] of [
	['an unparseable string', [user('u1', 'not a date')]],
	['a non-finite number', [user('u1', Number.NaN)]],
	['a missing creation time', [{ id: 'u1', role: 'user' }]],
	['an empty session', []],
] as Array<[string, any[]]>) {
	test(`getKiloSessionData: falls back to the current time for ${label}`, async (t) => {
		const now = Date.UTC(2026, 5, 1);
		t.mock.method(Date, 'now', () => now);
		assert.equal((await sessionData(messages)).timestamp, now);
	});
}

test('getKiloSessionData: counts one interaction per user turn for the first model that replied', async () => {
	const result = await sessionData([
		user('u1'),
		reply('a1', 'u1', { modelID: 'model-a' }),
		reply('a2', 'u1', { modelID: 'model-b' }),
		user('u2'),
		reply('a3', 'u2', { model: { modelID: 'model-a' } }),
		user('u3'),
		reply('a4', 'u3', {}),
		user('u4'), // never answered: a session interaction, but no model's
	]);
	assert.equal(result.interactions, 4);
	assert.equal(result.modelUsage['model-a'].interactions, 2);
	assert.deepEqual(Object.keys(result.modelUsage).sort(), ['model-a', 'unknown']); // model-b never replied first
	assert.equal(result.modelUsage['unknown'].interactions, 1);
});

test('getKiloSessionData: skips unsafe model names without losing the safe ones', async () => {
	const result = await sessionData([
		user('u1'),
		reply('a1', 'u1', { modelID: '__proto__' }),
		user('u2'),
		reply('a2', 'u2', { modelID: 'constructor' }),
		user('u3'),
		reply('a3', 'u3', { modelID: 'model-a' }),
	]);
	assert.deepEqual(Object.keys(result.modelUsage), ['model-a']);
	assert.equal(result.modelUsage['model-a'].interactions, 1);
	assert.equal(({} as any).interactions, undefined);
});
