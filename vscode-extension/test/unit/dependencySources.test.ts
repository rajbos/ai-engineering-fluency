import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

// CL-04 (docs/SECURITY-TESTING.md): the checker is plain CommonJS tooling at the
// repo root, outside the extension's TypeScript program, so it is loaded by path
// (mirrors codeDuplication.test.ts). Running it here puts it in `pnpm test`.
const requireFromHere = createRequire(__filename);

function findRepoRoot(): string {
	let dir = __dirname;
	for (let i = 0; i < 10; i++) {
		if (fs.existsSync(path.join(dir, 'scripts', 'check-dependency-sources.js'))) {
			return dir;
		}
		dir = path.dirname(dir);
	}
	throw new Error(`Could not locate the repo root from ${__dirname}`);
}

const REPO_ROOT = findRepoRoot();
type Result = { findings: string[] };
const dep = requireFromHere(path.join(REPO_ROOT, 'scripts', 'check-dependency-sources.js')) as {
	OWNED_NPM_NAMES: readonly string[];
	isNpmRegistryUrl: (value: unknown) => boolean;
	editDistance: (a: string, b: string, max?: number) => number;
	findNearMiss: (name: string, known: Set<string>, allowlist?: readonly string[]) => string | null;
	checkManifest: (manifest: unknown, relPath: string) => Result & { deps: { name: string; local: boolean }[] };
	parsePnpmLock: (text: string) => { name: string; key: string; resolution: string | null }[];
	checkPnpmLock: (text: string, relPath: string) => Result & { names: string[] };
	checkNpmLock: (lock: unknown, relPath: string) => Result & { names: string[] };
	checkNpmrc: (text: string, relPath: string) => Result;
	checkInternalName: (name: string, where: string) => string | null;
	run: (repoRoot: string, files?: string[]) => string[];
};

/** Host of the first URL in a finding, parsed rather than substring-matched. */
function hostIn(finding: string): string | null {
	const m = /\b[a-z+]+:\/\/[^\s,)]+/i.exec(finding);
	if (!m) {
		return null;
	}
	try {
		return new URL(m[0]).host;
	} catch {
		return null;
	}
}

const SHA = 'sha512-' + 'A'.repeat(86) + '==';

test('the repository itself has no dependency-source, internal-name or near-miss findings', () => {
	assert.deepEqual(dep.run(REPO_ROOT), []);
});

test('pnpm lockfile: registry entries pass, tarball/git/missing-integrity entries fail', () => {
	const lock = [
		"lockfileVersion: '9.0'",
		'',
		'importers:',
		'',
		'  .:',
		'    dependencies:',
		'      left-pad:',
		'        specifier: 1.3.0',
		'',
		'packages:',
		'',
		"  '@scope/ok@1.0.0':",
		`    resolution: {integrity: ${SHA}}`,
		'',
		'  registry-tarball@1.0.0:',
		`    resolution: {integrity: ${SHA}, tarball: https://registry.npmjs.org/registry-tarball/-/registry-tarball-1.0.0.tgz}`,
		'',
		'  evil-tarball@1.0.0:',
		`    resolution: {integrity: ${SHA}, tarball: https://attacker.example/evil-tarball-1.0.0.tgz}`,
		'',
		'  from-git@https://codeload.github.com/x/y/tar.gz/abc:',
		'    resolution: {tarball: https://codeload.github.com/x/y/tar.gz/abc}',
		'',
		'  git-repo@1.0.0:',
		'    resolution: {commit: abc123, repo: https://github.com/x/git-repo.git, type: git}',
		'',
		'  no-hash@1.0.0:',
		'    resolution: {}',
		'',
		'snapshots:',
		'',
		'  not-a-package@9.9.9: {}',
		'',
	].join('\n');

	const entries = dep.parsePnpmLock(lock);
	assert.deepEqual(entries.map((e) => e.name), ['@scope/ok', 'registry-tarball', 'evil-tarball', 'from-git', 'git-repo', 'no-hash']);

	const { findings } = dep.checkPnpmLock(lock, 'x/pnpm-lock.yaml');
	assert.equal(findings.length, 4, findings.join('\n'));
	assert.ok(findings.some((f) => f.includes('evil-tarball@1.0.0') && hostIn(f) === 'attacker.example'));
	assert.ok(findings.some((f) => f.includes('from-git@') && hostIn(f) === 'codeload.github.com'));
	assert.ok(findings.some((f) => f.includes('git-repo@1.0.0') && f.includes('git repository')));
	assert.ok(findings.some((f) => f.includes('no-hash@1.0.0') && f.includes('integrity')));
	assert.ok(!findings.some((f) => f.includes('@scope/ok') || f.includes('registry-tarball')));
});

test('npm lockfile: resolved must be registry.npmjs.org with a sha512 hash; links are skipped', () => {
	const lock = {
		lockfileVersion: 3,
		packages: {
			'': { name: 'root' },
			'node_modules/good': { resolved: 'https://registry.npmjs.org/good/-/good-1.0.0.tgz', integrity: SHA },
			'node_modules/a/node_modules/other-registry': { resolved: 'https://npm.internal.example/other-registry-1.0.0.tgz', integrity: SHA },
			'node_modules/git-dep': { resolved: 'git+ssh://git@github.com/x/git-dep.git#abc' },
			'node_modules/no-hash': { resolved: 'https://registry.npmjs.org/no-hash/-/no-hash-1.0.0.tgz' },
			'node_modules/aliased': { name: 'real-name', resolved: 'https://registry.npmjs.org/real-name/-/real-name-1.0.0.tgz', integrity: SHA },
			'node_modules/linked': { resolved: 'packages/linked', link: true },
			'packages/linked': { name: 'linked' },
		},
	};
	const { findings, names } = dep.checkNpmLock(lock, 'p/package-lock.json');
	assert.deepEqual(names, ['good', 'other-registry', 'git-dep', 'no-hash', 'real-name']);
	assert.equal(findings.length, 3, findings.join('\n'));
	assert.ok(findings.some((f) => f.includes('other-registry') && hostIn(f) === 'npm.internal.example'));
	assert.ok(findings.some((f) => f.includes('git-dep') && hostIn(f) === 'github.com'));
	assert.ok(findings.some((f) => f.includes('no-hash') && f.includes('integrity')));
});

test('manifest: git, URL and GitHub-shorthand specifiers fail; ranges, file:, link:, workspace: pass', () => {
	const r = dep.checkManifest({
		name: 'ai-engineering-fluency',
		dependencies: { ok: '^1.2.3', tagged: 'latest', local: 'file:../local', ws: 'workspace:*' },
		devDependencies: {
			viaGit: 'git+https://github.com/x/y.git',
			viaGithub: 'github:x/y',
			viaUrl: 'https://example.com/y.tgz',
			viaShorthand: 'x/y#main',
		},
		optionalDependencies: { 'string-width-cjs': 'npm:string-width@^4.2.0' },
	}, 'm/package.json');
	assert.equal(r.findings.length, 4, r.findings.join('\n'));
	for (const n of ['viaGit', 'viaGithub', 'viaUrl', 'viaShorthand']) {
		assert.ok(r.findings.some((f) => f.includes(`devDependencies.${n} `)), n);
	}
	// An npm: alias is checked under the name it really installs.
	assert.ok(r.deps.some((d) => d.name === 'string-width' && !d.local));
	assert.ok(r.deps.some((d) => d.name === 'local' && d.local));
});

test('manifest: a package name outside the published/unpublished inventory fails', () => {
	assert.equal(dep.checkManifest({ name: '@rajbos/ai-engineering-fluency' }, 'a').findings.length, 0);
	assert.equal(dep.checkManifest({ name: 'ai-engineering-fluency-desktop' }, 'a').findings.length, 0);
	assert.match(dep.checkManifest({ name: 'brand-new-tool' }, 'a').findings[0], /not in the name inventory/);
	assert.match(dep.checkManifest({}, 'a').findings[0], /no "name"/);
});

test('registry URLs are compared by parsed host, not by prefix or substring', () => {
	assert.equal(dep.isNpmRegistryUrl('https://registry.npmjs.org/a/-/a-1.0.0.tgz'), true);
	assert.equal(dep.isNpmRegistryUrl('https://registry.npmjs.org'), true);
	assert.equal(dep.isNpmRegistryUrl('http://registry.npmjs.org/a.tgz'), false);
	assert.equal(dep.isNpmRegistryUrl('https://registry.npmjs.org.evil.example/a.tgz'), false);
	assert.equal(dep.isNpmRegistryUrl('https://registry.npmjs.org@evil.example/a.tgz'), false);
	assert.equal(dep.isNpmRegistryUrl('https://user:pw@registry.npmjs.org/a.tgz'), false);
	assert.equal(dep.isNpmRegistryUrl('https://evil.example/registry.npmjs.org/a.tgz'), false);
	assert.equal(dep.isNpmRegistryUrl('not a url'), false);
	assert.equal(dep.isNpmRegistryUrl(undefined), false);
});

test('.npmrc: only registry.npmjs.org may be configured as a registry', () => {
	const text = [
		'# registry=https://commented.example/',
		'save-exact=true',
		'registry=https://registry.npmjs.org',
		'@corp:registry=https://npm.corp.example/',
		'registry = https://mirror.example/',
	].join('\n');
	const { findings } = dep.checkNpmrc(text, '.npmrc');
	assert.equal(findings.length, 2, findings.join('\n'));
	assert.ok(findings.some((f) => f.includes('@corp:registry')));
	assert.ok(findings.some((f) => hostIn(f) === 'mirror.example'));
});

test('internal names: only names we publish may come from the registry', () => {
	for (const owned of dep.OWNED_NPM_NAMES) {
		assert.equal(dep.checkInternalName(owned, 'x'), null, owned);
	}
	assert.match(dep.checkInternalName('ai-engineering-fluency-desktop', 'x') ?? '', /dependency confusion/);
	assert.match(dep.checkInternalName('release-video', 'x') ?? '', /dependency confusion/);
	assert.match(dep.checkInternalName('@rajbos/unpublished-helper', 'x') ?? '', /dependency confusion/);
	assert.match(dep.checkInternalName('copilot-token-tracker-utils', 'x') ?? '', /dependency confusion/);
	assert.equal(dep.checkInternalName('express', 'x'), null);
});

test('near misses: one edit, separator swaps and scope tricks are flagged; real names are not', () => {
	const known = new Set(['express', 'lodash', 'react-dom', '@vscode/vsce', 'colors', 'ws', 'better-sqlite3']);
	assert.equal(dep.editDistance('lodash', 'lodahs'), 1); // transposition counts as one edit
	assert.equal(dep.findNearMiss('expresss', known), 'express');
	assert.equal(dep.findNearMiss('lodahs', known), 'lodash');
	assert.equal(dep.findNearMiss('react_dom', known), 'react-dom');
	assert.equal(dep.findNearMiss('reactdom', known), 'react-dom');
	assert.equal(dep.findNearMiss('vscode-vsce', known), '@vscode/vsce');
	assert.equal(dep.findNearMiss('@vscod/vsce', known), '@vscode/vsce');
	assert.equal(dep.findNearMiss('better-sqlite', known), 'better-sqlite3');
	// A squatted direct dependency is itself in the known set and must still be caught.
	assert.equal(dep.findNearMiss('expresss', new Set([...known, 'expresss'])), 'express');

	assert.equal(dep.findNearMiss('express', known), null);
	assert.equal(dep.findNearMiss('wx', known), null); // too short to judge
	assert.equal(dep.findNearMiss('@other/vsce-tools', known), null);
	assert.equal(dep.findNearMiss('colord', known, ['colord|colors']), null);
	assert.equal(dep.findNearMiss('colord', known, []), 'colors');
});

test('run(): end to end over an isolated fixture tree', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl04-'));
	try {
		const write = (rel: string, body: string) => {
			fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			fs.writeFileSync(path.join(root, rel), body);
		};
		write('app/package.json', JSON.stringify({
			name: 'ai-engineering-fluency',
			dependencies: { expresss: '1.0.0', 'release-video': '^1.0.0', '@rajbos/ai-engineering-fluency': '^1.0.0' },
		}));
		write('app/package-lock.json', JSON.stringify({
			packages: {
				'': {},
				'node_modules/expresss': { resolved: 'https://registry.npmjs.org/expresss/-/expresss-1.0.0.tgz', integrity: SHA },
				'node_modules/release-video': { resolved: 'https://registry.npmjs.org/release-video/-/release-video-1.0.0.tgz', integrity: SHA },
				'node_modules/@rajbos/ai-engineering-fluency': { resolved: 'https://registry.npmjs.org/@rajbos/ai-engineering-fluency/-/x.tgz', integrity: SHA },
			},
		}));
		// Manifests under test/fixture folders are data, not packages: not inventoried.
		write('app/test/fixtures/package.json', JSON.stringify({ name: 'fixture-only' }));
		write('app/.npmrc', 'fund=false\n');

		const findings = dep.run(root, ['app/package.json', 'app/package-lock.json', 'app/test/fixtures/package.json', 'app/.npmrc']);
		assert.ok(findings.some((f) => f.includes('"release-video"') && f.includes('dependency confusion')), findings.join('\n'));
		assert.ok(findings.some((f) => f.includes('"expresss"') && f.includes('"express"')), findings.join('\n'));
		assert.ok(!findings.some((f) => f.includes('fixture-only')));
		assert.ok(!findings.some((f) => f.includes('@rajbos/ai-engineering-fluency"')));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
