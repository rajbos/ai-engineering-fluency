// src/index.js
import { appendFileSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

// src/outputs.js
function formatOutputValue(value) {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`invalid output value: ${value}`);
    }
    return String(value);
  }
  if (typeof value === "string" && /^[\x21-\x7e]*$/.test(value)) {
    return value;
  }
  throw new Error("invalid output value: expected a number, boolean or single-token string");
}
function finiteOrZero(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// src/sanitize.js
var CONTROL_AND_INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
function sanitizeText(text, maxLength = 80) {
  if (typeof text !== "string") {
    return "";
  }
  return text.replace(CONTROL_AND_INVISIBLE, "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}
var ZWSP = "&#8203;";
function escapeMarkdown(text) {
  if (typeof text !== "string") {
    return "";
  }
  return text.replace(/&/g, "&amp;").replace(/[\\`*_{}[\]()!|~]/g, "\\$&").replace(/[@#]/g, `$&${ZWSP}`).replace(/:\/\//g, `:${ZWSP}//`).replace(/www\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}
function commentText(text, maxLength = 80) {
  return escapeMarkdown(sanitizeText(text, maxLength));
}
function toLogLine(text, maxLength = 500) {
  return String(text ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, maxLength);
}
function isValidCliVersion(version) {
  return typeof version === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(version);
}

// src/commentTemplate.js
var COMMENT_MARKER = "<!-- ai-engineering-fluency:pr-ai-cost:v1 -->";
var TEMPLATE = `${COMMENT_MARKER}
### \u{1F916} AI cost of this PR \u2014 AI Engineering Fluency

| Metric | This runner (local sessions) | Sharing server (team reports) | Cloud agent (agents API) |
|---|---:|---:|---:|
| Agent sessions | {{localSessions}} | {{serverSessions}} | \u2014 |
| Tokens | {{localTokens}} | {{serverTokens}} | \u2014 |
| Interactions | {{localInteractions}} | {{serverInteractions}} | \u2014 |
| Estimated cost | {{localCost}} | {{serverCost}} | \u2014 |
| Copilot AI credits | {{localCredits}} | {{serverCredits}} | {{cloudCredits}} |
| Corrections detected | {{localCorrections}} | {{serverCorrections}} | \u2014 |

{{workItemsSection}}
_Sources: local = the {{cliPackage}} CLI run on this runner (work-items --json, last {{windowDays}} days, filtered to {{repository}}#{{prNumber}}); server = aggregates uploaded to the sharing server; cloud agent = gh api agents-repos tasks (AI credits, nano-credits/1e9). Costs are estimates from the bundled public price list, not your bill._

_Updated {{updatedAt}} \xB7 [docs](https://github.com/rajbos/ai-engineering-fluency/blob/main/docs/specs/pr-ai-cost-action.md)_
`;
var WORK_ITEMS_TEMPLATE = `#### Work items linked to #{{prNumber}} ({{count}})

{{rows}}
`;
var WORK_ITEM_ROW = "- **{{title}}** \u2014 {{sessions}} session(s), {{tokens}} tokens{{cost}}{{credits}}{{corrections}} ({{editors}})";
var EMPTY_WORK_ITEMS = "_No agent sessions linked to #{{prNumber}} were found in the scanned window._";
function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) {
    return "0";
  }
  if (n >= 1e6) {
    return `${trimNum(n / 1e6)}M`;
  }
  if (n >= 1e3) {
    return `${trimNum(n / 1e3)}K`;
  }
  return String(Math.round(n));
}
function trimNum(x) {
  return String(Math.round(x * 10) / 10);
}
function formatUsd(n) {
  if (!Number.isFinite(n) || n <= 0) {
    return "$0";
  }
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function formatCredits(n) {
  if (!Number.isFinite(n) || n <= 0) {
    return "0";
  }
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function cell(value, formatted) {
  return Number.isFinite(value) && value > 0 ? formatted : "\u2014";
}
function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (all, key) => key in values ? String(values[key]) : all);
}
function buildCommentBody(data) {
  const rows = (data.items ?? []).slice(0, 10).map((item) => {
    const corrections = finiteOrZero(item.corrections);
    return fill(WORK_ITEM_ROW, {
      title: commentText(item.title || (typeof item.id === "string" ? item.id : "")),
      sessions: Array.isArray(item.sessions) ? item.sessions.length : 0,
      tokens: formatTokens(item.tokens ?? 0),
      cost: finiteOrZero(item.costUsd) > 0 ? `, ${formatUsd(item.costUsd)} est.` : "",
      credits: finiteOrZero(item.copilotCredits) > 0 ? `, ${formatCredits(item.copilotCredits)} AI credits` : "",
      corrections: corrections > 0 ? `, ${corrections} corrections` : "",
      editors: (Array.isArray(item.editors) ? item.editors : []).map((e) => commentText(e, 40)).filter(Boolean).join(", ")
    });
  });
  const workItemsSection = rows.length > 0 ? fill(WORK_ITEMS_TEMPLATE, { prNumber: data.prNumber, count: rows.length, rows: rows.join("\n") }) : fill(EMPTY_WORK_ITEMS, { prNumber: data.prNumber });
  return fill(TEMPLATE, {
    localSessions: cell(data.local.sessions, String(data.local.sessions)),
    localTokens: cell(data.local.tokens, formatTokens(data.local.tokens)),
    localInteractions: cell(data.local.interactions, String(data.local.interactions)),
    localCost: cell(data.local.costUsd, formatUsd(data.local.costUsd)),
    localCredits: cell(data.local.copilotCredits, formatCredits(data.local.copilotCredits)),
    localCorrections: cell(data.local.corrections, String(data.local.corrections)),
    serverSessions: cell(data.server.sessions, String(data.server.sessions)),
    serverTokens: cell(data.server.tokens, formatTokens(data.server.tokens)),
    serverInteractions: cell(data.server.interactions, String(data.server.interactions)),
    serverCost: cell(data.server.costUsd, formatUsd(data.server.costUsd)),
    serverCredits: cell(data.server.copilotCredits, formatCredits(data.server.copilotCredits)),
    serverCorrections: cell(data.server.corrections, String(data.server.corrections)),
    cloudCredits: cell(data.cloudCredits, formatCredits(data.cloudCredits)),
    workItemsSection,
    repository: data.repository,
    prNumber: data.prNumber,
    windowDays: data.windowDays,
    cliPackage: escapeMarkdown(String(data.cliPackage ?? "")),
    updatedAt: data.updatedAt
  });
}

// src/redact.js
function redactSecrets(text, secrets) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
async function errorDetail(response, token, maxLength) {
  const body = await response.text().catch(() => "");
  return redactSecrets(body, [token]).slice(0, maxLength);
}
async function parseJsonBody(response, what) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} returned a body that is not JSON`);
  }
}

// src/github.js
var API_BASE = process.env.GITHUB_API_URL || "https://api.github.com";
var COMMENTS_PER_PAGE = 100;
var MAX_COMMENT_PAGES = 100;
async function request(token, method, path, body, url = `${API_BASE}${path}`) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "ai-engineering-fluency-pr-ai-cost-action",
      "X-GitHub-Api-Version": "2022-11-28",
      ...body !== void 0 ? { "Content-Type": "application/json" } : {}
    },
    body: body !== void 0 ? JSON.stringify(body) : void 0
  });
  if (!response.ok) {
    const detail = await errorDetail(response, token, 300);
    throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${toLogLine(detail, 300)}`);
  }
  return response.status === 204 ? null : await parseJsonBody(response, `GitHub API ${method} ${path}`);
}
async function getTokenIdentity(token) {
  try {
    const url = process.env.GITHUB_GRAPHQL_URL || `${API_BASE.replace(/\/v3\/?$/, "")}/graphql`;
    const result = await request(token, "POST", "/graphql", { query: "{ viewer { login databaseId } }" }, url);
    const viewer = result?.data?.viewer;
    return typeof viewer?.login === "string" && viewer.login ? { login: viewer.login, id: viewer.databaseId } : null;
  } catch (err) {
    console.warn(`[pr-ai-cost] could not look up the account of github-token (${toLogLine(err.message)})`);
    return null;
  }
}
function isAuthoredBy(comment, identity) {
  const { id, login } = comment.user ?? {};
  return typeof id === "number" && id === identity.id || login === identity.login;
}
async function findMarkerComment(token, owner, repo, prNumber) {
  let identity;
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const comments = await request(
      token,
      "GET",
      `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`
    );
    if (!Array.isArray(comments)) {
      return null;
    }
    const marked = comments.filter((c) => typeof c?.body === "string" && c.body.includes(COMMENT_MARKER));
    if (marked.length > 0 && !identity) {
      identity = await getTokenIdentity(token);
      if (!identity) {
        console.warn("[pr-ai-cost] cannot tell which marker comment is ours; posting a new comment");
        return null;
      }
    }
    const own = marked.find((c) => isAuthoredBy(c, identity));
    if (own) {
      return own;
    }
    if (comments.length < COMMENTS_PER_PAGE) {
      return null;
    }
  }
  return null;
}
function toCommentRef(comment, { owner, repo, prNumber, serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com" }) {
  const id = comment?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("GitHub API returned a comment without a valid id");
  }
  return { id, url: `${serverUrl.replace(/\/+$/, "")}/${owner}/${repo}/pull/${prNumber}#issuecomment-${id}` };
}
async function upsertPrComment(token, owner, repo, prNumber, body) {
  const where = { owner, repo, prNumber };
  const existing = await findMarkerComment(token, owner, repo, prNumber);
  if (existing) {
    const existingId = toCommentRef(existing, where).id;
    const updated = await request(token, "PATCH", `/repos/${owner}/${repo}/issues/comments/${existingId}`, { body });
    return toCommentRef(updated, where);
  }
  const created = await request(token, "POST", `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
  return toCommentRef(created, where);
}

// src/runCli.js
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";

// src/trustedExecutable.js
import { accessSync, constants, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join, posix, win32 } from "node:path";
var MAX_LINKS = 40;
function isExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
function linkTarget(path) {
  return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
}
function linksIn(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => join(dir, entry.name));
}
function checkoutDir(env = process.env) {
  return env.GITHUB_WORKSPACE || process.cwd();
}
function createResolver({ windows, path, realpath, readLink, check = () => {
} }) {
  const split = (location) => {
    if (windows ? !/^[a-z]:[\\/]/i.test(location) : !location.startsWith("/")) {
      throw new Error("not a plain absolute path");
    }
    const text = windows ? path.normalize(location) : location;
    const { root } = path.parse(text);
    return { root, names: text.slice(root.length).split(path.sep) };
  };
  const step = (folder, name) => {
    if (windows && /[. ]$|:/.test(name)) {
      throw new Error("ambiguous Windows name");
    }
    const here = path.join(folder, name);
    check(here);
    const target = readLink(here);
    if (target === null) {
      return { real: realpath(here) };
    }
    return { target: path.isAbsolute(target) ? target : `${folder}${path.sep}${target}` };
  };
  return (location) => {
    let { root: current, names } = split(location);
    let links = 0;
    while (names.length > 0) {
      const name = names.shift();
      if (name === "" || name === ".") {
        continue;
      }
      if (name === "..") {
        current = path.dirname(current);
        continue;
      }
      let next;
      try {
        next = step(current, name);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          return null;
        }
        throw error;
      }
      if (next.target === void 0) {
        split(next.real);
        check(next.real);
        current = next.real;
        continue;
      }
      links += 1;
      if (links > MAX_LINKS) {
        throw new Error("too many links");
      }
      const followed = split(next.target);
      current = followed.root;
      names = [...followed.names, ...names];
    }
    return current;
  };
}
function createLookup({
  env = process.env,
  checkout = checkoutDir(env),
  platform = process.platform,
  isExecutable = isExecutableFile,
  realpath = realpathSync.native,
  readLink = linkTarget,
  listLinks = linksIn
} = {}) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const orUntrusted = (what, location, action) => {
    try {
      return action();
    } catch (error) {
      console.warn(`[pr-ai-cost] ignoring ${what}: ${toLogLine(`${location} (${error.message})`)}`);
      return null;
    }
  };
  const checkoutRoot = orUntrusted("all of PATH, the checkout cannot be resolved", checkout, () => {
    const root = createResolver({ windows, path, realpath, readLink })(checkout);
    if (root === null) {
      throw new Error("it does not exist");
    }
    return root;
  });
  const check = (location) => {
    const relative = path.relative(checkoutRoot, location);
    if (relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      throw new Error("leads into the checkout");
    }
  };
  const follow = createResolver({ windows, path, realpath, readLink, check });
  const resolveTrusted = (location) => {
    const real = follow(location);
    if (real !== null && path.relative(checkoutRoot, real) === "") {
      throw new Error("leads into the checkout");
    }
    return real;
  };
  const resolveOutside = (dir) => dir && checkoutRoot !== null ? orUntrusted("a folder", dir, () => resolveTrusted(dir)) : null;
  const isTrustedDir = (dir) => dir !== null && orUntrusted("a PATH folder", dir, () => {
    if (dir.includes(path.delimiter)) {
      throw new Error("a child process would split this path");
    }
    for (const link of listLinks(dir)) {
      try {
        resolveTrusted(link);
      } catch (error) {
        throw new Error(`link ${path.basename(link)}: ${error.message}`);
      }
    }
    return true;
  }) === true;
  const isPathKey = (key) => windows ? key.toUpperCase() === "PATH" : key === "PATH";
  const pathKey = Object.keys(env).find(isPathKey);
  const entries = (env[pathKey] ?? (windows ? "" : "/usr/bin:/bin")).split(path.delimiter).map((entry) => resolveOutside(windows ? entry.replace(/"/g, "") : entry));
  const pathDirs = [...new Set(entries)].filter(isTrustedDir);
  return {
    resolveOutside,
    /** The absolute path of an installed tool; throws when it is not on the trusted PATH. */
    find(name) {
      const names = windows && !path.extname(name) ? [`${name}.com`, `${name}.exe`] : [name];
      for (const dir of pathDirs) {
        for (const candidate of names.map((n) => path.join(dir, n))) {
          if (isExecutable(candidate)) {
            return candidate;
          }
        }
      }
      throw new Error(`${name} was not found on PATH (the checkout and folders that are not trusted are not searched)`);
    },
    /** A copy of `source` whose PATH holds only the trusted folders. */
    childEnv(source) {
      const child = Object.fromEntries(Object.entries(source).filter(([key]) => !isPathKey(key)));
      child[pathKey ?? "PATH"] = pathDirs.join(path.delimiter);
      return child;
    }
  };
}

// src/runCli.js
var CLI_TIMEOUT_MS = 10 * 6e4;
var CREDENTIAL_ENV = /TOKEN/i;
function buildCliEnv(env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (!CREDENTIAL_ENV.test(key)) {
      clean[key] = value;
    }
  }
  return clean;
}
function createNpxDir(lookup, bases = [process.env.RUNNER_TEMP, tmpdir()]) {
  const base = bases.map(lookup.resolveOutside).find(Boolean);
  if (!base) {
    throw new Error("no temporary folder outside the checkout");
  }
  const dir = mkdtempSync(join2(base, "pr-ai-cost-npx-"));
  writeFileSync(join2(dir, "package.json"), '{"private":true}\n');
  return dir;
}
function spawnNpx(args) {
  let dir;
  try {
    const lookup = createLookup();
    const bin = lookup.find(process.platform === "win32" ? "npx.cmd" : "npx");
    dir = createNpxDir(lookup);
    return spawnSync(bin, args, {
      cwd: dir,
      encoding: "utf8",
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: lookup.childEnv(buildCliEnv(process.env))
    });
  } catch (error) {
    return { error };
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
      }
    }
  }
}
async function runWorkItemsJson({ cliVersion, windowDays, repository, prNumber }) {
  const empty = {
    lastUpdated: (/* @__PURE__ */ new Date()).toISOString(),
    windowDays,
    ...repository ? { repository } : {},
    ...prNumber !== void 0 ? { pr: prNumber } : {},
    items: [],
    ungroupedCount: 0,
    totals: { sessions: 0, tokens: 0, interactions: 0 }
  };
  const pkg = `@rajbos/ai-engineering-fluency@${cliVersion || "latest"}`;
  if (!cliVersion || cliVersion === "latest") {
    console.warn('[pr-ai-cost] cli-version is "latest" \u2014 pin it (e.g. cli-version: 0.8.1) so a compromised package release cannot run on this runner');
  }
  const args = ["-y", pkg, "work-items", "--json", "--window", String(windowDays)];
  if (repository) {
    args.push("--repository", repository);
  }
  if (prNumber !== void 0) {
    args.push("--pr", String(prNumber));
  }
  const result = spawnNpx(args);
  if (result.error) {
    console.warn(`[pr-ai-cost] could not spawn npx (${result.error.message}); continuing without local data`);
    return empty;
  }
  if (result.status !== 0) {
    console.warn(`[pr-ai-cost] CLI exited with ${result.status}; stderr: ${toLogLine(result.stderr)}`);
    return empty;
  }
  try {
    const parsed = JSON.parse(result.stdout);
    if (!parsed || !Array.isArray(parsed.items)) {
      throw new Error("payload has no items array");
    }
    return parsed;
  } catch (err) {
    console.warn(`[pr-ai-cost] could not parse CLI JSON output (${toLogLine(err.message)}); continuing without local data`);
    return empty;
  }
}

// src/cloudAgent.js
import { execFileSync } from "node:child_process";
var MAX_TASK_DETAILS = 100;
function isSafeTaskId(id) {
  if (typeof id === "number") {
    return Number.isSafeInteger(id) && id > 0;
  }
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}
function ghApi(gh, token, path, jq) {
  const args = ["api", path];
  if (jq) {
    args.push("--jq", jq);
  }
  const out = execFileSync(gh.bin, args, {
    encoding: "utf8",
    timeout: 6e4,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...gh.env, GH_TOKEN: token }
  });
  return out.trim();
}
function collectCloudAgentCredits(token, owner, repo) {
  const zeros = { aiCredits: 0, premiumRequests: 0, tasksScanned: 0 };
  try {
    const lookup = createLookup();
    const gh = { bin: lookup.find("gh"), env: lookup.childEnv(process.env) };
    const listJson = ghApi(gh, token, `/agents/repos/${owner}/${repo}/tasks?per_page=100`);
    const tasks = JSON.parse(listJson || "[]");
    if (!Array.isArray(tasks)) {
      return zeros;
    }
    let aiNano = 0;
    let premium = 0;
    for (const task of tasks.slice(0, MAX_TASK_DETAILS)) {
      const id = task.id ?? task.task_id;
      if (!isSafeTaskId(id)) {
        continue;
      }
      try {
        const detail = JSON.parse(ghApi(gh, token, `/agents/repos/${owner}/${repo}/tasks/${id}`));
        for (const session of detail.sessions ?? []) {
          const usage = session?.usage ?? {};
          const amount = Number(usage.amount ?? usage.credits ?? 0);
          if (usage.type === "ai_credits") {
            aiNano += amount;
          } else if (usage.type === "premium_requests") {
            premium += amount;
          }
        }
      } catch {
      }
    }
    return { aiCredits: aiNano / 1e9, premiumRequests: premium, tasksScanned: Math.min(tasks.length, MAX_TASK_DETAILS) };
  } catch (err) {
    console.warn(`[pr-ai-cost] cloud-agent credits unavailable (${err.message?.split("\n")[0]}); continuing without them`);
    return zeros;
  }
}

// src/sharingServer.js
async function request2(baseUrl, token, method, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...token ? { Authorization: `Bearer ${token}` } : {},
      ...body !== void 0 ? { "Content-Type": "application/json" } : {},
      Accept: "application/json",
      "User-Agent": "ai-engineering-fluency-pr-ai-cost-action"
    },
    body: body !== void 0 ? JSON.stringify(body) : void 0,
    signal: AbortSignal.timeout(3e4)
  });
  if (!response.ok) {
    const detail = await errorDetail(response, token, 200);
    throw new Error(`sharing server ${method} ${path} failed: ${response.status} ${toLogLine(detail, 200)}`);
  }
  return parseJsonBody(response, `sharing server ${method} ${path}`);
}
async function getPrAiSpend(baseUrl, token, owner, repo, prNumber) {
  try {
    const data = await request2(baseUrl, token, "GET", `/api/repos/${owner}/${repo}/ai-spend?pr=${prNumber}`);
    return data?.aggregate ?? emptyAggregate();
  } catch (err) {
    console.warn(`[pr-ai-cost] sharing-server PR aggregate unavailable (${err.message}); continuing without it`);
    return emptyAggregate();
  }
}
function emptyAggregate() {
  return { sessions: 0, tokens: 0, interactions: 0, estimatedCostUsd: 0, copilotCredits: 0, corrections: 0, uploaders: 0 };
}
async function postAiSpend(baseUrl, token, owner, repo, payload) {
  try {
    await request2(baseUrl, token, "POST", `/api/repos/${owner}/${repo}/ai-spend`, payload);
    return true;
  } catch (err) {
    console.warn(`[pr-ai-cost] sharing-server report failed (${err.message})`);
    return false;
  }
}
function buildAiSpendReport({ period, prNumber, windowDays, totals, cloudCredits, cliVersion, generatedAt }) {
  return {
    period,
    ...prNumber ? { prNumber } : {},
    windowDays,
    sessions: totals.sessions ?? 0,
    interactions: totals.interactions ?? 0,
    tokens: totals.tokens ?? 0,
    estimatedCostUsd: round4(totals.costUsd ?? 0),
    copilotCredits: round4((totals.copilotCredits ?? 0) + (cloudCredits ?? 0)),
    corrections: totals.corrections ?? 0,
    workItems: totals.workItems ?? 0,
    ...cloudCredits ? { cloudAgentCredits: round4(cloudCredits) } : {},
    generatedAt,
    clientVersion: cliVersion
  };
}
function round4(n) {
  return Math.round(n * 1e4) / 1e4;
}

// src/index.js
function input(name, fallback = "") {
  const base = name.toUpperCase().replace(/ /g, "_");
  return process.env[`INPUT_${base}`] ?? process.env[`INPUT_${base.replace(/-/g, "_")}`] ?? fallback;
}
function inputBool(name, fallback) {
  const raw = input(name);
  if (raw === "") {
    return fallback;
  }
  return raw === "true" || raw === "1" || raw === "yes";
}
function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file || !isAbsolute(file)) {
    return;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
    throw new Error(`invalid output name: ${name}`);
  }
  appendFileSync(file, `${name}=${formatOutputValue(value)}
`);
}
function fail(message) {
  console.error(`[pr-ai-cost] ${redactSecrets(message, [input("github-token"), input("sharing-server-token")])}`);
  process.exitCode = 1;
}
function readEvent() {
  try {
    return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return {};
  }
}
function utcPeriod(date = /* @__PURE__ */ new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}
async function main() {
  const mode = input("mode", "comment");
  if (!["comment", "report", "both"].includes(mode)) {
    throw new Error(`invalid mode "${mode}" (expected comment|report|both)`);
  }
  const token = input("github-token");
  const commentOnPr = inputBool("comment-on-pr", true);
  const serverUrl = input("sharing-server-url").replace(/\/$/, "");
  const serverToken = input("sharing-server-token");
  const windowDays = Number.parseInt(input("window-days", "30"), 10) || 30;
  const cliVersion = input("cli-version", "latest") || "latest";
  if (!isValidCliVersion(cliVersion)) {
    throw new Error("invalid cli-version (expected an npm version such as 0.8.1, or a dist-tag such as latest)");
  }
  const includeCloudAgent = inputBool("include-cloud-agent", false);
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || "").split("/");
  if (!owner || !repo) {
    throw new Error("GITHUB_REPOSITORY is not set to owner/repo");
  }
  const event = readEvent();
  const prNumberRaw = input("pr-number") || event.pull_request?.number;
  const prNumber = prNumberRaw ? Number.parseInt(String(prNumberRaw), 10) : void 0;
  if ((mode === "comment" || mode === "both") && commentOnPr && !Number.isInteger(prNumber)) {
    throw new Error("no PR number: set the pr-number input or run on a pull_request event");
  }
  const repository = `${owner}/${repo}`;
  console.log(`[pr-ai-cost] mode=${mode} repo=${repository} pr=${prNumber ?? "-"} window=${windowDays}d cli=@${cliVersion}`);
  const payload = await runWorkItemsJson({
    cliVersion,
    windowDays,
    repository,
    prNumber
  });
  const totals = payload.totals ?? { sessions: 0, tokens: 0, interactions: 0 };
  const local = {
    sessions: finiteOrZero(totals.sessions),
    tokens: finiteOrZero(totals.tokens),
    interactions: finiteOrZero(totals.interactions),
    costUsd: finiteOrZero(totals.costUsd),
    copilotCredits: finiteOrZero(totals.copilotCredits),
    corrections: finiteOrZero(totals.corrections)
  };
  const cloud = includeCloudAgent ? collectCloudAgentCredits(token, owner, repo) : { aiCredits: 0, premiumRequests: 0, tasksScanned: 0 };
  let server = { sessions: 0, tokens: 0, interactions: 0, costUsd: 0, copilotCredits: 0, corrections: 0 };
  if (serverUrl && prNumber) {
    const aggregate = await getPrAiSpend(serverUrl, serverToken, owner, repo, prNumber);
    server = {
      sessions: aggregate.sessions ?? 0,
      tokens: aggregate.tokens ?? 0,
      interactions: aggregate.interactions ?? 0,
      costUsd: aggregate.estimatedCostUsd ?? 0,
      copilotCredits: aggregate.copilotCredits ?? 0,
      corrections: aggregate.corrections ?? 0
    };
  }
  if ((mode === "comment" || mode === "both") && commentOnPr) {
    const items = (payload.items ?? []).map((item) => ({ ...item, title: sanitizeText(item.title ?? "") }));
    const body = buildCommentBody({
      local,
      server,
      cloudCredits: cloud.aiCredits,
      items,
      repository,
      prNumber,
      windowDays,
      cliPackage: `@rajbos/ai-engineering-fluency@${cliVersion}`,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    const comment = await upsertPrComment(token, owner, repo, prNumber, body);
    setOutput("comment-id", comment.id);
    setOutput("comment-url", comment.url);
    console.log(`[pr-ai-cost] comment ${comment.id} ${comment.url}`);
  }
  let reported = false;
  if ((mode === "report" || mode === "both") && serverUrl) {
    if (!serverToken) {
      throw new Error("sharing-server-token is required when reporting to a sharing server");
    }
    const report = buildAiSpendReport({
      period: utcPeriod(),
      prNumber,
      windowDays,
      totals: { ...totals, workItems: payload.items?.length ?? 0 },
      cloudCredits: cloud.aiCredits,
      cliVersion,
      generatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    reported = await postAiSpend(serverUrl, serverToken, owner, repo, report);
    console.log(`[pr-ai-cost] ai-spend report ${reported ? "accepted" : "failed"}`);
  }
  setOutput("pr-sessions", local.sessions);
  setOutput("pr-tokens", local.tokens);
  setOutput("pr-cost-usd", local.costUsd);
  setOutput("pr-ai-credits", local.copilotCredits + finiteOrZero(cloud.aiCredits));
  setOutput("pr-corrections", local.corrections);
  setOutput("ai-spend-reported", reported);
}
main().catch((err) => fail(err.stack || String(err)));
