'use strict';

/**
 * Unit tests for scripts/check-npm-model-data.js (no network, no git).
 *
 * Run with:  node --test scripts/check-npm-model-data.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PACKAGE_NAME,
  latestVersion,
  modelFields,
  compareModels,
  findingLines,
  findingKey,
  reportedKeys,
  buildMarkdown,
  provenanceCommit,
  parseArgs,
} = require('./check-npm-model-data.js');

const price = (input, output, extra = {}) => ({ inputCostPerMillion: input, outputCostPerMillion: output, tier: 'standard', ...extra });
const models = (pricing, estimators = {}) => modelFields({ pricing }, { estimators });
const lines = (published, current) => findingLines(compareModels(published, current));

const RELEASE = { name: '@scope/pkg', version: '1.2.0', commit: 'a'.repeat(40), publishedAt: '2026-01-02T03:04:05Z' };

test('identical data gives no findings', () => {
  const data = models({ a: price(1, 2) }, { a: 0.25 });
  assert.deepEqual(compareModels(data, data), { added: [], changed: [] });
});

test('reports a model that is missing from the release', () => {
  const result = lines(models({ a: price(1, 2) }), models({ a: price(1, 2), b: price(4, 20) }, { b: 0.24 }));
  assert.deepEqual(result, { added: ['- `b`: inputCostPerMillion 4, outputCostPerMillion 20, tokenEstimator 0.24'], changed: [] });
});

test('reports changed rates, nested blocks and token estimators included', () => {
  const before = models({ a: price(1, 2, { copilotPricing: { inputCostPerMillion: 1 } }) }, { a: 0.25 });
  const after = models({ a: price(1, 3, { cachedInputCostPerMillion: 0.1, copilotPricing: { inputCostPerMillion: 2 } }) }, { a: 0.24 });
  assert.deepEqual(lines(before, after).changed, [
    '- `a`: cachedInputCostPerMillion not set → 0.1, copilotPricing.inputCostPerMillion 1 → 2, outputCostPerMillion 2 → 3, tokenEstimator 0.25 → 0.24',
  ]);
});

test('ignores changes that do not affect costs, and models removed from main', () => {
  const before = models({ a: price(1, 2, { displayNames: ['A'] }), old: price(1, 1) });
  const after = models({ a: price(1, 2, { displayNames: ['A!'], tier: 'premium' }) });
  assert.deepEqual(compareModels(before, after), { added: [], changed: [] });
});

test('a model that only had a token estimator is reported when it gets a price', () => {
  const result = lines(models({}, { a: 0.25 }), models({ a: price(1, 2) }, { a: 0.25 }));
  assert.equal(result.added.length, 0);
  assert.match(result.changed[0], /inputCostPerMillion not set → 1/);
});

test('throws on an unexpected file shape instead of reporting nothing', () => {
  assert.throws(() => modelFields({}, { estimators: {} }), /unexpected shape/);
});

/** Simulates daily runs: each returns its new findings and, like the workflow, refreshes the issue body. */
function dailyRuns(published, version = '1.2.0') {
  const release = { ...RELEASE, version };
  return (current, bodies) => {
    const found = lines(published, current);
    const reported = reportedKeys(bodies, release.name, release.version);
    return {
      fresh: [...found.added, ...found.changed].filter((line) => !reported.has(findingKey(line))),
      body: buildMarkdown({ ...release, lines: found, reported, owner: 'me', repo: 'me/r' }),
    };
  };
}

test('a finding is reported once per published version', () => {
  const current = models({ b: price(4, 20) });
  const first = dailyRuns(models({}))(current, []);
  assert.equal(first.fresh.length, 1);
  // GitHub returns issue bodies with CRLF line endings.
  assert.equal(dailyRuns(models({}))(current, [null, first.body.replaceAll('\n', '\r\n')]).fresh.length, 0);
  assert.equal(dailyRuns(models({}), '1.3.0')(current, [first.body]).fresh.length, 1);
  assert.equal(dailyRuns(models({}), '1.2')(current, [first.body]).fresh.length, 1);
});

test('any changed value of a model still missing from npm is a new finding', () => {
  const entry = (cached, copilot) => price(4, 20, { cachedInputCostPerMillion: cached, copilotPricing: { inputCostPerMillion: copilot } });
  const run = dailyRuns(models({}));
  const { body } = run(models({ b: entry(0.2, 4) }, { b: 0.24 }), []);
  assert.equal(run(models({ b: entry(0.2, 4) }, { b: 0.24 }), [body]).fresh.length, 0);
  assert.equal(run(models({ b: entry(0.3, 4) }, { b: 0.24 }), [body]).fresh.length, 1);
  assert.equal(run(models({ b: entry(0.2, 5) }, { b: 0.24 }), [body]).fresh.length, 1);
  assert.equal(run(models({ b: entry(0.2, 4) }, { b: 0.25 }), [body]).fresh.length, 1);
});

test('a value that changes and then changes back is not reported again', () => {
  const run = dailyRuns(models({ a: price(1, 2) }));
  const first = run(models({ a: price(2, 2) }), []);
  const second = run(models({ a: price(3, 2) }), [first.body]);
  assert.equal(second.fresh.length, 1);
  const third = run(models({ a: price(2, 2) }), [second.body]);
  assert.equal(third.fresh.length, 0);
  assert.equal(run(models({ a: price(3, 2) }), [third.body]).fresh.length, 0);
});

test('the order of keys in the JSON does not matter', () => {
  const one = lines(models({}), models({ a: { inputCostPerMillion: 1, outputCostPerMillion: 2 } }));
  const other = lines(models({}), models({ a: { outputCostPerMillion: 2, inputCostPerMillion: 1 } }));
  assert.deepEqual(one, other);
});

test('reports a changed long-context threshold', () => {
  const entry = (threshold) => price(1, 2, { copilotPricing: { longContext: { threshold, inputCostPerMillion: 2 } } });
  assert.deepEqual(lines(models({ a: entry('> 200K') }), models({ a: entry('> 272K') })).changed, [
    '- `a`: copilotPricing.longContext.threshold > 200K → > 272K',
  ]);
});

test('the report mentions the owner and links the publish workflow', () => {
  const body = buildMarkdown({ ...RELEASE, lines: { added: ['- `b`'], changed: [] }, owner: 'me', repo: 'me/r' });
  assert.match(body, /^@me: /);
  assert.match(body, /### New models \(1\)/);
  assert.doesNotMatch(body, /Changed values/);
  assert.match(body, /\/me\/r\/actions\/workflows\/cli-publish\.yml\)/);
});

test('the report says so when nothing is missing', () => {
  assert.match(buildMarkdown({ ...RELEASE, lines: { added: [], changed: [] } }), /No release needed/);
});

test('reads the build commit from npm provenance and rejects anything else', () => {
  const attestation = (gitCommit) => ({
    attestations: [
      { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1' },
      {
        predicateType: 'https://slsa.dev/provenance/v1',
        bundle: {
          dsseEnvelope: {
            payload: Buffer.from(
              JSON.stringify({ predicate: { buildDefinition: { resolvedDependencies: [{ digest: { gitCommit } }] } } }),
            ).toString('base64'),
          },
        },
      },
    ],
  });
  assert.equal(provenanceCommit(attestation('b'.repeat(40))), 'b'.repeat(40));
  assert.throws(() => provenanceCommit(attestation('--output=x')), /no git commit/);
  assert.throws(() => provenanceCommit({ attestations: [] }), /no SLSA provenance/);
});

test('checks the package that cli/ publishes', () => {
  assert.equal(PACKAGE_NAME, require('../cli/package.json').name);
});

test('accepts only a well-formed version and publish time from npm', () => {
  const packument = (latest, time = '2026-01-02T03:04:05.678Z') => ({ 'dist-tags': { latest }, time: { [latest]: time } });
  assert.deepEqual(latestVersion(packument('1.2.0')), { version: '1.2.0', publishedAt: '2026-01-02T03:04:05.678Z' });
  assert.equal(latestVersion(packument('1.2.0-beta.1')).version, '1.2.0-beta.1');
  assert.throws(() => latestVersion(packument('1.2.0/../x')), /invalid latest version/);
  assert.throws(() => latestVersion(packument('1.2.0', '@someone')), /invalid publish time/);
  assert.throws(() => latestVersion({}), /invalid latest version/);
});

test('parseArgs rejects unknown and incomplete arguments', () => {
  assert.deepEqual(parseArgs(['--json', '--known', 'b']), { json: true, known: 'b' });
  assert.throws(() => parseArgs(['--jsn', 'a']));
  assert.throws(() => parseArgs(['--known']));
});
