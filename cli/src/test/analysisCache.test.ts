/**
 * Full usage analyses of recent sessions persist between CLI runs, so a warm run does not
 * re-read and re-analyse them. Every test points the home directory at a temp folder.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { disableCache, getCachedAnalysis, loadCache, saveCache, setCachedAnalysis } from '../cliCache';
import { ANALYSIS_CACHE_MAX_AGE_MS } from '../analysisCache';
import { createEmptySessionUsageAnalysis } from '../../../src/usageAnalysis';

function useTempHome(t: TestContext): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-analysis-cache-'));
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	t.after(() => {
		process.env.HOME = saved.HOME;
		process.env.USERPROFILE = saved.USERPROFILE;
		fs.rmSync(home, { recursive: true, force: true });
	});
	return path.join(home, '.ai-engineering-fluency', 'cli-analysis-cache.json');
}

function analysis() {
	const result = createEmptySessionUsageAnalysis();
	result.toolCalls.total = 3;
	result.firstUserPrompt = 'a private first prompt';
	return result;
}

test('an analysis is served to a later run for the same session version, without its prompt', t => {
	const file = useTempHome(t);
	loadCache();
	setCachedAnalysis('/s/one.jsonl', 'v1', Date.now(), analysis());
	saveCache();

	assert.doesNotMatch(fs.readFileSync(file, 'utf-8'), /private first prompt/);
	loadCache();
	assert.equal(getCachedAnalysis('/s/one.jsonl', 'v1')?.toolCalls.total, 3);
	assert.equal(getCachedAnalysis('/s/one.jsonl', 'v2'), null, 'a changed session is analysed again');
});

test('sessions older than the recent window are not kept', t => {
	useTempHome(t);
	loadCache();
	setCachedAnalysis('/s/old.jsonl', 'v1', Date.now() - ANALYSIS_CACHE_MAX_AGE_MS - 1000, analysis());
	assert.equal(getCachedAnalysis('/s/old.jsonl', 'v1'), null);
});

test('a file written by another version is ignored', t => {
	const file = useTempHome(t);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ version: 'other', entries: { '/s/one.jsonl': { stamp: 'v1', activeMs: Date.now(), analysis: analysis() } } }));
	loadCache();
	assert.equal(getCachedAnalysis('/s/one.jsonl', 'v1'), null);
});

// Last: disabling the cache cannot be undone within this process.
test('--no-cache neither reads nor writes analyses', t => {
	const file = useTempHome(t);
	disableCache();
	setCachedAnalysis('/s/one.jsonl', 'v1', Date.now(), analysis());
	saveCache();
	assert.equal(getCachedAnalysis('/s/one.jsonl', 'v1'), null);
	assert.equal(fs.existsSync(file), false);
});
