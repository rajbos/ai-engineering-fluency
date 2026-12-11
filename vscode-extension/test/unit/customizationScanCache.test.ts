import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { CustomizationScanCache } from '../../src/customizationScanCache';
import type { CustomizationFileEntry } from '../../../src/types';
import { extractBracesBlock } from './sourceStructureTestHelpers';

const EXTENSION_SRC = fs.readFileSync(path.join(__dirname, '../../../../src/extension.ts'), 'utf8');
const files = [{ name: 'AGENTS.md' }] as CustomizationFileEntry[];

test('a scan is remembered, including one that found nothing', () => {
	const cache = new CustomizationScanCache(() => 0);
	assert.equal(cache.get('/a', 1), undefined);
	cache.set('/a', 1, files);
	cache.set('/b', 1, []);
	assert.equal(cache.get('/a', 1), files);
	assert.deepEqual(cache.get('/b', 1), []);
});

test('a scan expires', () => {
	let now = 0;
	const cache = new CustomizationScanCache(() => now, 1_000);
	cache.set('/a', 1, files);
	now = 999;
	assert.equal(cache.get('/a', 1), files);
	now = 1_000;
	assert.equal(cache.get('/a', 1), undefined);
});

test('a new cache generation (clear, or Refresh in the view) scans again', () => {
	const cache = new CustomizationScanCache(() => 0);
	cache.set('/a', 1, files);
	assert.equal(cache.get('/a', 2), undefined);
	cache.set('/b', 2, files);
	assert.equal(cache.get('/a', 1), undefined, 'the old generation is dropped');
	assert.equal(cache.get('/a', 2), undefined);
});

test('wiring: scans go through the cache, under the generation they were started in', () => {
	const body = extractBracesBlock(EXTENSION_SRC, 'private async resolvePendingCustomizationScans(): Promise<void> {');
	assert.ok(body.includes('this._customizationScans.get(norm, generation)'));
	assert.ok(body.includes('files ??= await this.runOffHostThread('));
	assert.ok(body.indexOf('generation === this._cacheGeneration') < body.indexOf('this._customizationScans.set(norm, generation, files)'), 'a scan a clear made stale is not kept');
});

test('wiring: one refresh analyzes its sessions once, for the panel and the fluency score together', () => {
	const reuse = extractBracesBlock(EXTENSION_SRC, 'private reusableUsageStats(useCache: boolean, preloaded: SessionFilePreload[] | undefined): UsageAnalysisStats | undefined {');
	assert.ok(reuse.includes('const cached = this.currentUsageAnalysisStats;'), 'only stats of the current cache generation');
	assert.ok(reuse.includes('preloaded !== undefined && this._lastAnalyzedSessions?.deref() === preloaded'));
	assert.ok(EXTENSION_SRC.includes('this._lastAnalyzedSessions = preloaded && new WeakRef(preloaded);'), 'a run over other sessions must replace the marker');
	assert.ok(EXTENSION_SRC.includes('freshMaturityData ?? this.calculateMaturityScores(false, preloaded, originGeneration)'), 'the silent upload path must not analyze again either');
});
