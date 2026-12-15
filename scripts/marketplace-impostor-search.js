#!/usr/bin/env node
'use strict';

/**
 * DS-02 (docs/SECURITY-TESTING.md): periodic marketplace impostor search.
 *
 * Queries the public, unauthenticated search APIs of every marketplace we
 * publish to (VS Code Marketplace, Visual Studio Marketplace, Open VSX, npm,
 * JetBrains Marketplace) for our product names and close variants, and lists
 * every result whose name looks like ours but whose publisher is not ours.
 * The results are leads for a human to review, not verdicts: a lookalike
 * listing can be a legitimate, unrelated project.
 *
 * No dependencies, no auth. Node >= 18 (global fetch).
 *
 * Usage:
 *   node scripts/marketplace-impostor-search.js                 # Markdown report to stdout
 *   node scripts/marketplace-impostor-search.js --json out.json --markdown out.md
 *   node scripts/marketplace-impostor-search.js --known keys.txt
 *       keys.txt holds text (e.g. earlier issue bodies) with `<!-- ds02-keys: ... -->`
 *       markers; findings whose key appears there are not counted as new.
 *
 * Reviewed, benign lookalikes go in scripts/marketplace-impostor-allowlist.json.
 *
 * CL-04 (dependency confusion / typosquat of our npm names) adds two npm-only
 * checks the text search cannot do: packages under a scope that resembles our
 * `@rajbos` scope, and exact-name probes of the names a squatter would register
 * (unscoped copies and scope typos of the names we publish, and our
 * product-named internal package names). The name inventory comes from
 * scripts/check-dependency-sources.js, the offline per-PR half of CL-04.
 */

const fs = require('node:fs');
const path = require('node:path');
const { OWNED_NPM_NAMES, UNPUBLISHED_INTERNAL_NAMES } = require('./check-dependency-sources.js');

/** Names a user would recognise as ours, current and former. */
const PROTECTED_NAMES = ['AI Engineering Fluency', 'Copilot Token Tracker'];

/** Search terms sent to each marketplace; the matcher below decides what counts. */
const QUERIES = ['ai engineering fluency', 'engineering fluency', 'copilot token tracker', 'copilot token usage', 'rajbos'];

/** npm scopes that are ours; a package under a scope resembling one of these is a lead. */
const PROTECTED_NPM_SCOPES = ['@rajbos'];

/**
 * Our own identities per marketplace. Publisher / namespace names are the
 * authenticated account that published the listing, so they cannot be spoofed;
 * display names and vendor text can, so they are never used here.
 */
const OWNED = {
  vscode: { publishers: ['robbos'] },
  visualstudio: { publishers: ['robbos'] },
  openvsx: { publishers: ['robbos'] },
  npm: { scopes: ['@rajbos/'] },
  jetbrains: { ids: ['com.github.rajbos.ai-engineering-fluency'] },
};

const MARKETPLACE_LABELS = {
  vscode: 'VS Code Marketplace',
  visualstudio: 'Visual Studio Marketplace',
  openvsx: 'Open VSX',
  npm: 'npm',
  jetbrains: 'JetBrains Marketplace',
};

// Visually confusable characters folded to the Latin letter they imitate.
const CONFUSABLES = {
  '0': 'o', '1': 'l', '3': 'e', '5': 's', '|': 'l', '!': 'i', '$': 's',
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y', '\u0445': 'x',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u04cf': 'l', '\u0131': 'i', '\u0261': 'g', '\u03bf': 'o',
  '\u03b1': 'a', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v', '\u03c4': 't', '\u03c5': 'u',
};

/**
 * Lowercase, fold compatibility forms, strip diacritics, fold confusables and
 * drop everything that is not a Latin letter or digit, so "AI-Engineering
 * Fluency", "ai_engineering.fluency" and "\u0410\u0456 \u0415ng\u0456n\u0435\u0435r\u0456ng Flu\u0435nc\u0443" (Cyrillic)
 * all compare equal.
 */
function normalize(text) {
  const folded = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  let out = '';
  for (const ch of folded) {
    const mapped = CONFUSABLES[ch] ?? ch;
    if (/[a-z0-9]/.test(mapped)) out += mapped;
  }
  return out;
}

/**
 * Smallest edit distance between `needle` and any substring of `haystack`
 * (Sellers' approximate substring match). 0 means `haystack` contains `needle`.
 */
function approxSubstringDistance(needle, haystack) {
  if (!needle) return 0;
  let prev = new Array(needle.length + 1);
  for (let i = 0; i <= needle.length; i++) prev[i] = i;
  let best = prev[needle.length];
  for (let j = 1; j <= haystack.length; j++) {
    const cur = new Array(needle.length + 1);
    cur[0] = 0; // a match may start anywhere in the haystack
    for (let i = 1; i <= needle.length; i++) {
      const cost = needle[i - 1] === haystack[j - 1] ? 0 : 1;
      cur[i] = Math.min(prev[i] + 1, cur[i - 1] + 1, prev[i - 1] + cost);
    }
    best = Math.min(best, cur[needle.length]);
    prev = cur;
  }
  return best;
}

/** Typos tolerated: one edit per ten characters of the protected name. */
function maxDistanceFor(normalizedName) {
  return Math.floor(normalizedName.length / 10);
}

/**
 * Why a listing looks like ours, or null. Name and display name may be a
 * near miss (typosquat, homoglyph); the description must contain the name.
 */
function matchReason(listing, protectedNames = PROTECTED_NAMES) {
  const reasons = [];
  for (const name of protectedNames) {
    const needle = normalize(name);
    const limit = maxDistanceFor(needle);
    for (const field of ['name', 'displayName']) {
      const distance = approxSubstringDistance(needle, normalize(listing[field]));
      if (distance <= limit) {
        reasons.push(`${field} ${distance === 0 ? 'contains' : 'resembles'} "${name}"`);
      }
    }
    if (!reasons.some((r) => r.includes(`"${name}"`)) && normalize(listing.description).includes(needle)) {
      reasons.push(`description mentions "${name}"`);
    }
  }
  const scopeReason = npmScopeReason(listing);
  if (scopeReason) reasons.push(scopeReason);
  return reasons.length ? [...new Set(reasons)].join('; ') : null;
}

/**
 * npm only: the scope resembles one of ours (one edit, homoglyphs folded, or
 * ours with something added, like `@rajbos-dev`) without being ours.
 */
function npmScopeReason(listing, scopes = PROTECTED_NPM_SCOPES) {
  if (listing.marketplace !== 'npm') return null;
  const match = /^(@[^/]+)\//.exec(String(listing.id || ''));
  if (!match) return null;
  const scope = match[1].toLowerCase();
  for (const ours of scopes) {
    if (scope === ours) continue;
    if (approxSubstringDistance(normalize(ours), normalize(scope)) <= 1) return `npm scope resembles "${ours}"`;
  }
  return null;
}

/** True when the listing was published by one of our own accounts. */
function isOwned(listing, owned = OWNED) {
  const rules = owned[listing.marketplace] || {};
  const publisher = String(listing.publisher || '').toLowerCase();
  const id = String(listing.id || '').toLowerCase();
  if ((rules.publishers || []).includes(publisher)) return true;
  if ((rules.scopes || []).some((scope) => id.startsWith(scope))) return true;
  if ((rules.ids || []).includes(id)) return true;
  return false;
}

/** Stable key per listing; restricted to a safe charset so it can live in an HTML comment. */
function listingKey(listing) {
  return `${listing.marketplace}:${String(listing.id || '').toLowerCase()}`.replace(/[^a-z0-9._@/:-]/g, '_');
}

function isAllowlisted(listing, allowlist) {
  const key = listingKey(listing);
  return allowlist.some((entry) => listingKey(entry) === key);
}

/**
 * Filter raw listings down to findings: looks like ours, not ours, not a
 * reviewed false positive. De-duplicated by key, sorted for stable output.
 */
function findImpostors(listings, { allowlist = [], owned = OWNED, protectedNames = PROTECTED_NAMES } = {}) {
  const byKey = new Map();
  for (const listing of listings) {
    if (isOwned(listing, owned) || isAllowlisted(listing, allowlist)) continue;
    const reason = matchReason(listing, protectedNames);
    if (!reason) continue;
    const key = listingKey(listing);
    if (!byKey.has(key)) byKey.set(key, { ...listing, key, reason });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// ── Report ───────────────────────────────────────────────────────────────────

/**
 * Listing text is chosen by whoever published it and lands in a GitHub issue,
 * so it is neutralised: control/zero-width characters dropped, length capped,
 * and rendered as an inline code span (no links, mentions, HTML or markdown).
 */
function codeSpan(text, max = 80) {
  let clean = String(text || '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length > max) clean = `${clean.slice(0, max - 1)}…`;
  return clean ? `\`${clean}\`` : '_(empty)_';
}

const SAFE_ID = /^[A-Za-z0-9@][A-Za-z0-9._@/-]*$/;

/** Listing URL built from the id only, never from a URL the API returned. */
function listingUrl(listing) {
  const id = String(listing.id || '');
  if (!SAFE_ID.test(id) || id.includes('..')) return null;
  switch (listing.marketplace) {
    case 'vscode':
    case 'visualstudio':
      return `https://marketplace.visualstudio.com/items?itemName=${encodeURIComponent(id)}`;
    case 'openvsx': {
      const dot = id.indexOf('.');
      return dot > 0 && dot < id.length - 1
        ? `https://open-vsx.org/extension/${encodeURIComponent(id.slice(0, dot))}/${encodeURIComponent(id.slice(dot + 1))}`
        : null;
    }
    case 'npm':
      return `https://www.npmjs.com/package/${id.split('/').map(encodeURIComponent).join('/')}`;
    case 'jetbrains':
      return listing.numericId && /^\d+$/.test(String(listing.numericId))
        ? `https://plugins.jetbrains.com/plugin/${listing.numericId}`
        : null;
    default:
      return null;
  }
}

function keysMarker(findings) {
  return `<!-- ds02-keys: ${findings.map((f) => f.key).join(' ')} -->`;
}

/** Every key ever reported, read back from earlier issue bodies. */
function parseKnownKeys(text) {
  const keys = new Set();
  for (const match of String(text || '').matchAll(/<!-- ds02-keys: ([^>]*?) -->/g)) {
    for (const key of match[1].split(/\s+/)) if (key) keys.add(key);
  }
  return keys;
}

function buildMarkdown({ findings, errors, newKeys, checkedAt }) {
  const lines = [
    '## Marketplace impostor search (DS-02)',
    '',
    `Checked ${checkedAt} across ${Object.values(MARKETPLACE_LABELS).join(', ')}.`,
    'Each row is a listing whose name resembles ours but whose publisher is not one of our accounts.',
    'These are leads to review, not verdicts: a lookalike can be an unrelated, legitimate project.',
    '',
  ];
  if (findings.length === 0) {
    lines.push('No lookalike listings found.');
  } else {
    lines.push('| New | Marketplace | Id | Display name | Publisher | Why | Link |', '|---|---|---|---|---|---|---|');
    for (const f of findings) {
      const url = listingUrl(f);
      lines.push(
        `| ${newKeys.has(f.key) ? '🆕' : ''} | ${MARKETPLACE_LABELS[f.marketplace] || f.marketplace} | ${codeSpan(f.id)} | ` +
          `${codeSpan(f.displayName)} | ${codeSpan(f.publisher, 40)} | ${f.reason.replace(/\|/g, '/')} | ${url ? `[listing](${url})` : ''} |`,
      );
    }
  }
  if (errors.length) {
    lines.push('', '**Searches that failed this run** (results may be incomplete):', '');
    for (const e of errors) lines.push(`- ${MARKETPLACE_LABELS[e.marketplace] || e.marketplace}: ${codeSpan(e.message, 120)}`);
  }
  lines.push(
    '',
    'To triage: report a real impostor to the marketplace (see docs/SECURITY-TESTING.md, DS-02). ' +
      'Add a reviewed, benign listing to `scripts/marketplace-impostor-allowlist.json` so it is no longer reported.',
    '',
    keysMarker(findings),
  );
  return `${lines.join('\n')}\n`;
}

// ── Marketplace clients (public, unauthenticated search APIs) ───────────────

const USER_AGENT = 'ai-engineering-fluency-ds02-impostor-search';

async function getJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${new URL(url).host}`);
  return res.json();
}

/** VS Code and Visual Studio share the gallery API; the target picks the product. */
async function searchVsGallery(marketplace, target, query) {
  const body = {
    filters: [{ criteria: [{ filterType: 8, value: target }, { filterType: 10, value: query }], pageSize: 50, pageNumber: 1 }],
    flags: 0,
  };
  const data = await getJson('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=3.0-preview.1' },
    body: JSON.stringify(body),
  });
  const extensions = data?.results?.[0]?.extensions || [];
  return extensions.map((e) => ({
    marketplace,
    id: `${e.publisher?.publisherName}.${e.extensionName}`,
    name: e.extensionName,
    displayName: e.displayName,
    description: e.shortDescription,
    publisher: e.publisher?.publisherName,
  }));
}

async function searchOpenVsx(query) {
  const data = await getJson(`https://open-vsx.org/api/-/search?query=${encodeURIComponent(query)}&size=50`);
  return (data.extensions || []).map((e) => ({
    marketplace: 'openvsx',
    id: `${e.namespace}.${e.name}`,
    name: e.name,
    displayName: e.displayName,
    description: e.description,
    publisher: e.namespace,
  }));
}

async function searchNpm(query) {
  const data = await getJson(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=50`);
  return (data.objects || []).map((o) => ({
    marketplace: 'npm',
    id: o.package?.name,
    name: o.package?.name,
    displayName: o.package?.name,
    description: o.package?.description,
    publisher: o.package?.publisher?.username,
  }));
}

async function searchJetBrains(query) {
  const data = await getJson(`https://plugins.jetbrains.com/api/searchPlugins?search=${encodeURIComponent(query)}&max=20`);
  return (data.plugins || []).map((p) => ({
    marketplace: 'jetbrains',
    id: p.xmlId,
    numericId: p.id,
    name: p.xmlId,
    displayName: p.name,
    description: p.preview,
    publisher: p.vendor?.name,
  }));
}

// ── npm exact-name probes (CL-04) ────────────────────────────────────────────

/** Scope variants one edit from `scope` (without "@"): deletions, transpositions, digit homoglyphs. */
function scopeTypos(scope) {
  const out = new Set();
  for (let i = 0; i < scope.length; i++) out.add(scope.slice(0, i) + scope.slice(i + 1));
  for (let i = 0; i < scope.length - 1; i++) out.add(scope.slice(0, i) + scope[i + 1] + scope[i] + scope.slice(i + 2));
  const digits = { o: '0', l: '1', i: '1', e: '3', s: '5' };
  for (let i = 0; i < scope.length; i++) if (digits[scope[i]]) out.add(scope.slice(0, i) + digits[scope[i]] + scope.slice(i + 1));
  out.delete(scope);
  return [...out].filter(Boolean);
}

/**
 * Names a squatter would register to catch an install of ours: for each name we
 * publish, its unscoped copy (and the same with `_`, `.` or no separators) and
 * the name under each one-edit typo of our scope; plus our internal package names
 * that carry the product name, which only resolve locally today. Names under one
 * of our own scopes are never probed: nobody else can publish there.
 */
function npmProbeNames(published = OWNED_NPM_NAMES, internal = UNPUBLISHED_INTERNAL_NAMES, protectedNames = PROTECTED_NAMES) {
  const names = new Set();
  for (const full of published) {
    const match = /^@([^/]+)\/(.+)$/.exec(full);
    const base = match ? match[2] : full;
    for (const variant of [base, base.replace(/-/g, '_'), base.replace(/-/g, '.'), base.replace(/-/g, '')]) names.add(variant);
    if (match) for (const typo of scopeTypos(match[1])) names.add(`@${typo}/${base}`);
  }
  const needles = protectedNames.map(normalize);
  for (const name of internal) {
    if (needles.some((n) => normalize(name).includes(n))) names.add(name);
  }
  for (const name of [...names]) {
    if (OWNED.npm.scopes.some((scope) => name.startsWith(scope)) || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
      names.delete(name);
    }
  }
  return [...names].sort();
}

/**
 * Look one exact name up in the npm registry. Returns null when it is not
 * registered (404), otherwise a listing in the same shape as the search results.
 * Only names are read from the packument; maintainer e-mail addresses are not.
 */
async function probeNpmName(name, fetchImpl = fetch) {
  const encoded = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const res = await fetchImpl(`https://registry.npmjs.org/${encoded}`, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.npm.install-v1+json, application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from registry.npmjs.org`);
  const doc = await res.json();
  const maintainers = (Array.isArray(doc.maintainers) ? doc.maintainers : []).map((m) => String(m?.name || '')).filter(Boolean);
  return {
    marketplace: 'npm',
    id: String(doc.name || name),
    name: String(doc.name || name),
    displayName: String(doc.name || name),
    description: typeof doc.description === 'string' ? doc.description : '',
    publisher: maintainers[0] || '',
  };
}

const PROBES = {
  npm: { names: npmProbeNames(), lookup: (name) => probeNpmName(name) },
};

const SEARCHERS = {
  vscode: (q) => searchVsGallery('vscode', 'Microsoft.VisualStudio.Code', q),
  visualstudio: (q) => searchVsGallery('visualstudio', 'Microsoft.VisualStudio.Ide', q),
  openvsx: searchOpenVsx,
  npm: searchNpm,
  jetbrains: searchJetBrains,
};

/**
 * Run every query on every marketplace, then every exact-name probe; one failing
 * marketplace or name does not stop the rest. Probes default to none so callers
 * (and tests) opt in; the CLI passes PROBES.
 */
async function collectListings(searchers = SEARCHERS, queries = QUERIES, probes = {}) {
  const listings = [];
  const errors = [];
  for (const [marketplace, search] of Object.entries(searchers)) {
    for (const query of queries) {
      try {
        listings.push(...(await search(query)));
      } catch (err) {
        errors.push({ marketplace, query, message: err?.message || String(err) });
      }
    }
  }
  for (const [marketplace, probe] of Object.entries(probes)) {
    for (const name of probe.names) {
      try {
        const found = await probe.lookup(name);
        if (found) listings.push(found);
      } catch (err) {
        errors.push({ marketplace, query: `exact name ${name}`, message: err?.message || String(err) });
      }
    }
  }
  return { listings, errors };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (['--json', '--markdown', '--known', '--allowlist'].includes(flag)) args[flag.slice(2)] = argv[++i];
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return args;
}

function loadAllowlist(file) {
  if (!fs.existsSync(file)) return [];
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(data.entries) ? data.entries : [];
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const allowlist = loadAllowlist(args.allowlist || path.join(__dirname, 'marketplace-impostor-allowlist.json'));
  const known = args.known && fs.existsSync(args.known) ? parseKnownKeys(fs.readFileSync(args.known, 'utf8')) : new Set();

  const { listings, errors } = await collectListings(SEARCHERS, QUERIES, PROBES);
  const findings = findImpostors(listings, { allowlist });
  const newKeys = new Set(findings.map((f) => f.key).filter((k) => !known.has(k)));
  const markdown = buildMarkdown({ findings, errors, newKeys, checkedAt: new Date().toISOString().slice(0, 10) });

  const result = {
    checkedListings: listings.length,
    findings: findings.map(({ key, marketplace, id, displayName, publisher, reason }) => ({ key, marketplace, id, displayName, publisher, reason })),
    newKeys: [...newKeys],
    errors,
  };
  if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, 2)}\n`);
  if (args.markdown) fs.writeFileSync(args.markdown, markdown);
  if (!args.json && !args.markdown) process.stdout.write(markdown);
  for (const e of errors) console.error(`::warning::${MARKETPLACE_LABELS[e.marketplace]} search "${e.query}" failed: ${e.message}`);
  console.error(`Checked ${listings.length} listings: ${findings.length} lookalike(s), ${newKeys.size} new, ${errors.length} failed search(es).`);
  return result;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  PROTECTED_NAMES,
  PROTECTED_NPM_SCOPES,
  OWNED,
  npmScopeReason,
  scopeTypos,
  npmProbeNames,
  probeNpmName,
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
};
