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
} = require('./marketplace-impostor-search.js');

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
