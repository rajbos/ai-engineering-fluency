/**
 * Visual Studio session files sit inside repositories, so a crafted one must not take the CLI down
 * or keep the other sessions from being counted.
 */
import test, { after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { encode } from '@msgpack/msgpack';
import { processSessionFile } from '../helpers';
import { VS_SESSION_DECODE_BUDGET } from '../../../src/visualstudio';

// Not under os.tmpdir(): the shared safe file reader refuses to read session files there.
const root = fs.mkdtempSync(path.join(path.resolve(__dirname, '..'), 'vs-session-limits-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sessionsDir = path.join(root, '.vs', 'App', 'copilot-chat', 'abc', 'sessions');
fs.mkdirSync(sessionsDir, { recursive: true });

test('an over-limit Visual Studio session counts nothing, and a normal one next to it still counts', async () => {
	const crafted = path.join(sessionsDir, 'crafted');
	fs.writeFileSync(crafted, Buffer.concat([Buffer.from([1]), Buffer.alloc(VS_SESSION_DECODE_BUDGET.maxObjects + 1, 0x80)]));
	const normal = path.join(sessionsDir, 'normal');
	fs.writeFileSync(normal, Buffer.concat([
		Buffer.from([1]),
		encode({ TimeCreated: '2026-01-01T00:00:00Z' }),
		encode([0, { Content: [[0, { Content: 'a question about this code' }]], Model: { ModelId: 'gpt-4o' } }]),
		encode([0, { Content: [[0, { Content: 'an answer about that code' }]], Model: [0, { Id: 'gpt-4o' }] }]),
	]));

	const skipped = await processSessionFile(crafted);
	assert.equal(skipped?.tokens, 0);
	assert.equal(skipped?.interactions, 0);
	const counted = await processSessionFile(normal);
	assert.equal(counted?.interactions, 1);
	assert.ok((counted?.tokens ?? 0) > 0);
});
