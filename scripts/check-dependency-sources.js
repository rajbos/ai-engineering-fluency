#!/usr/bin/env node
/**
 * CL-04: dependency-confusion and typosquat guard (docs/SECURITY-TESTING.md).
 *
 * Reads every tracked package.json, pnpm-lock.yaml, package-lock.json and .npmrc
 * and fails when:
 *   - a lockfile entry resolves from anywhere other than https://registry.npmjs.org/
 *     (tarball URL, git repository, other registry) or carries no integrity hash;
 *   - a manifest dependency uses a git/GitHub/URL specifier instead of a registry range;
 *   - an .npmrc points the default registry or a scope at another registry;
 *   - a dependency names one of our own package names (or looks like one) without
 *     being a package we publish to npm, so it could be served by whoever registers
 *     that name;
 *   - a package's own name is not in the name inventory below, so a new package
 *     forces a decision about whether its name is published or only internal;
 *   - a dependency name is a near miss (one edit, or separators only) of a
 *     well-known package or of one of our direct dependencies.
 *
 * Dependency-free and offline: it does not query the npm registry. Run directly
 * (`node scripts/check-dependency-sources.js`) or through the vscode-extension unit
 * test `dependencySources.test.ts`, which runs in `pnpm test`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const NPM_REGISTRY = 'https://registry.npmjs.org/';
const NPM_REGISTRY_HOST = 'registry.npmjs.org';

/** True only for an https URL whose host is exactly the public npm registry. */
function isNpmRegistryUrl(value) {
	if (typeof value !== 'string') return false;
	try {
		const url = new URL(value.trim());
		return url.protocol === 'https:' && url.host === NPM_REGISTRY_HOST && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** Names we publish to npm. Both are under the @rajbos scope, which only the owner can publish to. */
const OWNED_NPM_NAMES = Object.freeze([
	'@rajbos/ai-engineering-fluency', // cli/
	'@rajbos/ai-engineering-fluency-sharing-server', // sharing-server/
]);

/**
 * Package names used inside this repository that are NOT published to npm. Nothing
 * may depend on these from the registry: anyone could register them there.
 */
const UNPUBLISHED_INTERNAL_NAMES = Object.freeze([
	'ai-engineering-fluency', // vscode-extension/ (ships to the VS Code Marketplace and Open VSX, not npm)
	'ai-engineering-fluency-desktop', // desktop/ (Electron installer on GitHub Releases)
	'ai-engineering-fluency-pr-ai-cost-action', // github-action/ (used from the repository, not npm)
	'release-video', // release-video/ (local tool)
	'copilot-model-scraper', // .github/scripts/ (CI helper)
	'ci-pnpm-bootstrap', // .github/tooling/pnpm/ (CI helper)
	'azure-storage-loader', // .github/skills/azure-storage-loader/ (skill helper)
	'workflow-agent-skills-eval', // .github/workflows/dependencies/agent-skills-eval/ (CI helper)
	'workflow-playwright', // .github/workflows/dependencies/playwright/ (CI helper)
]);

/** A dependency name matching this looks like one of ours and must be a name we publish. */
const INTERNAL_LOOKING = /^(?:@rajbos\/.*|.*ai-engineering-fluency.*|.*copilot-token-tracker.*)$/i;

/** Well-known packages a typosquatter would imitate, in addition to our own direct dependencies. */
const WELL_KNOWN_NAMES = Object.freeze([
	'react', 'react-dom', 'lodash', 'express', 'axios', 'chalk', 'commander', 'debug', 'dotenv',
	'electron', 'electron-builder', 'electron-updater', 'esbuild', 'typescript', 'eslint', 'prettier',
	'webpack', 'rollup', 'vite', 'mocha', 'jest', 'vitest', 'playwright', 'puppeteer', 'yargs',
	'minimist', 'glob', 'rimraf', 'semver', 'uuid', 'moment', 'request', 'node-fetch', 'undici',
	'cross-env', 'cross-spawn', 'colors', 'jsonwebtoken', 'bcrypt', 'mongoose', 'socket.io',
	'body-parser', 'cookie-parser', 'better-sqlite3', 'sqlite3', 'sql.js', 'tslib', 'zod', 'ws',
	'js-yaml', 'yaml', 'marked', 'markdown-it', 'dompurify', 'chart.js', 'keytar', 'tar', 'nodemon',
	'@vscode/vsce', '@types/node', '@types/vscode', '@octokit/rest', '@actions/core', '@actions/github',
]);

/**
 * Real packages that sit one edit from another real package. Each entry is an
 * unordered pair "a|b" that was reviewed and is not a typosquat.
 */
const NEAR_MISS_ALLOWLIST = Object.freeze([
	'colord|colors', // colord: colour library used by cssnano/svgo
]);

function normalizeName(name) {
	return name.toLowerCase().replace(/[-_.]/g, '');
}

/** Optimal-string-alignment distance, stopping early once it exceeds `max`. */
function editDistance(a, b, max = 2) {
	if (Math.abs(a.length - b.length) > max) return max + 1;
	const prev2 = new Array(b.length + 1).fill(0);
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		let rowMin = i;
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
				v = Math.min(v, prev2[j - 2] + 1);
			}
			cur.push(v);
			rowMin = Math.min(rowMin, v);
		}
		if (rowMin > max) return max + 1;
		for (let j = 0; j <= b.length; j++) prev2[j] = prev[j];
		prev = cur;
	}
	return prev[b.length];
}

/**
 * Returns the well-known name `name` imitates, or null. A near miss is a name that
 * differs only in separators/case, or by one edit in its unscoped part while keeping
 * the same scope (or no scope). Very short names are skipped: one edit there is
 * mostly a different, legitimate word.
 */
function findNearMiss(name, knownNames, allowlist = NEAR_MISS_ALLOWLIST) {
	// Our direct dependencies are part of `knownNames`, so compare against every
	// other entry rather than returning early: a squatted direct dependency must
	// still be caught against the name it imitates.
	const [scope, base] = splitName(name);
	for (const known of knownNames) {
		if (known === name) continue;
		if (allowlist.includes(`${name}|${known}`) || allowlist.includes(`${known}|${name}`)) continue;
		const [kScope, kBase] = splitName(known);
		if (normalizeName(name) === normalizeName(known)) return known;
		// Dropping or swapping the scope: "vscode-vsce" or "@vscodee/vsce" for "@vscode/vsce".
		if (kScope && !scope && normalizeName(base) === normalizeName(`${kScope.slice(1)}${kBase}`)) return known;
		if (kScope && scope && scope !== kScope && base === kBase && editDistance(scope, kScope, 1) <= 1) return known;
		if (scope !== kScope) continue;
		if (Math.min(base.length, kBase.length) < 5) continue;
		if (editDistance(base, kBase, 1) <= 1) return known;
	}
	return null;
}

function splitName(name) {
	if (name.startsWith('@') && name.includes('/')) {
		const i = name.indexOf('/');
		return [name.slice(0, i), name.slice(i + 1)];
	}
	return ['', name];
}

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** Specifiers that bypass the registry. `file:`, `link:` and `workspace:` stay inside the repo. */
function nonRegistrySpecifier(spec) {
	if (typeof spec !== 'string') return null;
	const s = spec.trim();
	if (/^(git\+|git:|git@|github:|gitlab:|bitbucket:|gist:)/i.test(s)) return 'git';
	if (/^https?:\/\//i.test(s)) return 'url';
	if (/^[\w.-]+\/[\w.-]+(#.*)?$/.test(s)) return 'GitHub shorthand';
	return null;
}

function aliasTarget(spec) {
	const m = typeof spec === 'string' && /^npm:((?:@[^/@]+\/)?[^@]+)(?:@.*)?$/.exec(spec.trim());
	return m ? m[1] : null;
}

function checkManifest(manifest, relPath) {
	const findings = [];
	const deps = [];
	const own = manifest && manifest.name;
	if (!own) {
		findings.push(`${relPath}: package has no "name"; add one and list it in OWNED_NPM_NAMES or UNPUBLISHED_INTERNAL_NAMES`);
	} else if (!OWNED_NPM_NAMES.includes(own) && !UNPUBLISHED_INTERNAL_NAMES.includes(own)) {
		findings.push(`${relPath}: package name "${own}" is not in the name inventory (OWNED_NPM_NAMES or UNPUBLISHED_INTERNAL_NAMES in scripts/check-dependency-sources.js)`);
	}
	for (const field of DEP_FIELDS) {
		const block = manifest && manifest[field];
		if (!block || typeof block !== 'object') continue;
		for (const [dep, spec] of Object.entries(block)) {
			const kind = nonRegistrySpecifier(spec);
			if (kind) findings.push(`${relPath}: ${field}.${dep} uses a ${kind} specifier ("${spec}") instead of the npm registry`);
			const local = typeof spec === 'string' && /^(file:|link:|workspace:)/.test(spec.trim());
			const target = aliasTarget(spec) || dep;
			deps.push({ name: target, field, local });
			if (target !== dep) deps.push({ name: dep, field, local: true });
		}
	}
	return { findings, deps };
}

/** Package names and resolutions from a pnpm v9 lockfile's `packages:` section. */
function parsePnpmLock(text) {
	const entries = [];
	let inPackages = false;
	let current = null;
	for (const line of text.split(/\r?\n/)) {
		if (/^\S/.test(line)) {
			inPackages = line.startsWith('packages:');
			current = null;
			continue;
		}
		if (!inPackages) continue;
		const key = /^ {2}'?([^\s'][^']*?)'?:\s*$/.exec(line);
		if (key) {
			const spec = key[1];
			const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
			current = { name: at > 0 ? spec.slice(0, at) : spec, key: spec, resolution: null };
			entries.push(current);
			continue;
		}
		const res = /^ {4}resolution:\s*(.*)$/.exec(line);
		if (res && current) current.resolution = res[1];
	}
	return entries;
}

function checkPnpmLock(text, relPath) {
	const findings = [];
	const entries = parsePnpmLock(text);
	for (const e of entries) {
		const r = e.resolution || '';
		const tarball = /tarball:\s*([^,}\s]+)/.exec(r);
		if (/\b(repo|commit|directory|type):/.test(r)) {
			findings.push(`${relPath}: ${e.key} resolves from a git repository or directory (${r})`);
		} else if (tarball && !isNpmRegistryUrl(tarball[1])) {
			findings.push(`${relPath}: ${e.key} resolves from ${tarball[1]}, not ${NPM_REGISTRY}`);
		} else if (!/integrity:\s*sha512-/.test(r)) {
			findings.push(`${relPath}: ${e.key} has no sha512 integrity hash`);
		}
	}
	return { findings, names: entries.map((e) => e.name) };
}

function checkNpmLock(lock, relPath) {
	const findings = [];
	const names = [];
	for (const [key, entry] of Object.entries((lock && lock.packages) || {})) {
		if (key === '' || !entry) continue;
		const i = key.lastIndexOf('node_modules/');
		if (i < 0 || entry.link) continue; // workspace folder or a symlink to one
		names.push(entry.name || key.slice(i + 'node_modules/'.length));
		if (!isNpmRegistryUrl(entry.resolved)) {
			findings.push(`${relPath}: ${key} resolves from ${entry.resolved || '(nothing)'}, not ${NPM_REGISTRY}`);
		} else if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) {
			findings.push(`${relPath}: ${key} has no sha512 integrity hash`);
		}
	}
	return { findings, names };
}

function checkNpmrc(text, relPath) {
	const findings = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#') || line.startsWith(';')) continue;
		const m = /^((?:@[^:=\s]+:)?registry)\s*=\s*(.+)$/i.exec(line);
		if (m && !isNpmRegistryUrl(m[2])) {
			findings.push(`${relPath}: ${m[1]} points at ${m[2].trim()}, not ${NPM_REGISTRY}`);
		}
	}
	return { findings };
}

function checkInternalName(name, where) {
	if (OWNED_NPM_NAMES.includes(name)) return null;
	if (UNPUBLISHED_INTERNAL_NAMES.includes(name) || INTERNAL_LOOKING.test(name)) {
		return `${where}: depends on "${name}" from the registry, but we do not publish that name (dependency confusion risk)`;
	}
	return null;
}

function listTrackedFiles(repoRoot) {
	const out = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
	return out.split('\0').filter((f) => /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|\.npmrc|yarn\.lock)$/.test(f));
}

/**
 * Runs every check over `files` (repo-relative paths; defaults to the tracked
 * dependency files). Returns a list of human-readable findings; empty means clean.
 */
function run(repoRoot, files = listTrackedFiles(repoRoot)) {
	const findings = [];
	const directDeps = [];
	const lockNames = [];
	for (const rel of files) {
		const abs = path.join(repoRoot, rel);
		const base = path.posix.basename(rel.replace(/\\/g, '/'));
		const text = fs.readFileSync(abs, 'utf8');
		if (base === 'package.json') {
			// Fixture manifests under test folders are data, not packages.
			if (/(^|\/)(test|tests|fixtures?|__fixtures__)\//.test(rel)) continue;
			const r = checkManifest(JSON.parse(text), rel);
			findings.push(...r.findings);
			for (const d of r.deps) directDeps.push({ ...d, where: `${rel} ${d.field}` });
		} else if (base === 'pnpm-lock.yaml') {
			const r = checkPnpmLock(text, rel);
			findings.push(...r.findings);
			for (const n of r.names) lockNames.push({ name: n, where: rel });
		} else if (base === 'package-lock.json') {
			const r = checkNpmLock(JSON.parse(text), rel);
			findings.push(...r.findings);
			for (const n of r.names) lockNames.push({ name: n, where: rel });
		} else if (base === '.npmrc') {
			findings.push(...checkNpmrc(text, rel).findings);
		} else if (base === 'yarn.lock') {
			findings.push(`${rel}: yarn lockfiles are not checked; use pnpm or npm`);
		}
	}

	for (const d of directDeps) {
		if (d.local) continue;
		const f = checkInternalName(d.name, d.where);
		if (f) findings.push(f);
	}
	const seenLock = new Set();
	for (const l of lockNames) {
		if (seenLock.has(`${l.where}\0${l.name}`)) continue;
		seenLock.add(`${l.where}\0${l.name}`);
		const f = checkInternalName(l.name, l.where);
		if (f) findings.push(f);
	}

	// Typosquats: compare every installed name against well-known names and our own
	// direct dependencies (a squat usually imitates something you meant to install).
	const known = new Set([...WELL_KNOWN_NAMES, ...directDeps.filter((d) => !d.local).map((d) => d.name)]);
	const checked = new Map();
	for (const { name, where } of [...directDeps.filter((d) => !d.local), ...lockNames]) {
		if (!checked.has(name)) checked.set(name, findNearMiss(name, known));
		const hit = checked.get(name);
		if (hit) findings.push(`${where}: "${name}" is a near miss of the well-known package "${hit}" (possible typosquat; if legitimate, add "${name}|${hit}" to NEAR_MISS_ALLOWLIST)`);
	}
	return [...new Set(findings)];
}

module.exports = {
	NPM_REGISTRY,
	isNpmRegistryUrl,
	OWNED_NPM_NAMES,
	UNPUBLISHED_INTERNAL_NAMES,
	WELL_KNOWN_NAMES,
	NEAR_MISS_ALLOWLIST,
	editDistance,
	findNearMiss,
	nonRegistrySpecifier,
	checkManifest,
	parsePnpmLock,
	checkPnpmLock,
	checkNpmLock,
	checkNpmrc,
	checkInternalName,
	listTrackedFiles,
	run,
};

if (require.main === module) {
	const repoRoot = path.resolve(__dirname, '..');
	const findings = run(repoRoot);
	if (findings.length > 0) {
		process.stderr.write(`Dependency source check (CL-04) failed with ${findings.length} finding(s):\n${findings.map((f) => `  - ${f}`).join('\n')}\n`);
		process.exit(1);
	}
	process.stdout.write('Dependency source check (CL-04): every dependency resolves from registry.npmjs.org; no internal-name or near-miss findings.\n');
}
