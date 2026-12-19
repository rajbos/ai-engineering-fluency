/**
 * Shared helpers for structural source-text assertions (used where a class like
 * `CopilotTokenTracker` can't be instantiated in a unit test without a full VS Code host, so tests
 * instead assert invariants directly on `extension.ts`'s raw source — see instantCacheBoot.test.ts,
 * retryRefreshFlow.test.ts and analysisUpdateStatsPayload.test.ts for the pattern).
 *
 * Kept in one place so a robustness fix (or a new helper) only needs to be made once instead of
 * drifting across the files that duplicated it.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/** `vscode-extension/src`, from where the compiled tests run (`out/vscode-extension/test/unit`). */
const SRC_DIR = path.resolve(__dirname, '../../../../src');

/** Folders holding the code that was split out of `extension.ts`. */
const TRACKER_DIRS = ['panels', 'services', 'commands'];

/**
 * The source of `CopilotTokenTracker` and everything split out of it, as one text in which each
 * member is reached as `this.member` no matter which file it lives in: `this.host.x` (a split-out
 * class calling back) and `this.<service>.x` (the tracker calling a split-out class) both read as
 * `this.x`. Structural tests assert how the code is wired, so moving a method between these files
 * must not break them. For the same reason a method without an access modifier reads as `private`:
 * that is what it was before another file had to reach it.
 */
export function readTrackerSource(): string {
	cached ??= buildTrackerSource();
	return cached;
}

let cached: string | undefined;

function buildTrackerSource(): string {
	const files = [path.join(SRC_DIR, 'extension.ts')];
	for (const dir of TRACKER_DIRS.map(name => path.join(SRC_DIR, name))) {
		if (!fs.existsSync(dir)) { continue; }
		files.push(...fs.readdirSync(dir).filter(name => name.endsWith('.ts')).sort().map(name => path.join(dir, name)));
	}
	const source = files.map(file => withExplicitPrivate(fs.readFileSync(file, 'utf8'))).join('\n');
	const parts = [...source.matchAll(/^\s*readonly (\w+): \w+ = new \w+\(this\);/gm)].map(match => match[1]);
	const hops = new RegExp(`\\bthis\\.(?:(?:${['host', ...parts].join('|')})\\.)+`, 'g');
	return source.replace(hops, 'this.');
}

/** Adds `private` to every class method and accessor that has no access modifier. */
function withExplicitPrivate(source: string): string {
	const starts: number[] = [];
	for (const node of ts.createSourceFile('tracker.ts', source, ts.ScriptTarget.Latest, true).statements) {
		if (!ts.isClassDeclaration(node)) { continue; }
		for (const member of node.members) {
			if (!ts.isMethodDeclaration(member) && !ts.isAccessor(member)) { continue; }
			if (!/^(private|public|protected)\b/.test(member.getText())) { starts.push(member.getStart()); }
		}
	}
	return starts.reverse().reduce((text, at) => `${text.slice(0, at)}private ${text.slice(at)}`, source);
}

/** Extract the full `{ ... }` block starting at the first `{` found after `marker` (brace-balanced). */
export function extractBracesBlock(source: string, marker: string): string {
	const markerIndex = source.indexOf(marker);
	assert.notEqual(markerIndex, -1, `marker not found in extension.ts: ${marker}`);
	const braceStart = source.indexOf('{', markerIndex);
	assert.notEqual(braceStart, -1, `no '{' found after marker in extension.ts: ${marker}`);
	let depth = 0;
	for (let i = braceStart; i < source.length; i++) {
		if (source[i] === '{') { depth++; }
		else if (source[i] === '}') {
			depth--;
			if (depth === 0) { return source.slice(markerIndex, i + 1); }
		}
	}
	throw new Error(`unbalanced braces while scanning for marker: ${marker}`);
}
