import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { deserializeRepoHeatmapCache } from '../../../src/repoHeatmapCollector';
import { getEcosystems } from '../../../cli/src/sessionProcessing';
import { REPO_HEATMAP_CACHE_FILE, runRepoHeatmapJob, type RepoHeatmapJobDeps } from '../repoHeatmapJob';

function makeTempDir(t: { after: (fn: () => void) => void }): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-heatmap-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const claudeLog = (cwd: string, filePath: string): string => [
    JSON.stringify({ type: 'user', cwd, timestamp: '2026-10-20T09:00:00.000Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'assistant', cwd, timestamp: '2026-10-20T09:00:05.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: filePath } }] } }),
    JSON.stringify({ type: 'assistant', cwd, timestamp: '2026-10-20T09:00:09.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: filePath } }] } }),
].join('\n');

function jobDeps(home: string, warnings: string[] = []): RepoHeatmapJobDeps {
    return { collect: { ecosystems: [] }, homeDir: home, warn: (message) => warnings.push(message), now: () => new Date(2026, 9, 22) };
}

test('scans session logs into the heatmap data and keeps the lookup-tool catalog for the view', async (t) => {
    const dir = makeTempDir(t);
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const sessionFile = path.join(dir, 'session.jsonl');
    fs.writeFileSync(sessionFile, claudeLog(repoDir, path.join(repoDir, 'src', 'a.ts')));

    const data = await runRepoHeatmapJob([sessionFile], undefined, jobDeps(dir));

    assert.equal(data.hasData, true);
    assert.deepEqual(data.repos[0].files.map(f => f.path), ['src/a.ts']);
    assert.deepEqual(data.repos[0].files[0].days['2026-10-20'], [1, 1, 0, 0]);
    assert.ok(data.codeNavTools && data.codeNavTools.suggested.length > 0, 'the hotspot tip needs the suggested tools');
    assert.deepEqual(data.codeNavTools.detected, [], 'nothing is set up in an empty home folder');
});

test('persists the scan cache, and an unchanged log is served from it instead of being read again', async (t) => {
    const dir = makeTempDir(t);
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const sessionFile = path.join(dir, 'session.jsonl');
    fs.writeFileSync(sessionFile, claudeLog(repoDir, path.join(repoDir, 'src', 'a.ts')));
    // A folder that does not exist yet: the job creates it, as it does for a fresh userData folder.
    const cachePath = path.join(dir, 'userData', REPO_HEATMAP_CACHE_FILE);

    await runRepoHeatmapJob([sessionFile], cachePath, jobDeps(dir));
    const cache = deserializeRepoHeatmapCache(fs.readFileSync(cachePath, 'utf8'));
    assert.deepEqual([...cache.keys()], [sessionFile]);
    assert.deepEqual(fs.readdirSync(path.dirname(cachePath)), [REPO_HEATMAP_CACHE_FILE], 'no temp file is left behind');

    // Emptying the cached input proves the second run used the cache: the file itself is unchanged.
    const entry = cache.get(sessionFile);
    assert.ok(entry);
    entry.input = null;
    const { serializeRepoHeatmapCache } = await import('../../../src/repoHeatmapCollector');
    fs.writeFileSync(cachePath, serializeRepoHeatmapCache(cache));
    const second = await runRepoHeatmapJob([sessionFile], cachePath, jobDeps(dir));
    assert.equal(second.hasData, false);
});

test('an unreadable log is reported and skipped; a corrupt cache file just means a full scan', async (t) => {
    const dir = makeTempDir(t);
    const warnings: string[] = [];
    const cachePath = path.join(dir, REPO_HEATMAP_CACHE_FILE);
    fs.writeFileSync(cachePath, '{ not json');

    const data = await runRepoHeatmapJob([path.join(dir, 'gone.jsonl')], cachePath, jobDeps(dir, warnings));

    assert.equal(data.hasData, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not read gone\.jsonl/);
});

test('with the production adapter registry, an ordinary Claude Code log is scanned, not skipped as adapter-owned', async (t) => {
    const dir = makeTempDir(t);
    // The Claude Code adapter claims every .jsonl under its data dir; point that at the fixture.
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
    t.after(() => { if (previous === undefined) { delete process.env.CLAUDE_CONFIG_DIR; } else { process.env.CLAUDE_CONFIG_DIR = previous; } });
    const repoDir = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const projectDir = path.join(dir, 'claude', 'projects', '-work-demo');
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, '00000000-0000-4000-8000-000000000001.jsonl');
    fs.writeFileSync(sessionFile, claudeLog(repoDir, path.join(repoDir, 'src', 'a.ts')));
    const ecosystems = getEcosystems();
    assert.ok(ecosystems.some(e => e.handles(sessionFile)), 'the fixture is a path the Claude Code adapter claims');

    const data = await runRepoHeatmapJob([sessionFile], undefined, { ...jobDeps(dir), collect: { ecosystems } });

    assert.equal(data.hasData, true);
    assert.deepEqual(data.repos[0].files.map(f => f.path), ['src/a.ts']);
});
