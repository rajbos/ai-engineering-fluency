#!/usr/bin/env node
'use strict';

/**
 * Compares the model data on this checkout (src/modelPricing.json and
 * src/tokenEstimators.json) with the model data inside the latest npm release of
 * the CLI package. The JSON is bundled at build time, so a model added to main
 * after the last release is unknown to every npm consumer: its cost counts as $0.
 *
 * The published side is read from git, at the commit npm's SLSA provenance says
 * the release was built from. That works for tag and workflow_dispatch releases
 * alike (the latter create no tag).
 *
 * No dependencies. Needs full git history (`fetch-depth: 0` in Actions).
 *
 * Usage:
 *   node scripts/check-npm-model-data.js                      # Markdown report to stdout
 *   node scripts/check-npm-model-data.js --json out.json --markdown out.md
 *   node scripts/check-npm-model-data.js --known issues.json
 *       issues.json is a JSON array of earlier issue bodies; findings one of them already
 *       lists for the same published version are not counted as new.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const REGISTRY = 'https://registry.npmjs.org';
const SLSA_PREDICATE = 'https://slsa.dev/provenance/v1';
const PRICING_FILE = 'src/modelPricing.json';
const ESTIMATORS_FILE = 'src/tokenEstimators.json';

/** Collects every numeric rate of a pricing entry, nested blocks included, as `path -> number`. */
function numericFields(value, prefix = '') {
  const fields = {};
  for (const [key, child] of Object.entries(value)) {
    const name = prefix + key;
    if (typeof child === 'number') fields[name] = child;
    else if (child && typeof child === 'object' && !Array.isArray(child)) Object.assign(fields, numericFields(child, `${name}.`));
  }
  return fields;
}

/** Merges both data files into one `model id -> numeric fields` map. */
function modelFields(pricingJson, estimatorsJson) {
  const { pricing } = pricingJson;
  const { estimators } = estimatorsJson;
  if (!pricing || !estimators) throw new Error(`${PRICING_FILE} or ${ESTIMATORS_FILE} has an unexpected shape`);
  const models = new Map();
  for (const [id, entry] of Object.entries(pricing)) models.set(id, numericFields(entry));
  for (const [id, ratio] of Object.entries(estimators)) models.set(id, { ...models.get(id), tokenEstimator: ratio });
  return models;
}

/** Models that are new, or whose numbers differ, in `current` compared to `published`. */
function compareModels(published, current) {
  const added = [];
  const changed = [];
  for (const [id, fields] of current) {
    const before = published.get(id);
    if (!before) {
      added.push({ id, fields });
      continue;
    }
    const changes = [...new Set([...Object.keys(before), ...Object.keys(fields)])]
      .filter((field) => before[field] !== fields[field])
      .map((field) => ({ field, from: before[field], to: fields[field] }));
    if (changes.length) changed.push({ id, changes });
  }
  return { added, changed };
}

/** One Markdown bullet per finding. The line doubles as the finding's identity in earlier issues. */
function findingLines({ added, changed }) {
  const show = (value) => (value === undefined ? 'not set' : String(value));
  return {
    added: added.map(({ id, fields }) => {
      const priced = fields.inputCostPerMillion !== undefined;
      return `- \`${id}\`${priced ? ` ($${fields.inputCostPerMillion} in / $${fields.outputCostPerMillion} out per 1M tokens)` : ''}`;
    }),
    changed: changed.map(({ id, changes }) =>
      `- \`${id}\`: ${changes.map((c) => `${c.field} ${show(c.from)} → ${show(c.to)}`).join(', ')}`),
  };
}

const versionLine = (name, version) => `Latest npm release: \`${name}@${version}\``;

/** Finding lines that no earlier issue about the same published version contains. */
function newLines(lines, knownBodies, name, version) {
  const known = new Set(
    knownBodies
      .map((body) => String(body).split(/\r?\n/))
      .filter((body) => body.some((line) => line.startsWith(versionLine(name, version))))
      .flat(),
  );
  return lines.filter((line) => !known.has(line));
}

function buildMarkdown({ name, version, commit, publishedAt, lines, owner, repo }) {
  const total = lines.added.length + lines.changed.length;
  const release = `${versionLine(name, version)}, published ${publishedAt.slice(0, 10)} from ${commit.slice(0, 12)}`;
  if (total === 0) return `${release}\n\nIt has all model data that is on \`main\`. No release needed.\n`;
  const parts = [
    `${owner ? `@${owner}: ` : ''}\`main\` has model data that the npm package does not have yet. Consider a CLI release.`,
    release,
  ];
  if (lines.added.length) {
    parts.push(`### New models (${lines.added.length})`, 'Users of the npm package see a cost of $0 for these.', lines.added.join('\n'));
  }
  if (lines.changed.length) {
    parts.push(`### Changed values (${lines.changed.length})`, lines.changed.join('\n'));
  }
  if (repo) {
    parts.push(
      '### To release',
      `Run [CLI - Publish to npm and GitHub](https://github.com/${repo}/actions/workflows/cli-publish.yml), or push a \`cli/v*\` tag. ` +
        'This issue closes itself on the next daily check after npm has the data. Closing it by hand silences it until other model data changes or a new version is published.',
    );
  }
  return `${parts.join('\n\n')}\n`;
}

/** Commit the release was built from, out of npm's attestations response. */
function provenanceCommit(attestations) {
  const entry = attestations.attestations?.find((a) => a.predicateType === SLSA_PREDICATE);
  if (!entry) throw new Error('npm has no SLSA provenance for this release');
  const statement = JSON.parse(Buffer.from(entry.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
  const commit = statement.predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit;
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('npm provenance names no git commit');
  return commit;
}

async function fetchJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (err) {
      if (attempt === 3) throw new Error(`${url}: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
    }
  }
}

async function latestRelease(name) {
  const encoded = name.replace('/', '%2f');
  const packument = await fetchJson(`${REGISTRY}/${encoded}`);
  const version = packument['dist-tags'].latest;
  const commit = provenanceCommit(await fetchJson(`${REGISTRY}/-/npm/v1/attestations/${encoded}@${version}`));
  return { name, version, commit, publishedAt: packument.time[version] };
}

function readAtCommit(commit, file) {
  return JSON.parse(execFileSync('git', ['show', `${commit}:${file}`], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}

function readCurrent(file) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'));
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!['json', 'markdown', 'known'].includes(name) || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
    args[name] = argv[i + 1];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const release = await latestRelease(readCurrent('cli/package.json').name);
  const published = modelFields(readAtCommit(release.commit, PRICING_FILE), readAtCommit(release.commit, ESTIMATORS_FILE));
  const lines = findingLines(compareModels(published, modelFields(readCurrent(PRICING_FILE), readCurrent(ESTIMATORS_FILE))));
  const all = [...lines.added, ...lines.changed];
  const knownBodies = args.known ? JSON.parse(fs.readFileSync(args.known, 'utf8')) : [];
  const fresh = newLines(all, knownBodies, release.name, release.version);
  const markdown = buildMarkdown({
    ...release,
    lines,
    owner: process.env.GITHUB_REPOSITORY_OWNER,
    repo: process.env.GITHUB_REPOSITORY,
  });

  const result = { version: release.version, total: all.length, newFindings: fresh };
  if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, 2)}\n`);
  if (args.markdown) fs.writeFileSync(args.markdown, markdown);
  if (!args.json && !args.markdown) process.stdout.write(markdown);
  console.error(`${release.name}@${release.version}: ${all.length} model update(s) not on npm, ${fresh.length} not reported yet.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}

module.exports = { numericFields, modelFields, compareModels, findingLines, newLines, buildMarkdown, provenanceCommit, parseArgs };
