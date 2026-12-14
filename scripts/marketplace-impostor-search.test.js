#!/usr/bin/env node
'use strict';

/**
 * Unit tests for the DS-02 marketplace impostor search matching logic.
 *
 * Run with:  node --test scripts/marketplace-impostor-search.test.js
 *
 * Synthetic listings only: no network. collectListings is exercised with stub
 * searchers.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalize,
  approxSubstringDistance,
  matchReason,
  isOwned,
  listingKey,
  findImpostors,
  codeSpan,
  listingUrl,
  parseKnownKeys,
  keysMarker,
  buildMarkdown,
  collectListings,
  parseArgs,
  npmScopeReason,
  scopeTypos,
  npmProbeNames,
  probeNpmName,
} = require('./marketplace-impostor-search.js');
const { OWNED_NPM_NAMES } = require('./check-dependency-sources.js');

const listing = (over) => ({
  marketplace: 'vscode',
  id: 'someone.some-extension',
  name: 'some-extension',
  displayName: 'Some Extension',
  description: 'Does something unrelated.',
  publisher: 'someone',
  ...over,
});

// ── normalize ────────────────────────────────────────────────────────────────

test('normalize folds case, separators, diacritics and homoglyphs', () => {
  assert.equal(normalize('AI-Engineering_Fluency'), 'aiengineeringfluency');
  assert.equal(normalize('\u00c1I \u00c9ngin\u00e9ering Fl\u00fcency'), 'aiengineeringfluency');
  // Cyrillic \u0430, \u0435, \u0456, \u0443 and digit lookalikes 0/1
  assert.equal(normalize('\u0410\u0456 \u0415ngineering F1uen\u0441\u0443'), 'aiengineeringfluency');
  assert.equal(normalize('C0pilot T0ken Tracker'), 'copilottokentracker');
  // Fullwidth forms fold via NFKD
  assert.equal(normalize('\uff21\uff29 Engineering Fluency'), 'aiengineeringfluency');
  assert.equal(normalize(undefined), '');
});

// ── approxSubstringDistance ─────────────────────────────────────────────────

test('approxSubstringDistance is 0 for a contained needle and counts edits otherwise', () => {
  assert.equal(approxSubstringDistance('fluency', 'aiengineeringfluencypro'), 0);
  assert.equal(approxSubstringDistance('fluency', 'fluencey'), 1);
  assert.equal(approxSubstringDistance('fluency', 'flency'), 1);
  assert.equal(approxSubstringDistance('abc', 'xyz'), 3);
  assert.equal(approxSubstringDistance('', 'anything'), 0);
  assert.equal(approxSubstringDistance('abc', ''), 3);
});

// ── matchReason ─────────────────────────────────────────────────────────────

test('matchReason flags exact, embedded, typo and homoglyph names', () => {
  assert.match(matchReason(listing({ displayName: 'AI Engineering Fluency' })), /displayName contains "AI Engineering Fluency"/);
  assert.match(matchReason(listing({ name: 'ai-engineering-fluency-pro' })), /name contains/);
  assert.match(matchReason(listing({ displayName: 'AI Enginering Fluencey' })), /displayName resembles "AI Engineering Fluency"/);
  assert.match(matchReason(listing({ displayName: '\u0410I Engineering Fluency' })), /contains/);
  assert.match(matchReason(listing({ displayName: 'GitHub Copilot Token Tracker' })), /contains "Copilot Token Tracker"/);
});

test('matchReason flags a description that copies our name but only exact mentions', () => {
  assert.match(
    matchReason(listing({ description: 'Track your AI Engineering Fluency in VS Code.' })),
    /description mentions "AI Engineering Fluency"/,
  );
  assert.equal(matchReason(listing({ description: 'Improve your engineering fluency with AI.' })), null);
});

test('matchReason does not flag unrelated or merely similar-topic names', () => {
  assert.equal(matchReason(listing()), null);
  assert.equal(matchReason(listing({ displayName: 'Claude Code Token Tracker', name: 'claude-code-token-tracker' })), null);
  assert.equal(matchReason(listing({ displayName: 'AI Fluency Coach', name: 'ai-fluency' })), null);
  assert.equal(matchReason(listing({ displayName: 'Copilot Usage', name: 'copilot-usage' })), null);
  // Three edits on a 20-character name exceeds the tolerance of two.
  assert.equal(matchReason(listing({ displayName: 'AI Engnring Fluncy' })), null);
});

test('matchReason reports a field once when it matches through both name and displayName', () => {
  const reason = matchReason(listing({ name: 'copilot-token-tracker', displayName: 'Copilot Token Tracker', description: 'Copilot Token Tracker' }));
  assert.equal(reason, 'name contains "Copilot Token Tracker"; displayName contains "Copilot Token Tracker"');
});

// ── isOwned ─────────────────────────────────────────────────────────────────

test('isOwned recognises our publishers, npm scope and JetBrains plugin id only', () => {
  assert.equal(isOwned(listing({ publisher: 'RobBos' })), true);
  assert.equal(isOwned(listing({ marketplace: 'openvsx', publisher: 'robbos' })), true);
  assert.equal(isOwned(listing({ marketplace: 'visualstudio', publisher: 'RobBos' })), true);
  assert.equal(isOwned(listing({ marketplace: 'npm', id: '@rajbos/ai-engineering-fluency', publisher: 'GitHub Actions' })), true);
  assert.equal(isOwned(listing({ marketplace: 'jetbrains', id: 'com.github.rajbos.ai-engineering-fluency', publisher: 'Rob Bos' })), true);

  // Spoofable fields do not make a listing ours.
  assert.equal(isOwned(listing({ publisher: 'RobBos2' })), false);
  assert.equal(isOwned(listing({ marketplace: 'npm', id: 'ai-engineering-fluency', publisher: 'robbos' })), false);
  assert.equal(isOwned(listing({ marketplace: 'npm', id: '@rajbos-tools/ai-engineering-fluency' })), false);
  assert.equal(isOwned(listing({ marketplace: 'jetbrains', id: 'com.github.rajbos.ai-engineering-fluency.pro', publisher: 'Rob Bos' })), false);
  assert.equal(isOwned(listing({ marketplace: 'unknown', publisher: 'robbos' })), false);
});

// ── findImpostors ───────────────────────────────────────────────────────────

test('findImpostors drops owned, allowlisted and non-matching listings and de-duplicates', () => {
  const listings = [
    listing({ publisher: 'RobBos', id: 'RobBos.ai-engineering-fluency', displayName: 'AI Engineering Fluency' }),
    listing({ id: 'evil.ai-engineering-fluency', publisher: 'evil', displayName: 'AI Engineering Fluency' }),
    listing({ id: 'Evil.AI-Engineering-Fluency', publisher: 'evil', displayName: 'AI Engineering Fluency' }), // same key, other query
    listing({ id: 'fine.copilot-token-tracker', publisher: 'fine', displayName: 'Copilot Token Tracker' }),
    listing({ id: 'other.unrelated', publisher: 'other' }),
    listing({ marketplace: 'openvsx', id: 'evil.ai-engineering-fluency', publisher: 'evil', displayName: 'AI Engineering Fluency' }),
  ];
  const allowlist = [{ marketplace: 'vscode', id: 'Fine.Copilot-Token-Tracker', reason: 'reviewed' }];
  const found = findImpostors(listings, { allowlist });
  assert.deepEqual(
    found.map((f) => f.key),
    ['openvsx:evil.ai-engineering-fluency', 'vscode:evil.ai-engineering-fluency'],
  );
  assert.match(found[0].reason, /contains "AI Engineering Fluency"/);
});

test('findImpostors returns nothing for an empty input', () => {
  assert.deepEqual(findImpostors([]), []);
});

// ── keys ────────────────────────────────────────────────────────────────────

test('listingKey is lowercase and cannot break out of an HTML comment', () => {
  assert.equal(listingKey(listing({ id: 'Pub.Name' })), 'vscode:pub.name');
  assert.equal(listingKey(listing({ id: 'x --> <img src=y>' })), 'vscode:x_--___img_src_y_');
  assert.equal(listingKey(listing({ marketplace: 'npm', id: '@scope/pkg' })), 'npm:@scope/pkg');
});

test('parseKnownKeys reads keys back from every marker in earlier bodies', () => {
  const findings = [{ key: 'vscode:a.b' }, { key: 'npm:@x/y' }];
  const body = `old\n${keysMarker(findings)}\nmore\n<!-- ds02-keys: openvsx:c.d -->\n<!-- ds02-keys:  -->`;
  assert.deepEqual([...parseKnownKeys(body)].sort(), ['npm:@x/y', 'openvsx:c.d', 'vscode:a.b']);
  assert.equal(parseKnownKeys('').size, 0);
  assert.equal(parseKnownKeys(undefined).size, 0);
});

// ── report safety ───────────────────────────────────────────────────────────

test('codeSpan neutralises markdown, mentions, HTML and hidden characters', () => {
  assert.equal(codeSpan('Hello `world`'), "`Hello 'world'`");
  assert.equal(codeSpan('@someone <b>x</b> [l](http://e)'), '`@someone <b>x</b> [l](http://e)`');
  assert.equal(codeSpan('a\u200bb\u202ec\nd'), '`a b c d`');
  assert.equal(codeSpan(''), '_(empty)_');
  assert.equal(codeSpan('x'.repeat(100), 10), `\`${'x'.repeat(9)}…\``);
});

test('listingUrl is built from safe ids only', () => {
  assert.equal(listingUrl(listing({ id: 'pub.ext' })), 'https://marketplace.visualstudio.com/items?itemName=pub.ext');
  assert.equal(listingUrl(listing({ marketplace: 'openvsx', id: 'ns.my.ext' })), 'https://open-vsx.org/extension/ns/my.ext');
  assert.equal(listingUrl(listing({ marketplace: 'npm', id: '@scope/pkg' })), 'https://www.npmjs.com/package/%40scope/pkg');
  assert.equal(listingUrl(listing({ marketplace: 'jetbrains', id: 'com.x', numericId: 31580 })), 'https://plugins.jetbrains.com/plugin/31580');
  assert.equal(listingUrl(listing({ marketplace: 'jetbrains', id: 'com.x', numericId: '1/../evil' })), null);
  assert.equal(listingUrl(listing({ id: 'javascript:alert(1)' })), null);
  assert.equal(listingUrl(listing({ id: 'a b' })), null);
  assert.equal(listingUrl(listing({ marketplace: 'npm', id: '../evil' })), null);
});

test('buildMarkdown marks new findings, lists errors and ends with the key marker', () => {
  const findings = findImpostors([
    listing({ id: 'evil.ai-engineering-fluency', publisher: 'evil|x', displayName: 'AI Engineering Fluency' }),
  ]);
  const md = buildMarkdown({
    findings,
    errors: [{ marketplace: 'npm', query: 'q', message: '503 Service Unavailable' }],
    newKeys: new Set(['vscode:evil.ai-engineering-fluency']),
    checkedAt: '2026-01-01',
  });
  assert.match(md, /\| 🆕 \| VS Code Marketplace \| `evil.ai-engineering-fluency` \|/);
  assert.match(md, /`evil\|x`/);
  assert.match(md, /- npm: `503 Service Unavailable`/);
  assert.ok(md.trimEnd().endsWith('<!-- ds02-keys: vscode:evil.ai-engineering-fluency -->'));

  const empty = buildMarkdown({ findings: [], errors: [], newKeys: new Set(), checkedAt: '2026-01-01' });
  assert.match(empty, /No lookalike listings found\./);
  assert.ok(empty.trimEnd().endsWith('<!-- ds02-keys:  -->'));
  assert.equal(parseKnownKeys(empty).size, 0);
});

// ── collectListings / CLI args ──────────────────────────────────────────────

test('collectListings keeps going when one marketplace fails', async () => {
  const { listings, errors } = await collectListings(
    {
      vscode: async (q) => [listing({ id: `a.${q}` })],
      npm: async () => {
        throw new Error('boom');
      },
    },
    ['one', 'two'],
  );
  assert.deepEqual(listings.map((l) => l.id), ['a.one', 'a.two']);
  assert.deepEqual(errors.map((e) => `${e.marketplace}/${e.query}/${e.message}`), ['npm/one/boom', 'npm/two/boom']);
});

test('parseArgs accepts the documented flags and rejects others', () => {
  assert.deepEqual(parseArgs(['--json', 'a.json', '--markdown', 'b.md', '--known', 'k.txt']), {
    json: 'a.json',
    markdown: 'b.md',
    known: 'k.txt',
  });
  assert.throws(() => parseArgs(['--nope']), /Unknown argument/);
});

// ── CL-04: npm scope lookalikes and exact-name probes ───────────────────────

test('npmScopeReason flags scopes resembling @rajbos, not ours or unrelated ones', () => {
  const npm = (id) => listing({ marketplace: 'npm', id, name: id, displayName: id });
  for (const id of ['@rajb0s/cli', '@rajbso/x', '@rajos/x', '@rajbos-dev/x', '@RAJB0S/x']) {
    assert.match(npmScopeReason(npm(id)) || '', /npm scope resembles "@rajbos"/, id);
  }
  for (const id of ['@rajbos/ai-engineering-fluency', '@babel/core', '@iflow-mcp/rajbos_tools', 'rajbos-tools', '@robots/x']) {
    assert.equal(npmScopeReason(npm(id)), null, id);
  }
  // Only npm has scopes.
  assert.equal(npmScopeReason(listing({ id: '@rajb0s/x' })), null);
});

test('findImpostors reports a lookalike scope even when the package name is unrelated', () => {
  const found = findImpostors([
    listing({ marketplace: 'npm', id: '@rajb0s/utils', name: '@rajb0s/utils', displayName: '@rajb0s/utils', publisher: 'someone' }),
    listing({ marketplace: 'npm', id: '@rajbos/utils', name: '@rajbos/utils', displayName: '@rajbos/utils', publisher: 'robbos' }),
  ]);
  assert.deepEqual(found.map((f) => f.key), ['npm:@rajb0s/utils']);
  assert.match(found[0].reason, /npm scope resembles/);
});

test('scopeTypos lists one-edit variants and never the scope itself', () => {
  const typos = scopeTypos('rajbos');
  for (const t of ['ajbos', 'rajbo', 'rajos', 'rjabos', 'rajbso', 'rajb0s', 'rajbo5']) assert.ok(typos.includes(t), t);
  assert.ok(!typos.includes('rajbos'));
  assert.ok(typos.every((t) => t.length >= 5 && t.length <= 6));
});

test('npmProbeNames covers unscoped copies, separator variants, scope typos and product-named internal names', () => {
  const names = npmProbeNames();
  for (const name of [
    'ai-engineering-fluency',
    'ai_engineering_fluency',
    'aiengineeringfluency',
    'ai-engineering-fluency-sharing-server',
    '@rajb0s/ai-engineering-fluency',
    '@rajbso/ai-engineering-fluency-sharing-server',
    'ai-engineering-fluency-desktop',
  ]) {
    assert.ok(names.includes(name), name);
  }
  // Never our own scope (nobody else can publish there), never generic internal names.
  for (const owned of OWNED_NPM_NAMES) assert.ok(!names.includes(owned), owned);
  assert.ok(!names.some((n) => n.startsWith('@rajbos/')));
  assert.ok(!names.includes('release-video'));
  // Every candidate is a valid npm name and would itself be reported if registered.
  for (const name of names) {
    assert.match(name, /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, name);
    assert.ok(matchReason({ marketplace: 'npm', id: name, name, displayName: name }), name);
  }
  assert.ok(names.length < 60, `keep the weekly probe small (${names.length})`);
});

/** Minimal fetch stub: answers by URL, records what was asked. */
function stubFetch(responses) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const r = responses[url];
    if (!r) return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) };
    return { ok: r.status === 200, status: r.status, statusText: r.statusText || '', json: async () => r.body };
  };
  return { impl, calls };
}

test('probeNpmName returns null for an unregistered name and a listing for a registered one', async () => {
  const { impl, calls } = stubFetch({
    'https://registry.npmjs.org/@rajb0s%2Fai-engineering-fluency': {
      status: 200,
      body: { name: '@rajb0s/ai-engineering-fluency', description: 'Totally the real one', maintainers: [{ name: 'squatter', email: 'sentinel-email@example.invalid' }] },
    },
  });
  assert.equal(await probeNpmName('ai-engineering-fluency', impl), null);
  const found = await probeNpmName('@rajb0s/ai-engineering-fluency', impl);
  assert.deepEqual(calls, ['https://registry.npmjs.org/ai-engineering-fluency', 'https://registry.npmjs.org/@rajb0s%2Fai-engineering-fluency']);
  assert.equal(found.marketplace, 'npm');
  assert.equal(found.id, '@rajb0s/ai-engineering-fluency');
  assert.equal(found.publisher, 'squatter');
  // Maintainer e-mail addresses are never carried into the report.
  assert.ok(!JSON.stringify(found).includes('sentinel-email'));
  const [finding] = findImpostors([found]);
  assert.match(finding.reason, /contains "AI Engineering Fluency"/);
  assert.match(finding.reason, /npm scope resembles "@rajbos"/);
});

test('probeNpmName throws on registry errors other than 404', async () => {
  const { impl } = stubFetch({ 'https://registry.npmjs.org/ai-engineering-fluency': { status: 503, statusText: 'Service Unavailable' } });
  await assert.rejects(probeNpmName('ai-engineering-fluency', impl), /503/);
});

test('collectListings runs probes after searches and records a failing probe per name', async () => {
  const { listings, errors } = await collectListings(
    { npm: async () => [listing({ marketplace: 'npm', id: 'from-search' })] },
    ['q'],
    {
      npm: {
        names: ['taken', 'free', 'broken'],
        lookup: async (name) => {
          if (name === 'broken') throw new Error('timeout');
          return name === 'taken' ? listing({ marketplace: 'npm', id: 'taken' }) : null;
        },
      },
    },
  );
  assert.deepEqual(listings.map((l) => l.id), ['from-search', 'taken']);
  assert.deepEqual(errors, [{ marketplace: 'npm', query: 'exact name broken', message: 'timeout' }]);
});
