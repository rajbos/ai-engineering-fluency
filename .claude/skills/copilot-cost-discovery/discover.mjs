#!/usr/bin/env node
/** Discovers Copilot AI spend for one or more repositories and writes it as JSON. See SKILL.md. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveAuth } from './lib/auth.mjs';
import { collectRepo } from './lib/collect.mjs';

const HELP = `Usage: node discover.mjs --repo owner/name [--repo owner/*] [options]

  --repo <r>                  repository, or owner/* for all of an owner's (repeatable)
  --workflows <csv>           own AI workflows that print the usage block, as
                              owner/repo/path/to/workflow.yml,... (or env COPILOT_COST_WORKFLOWS)
  --config <file>             JSON: { "repos": [], "workflows": [], "days": 90 }
                              (default config.local.json, when it exists)
  --days <n>                  look back this many days (default 90)
  --since <YYYY-MM-DD>        look back to this day instead
  --out <file>                output JSON (default data/cost-data.json)
  --merge <file>              keep history from an earlier output (default: --out)
  --public-only               skip private repositories and keep their names out of all output
  --token <t>                 token (or env COPILOT_COST_TOKEN, GITHUB_TOKEN, GH_TOKEN, \`gh auth token\`)
  --app-id <id>               GitHub App id or client id (or env COPILOT_COST_APP_ID)
  --app-private-key-file <f>  App private key (or env COPILOT_COST_APP_PRIVATE_KEY)
  --credit-usd <n>            price of one AI Credit (default 0.01)

Flags win over environment variables, and those win over the configuration file. The variable
COPILOT_COST_PRICES sets prices as JSON: { "creditUsd": 0.01, "actionsMinuteUsd": { "linux": 0.006 } }
`;

const LOCAL_CONFIG = 'config.local.json';
const ACTIONS_MINUTE_USD = { linux: 0.006, windows: 0.01, macos: 0.062 };
const NO_REPOS = `No repositories configured. Set them in one of these ways:
  - pass --repo owner/name
  - copy config.example.json to ${LOCAL_CONFIG} and list them there
  - set the variable COPILOT_COST_REPOS (in GitHub Actions: a repository variable)`;

const REPO = /^[\w.-]+\/(?:[\w.-]+|\*)$/;

/** `owner/repo/path/to/workflow.yml` entries, grouped per repository. */
export function parseWorkflows(entries) {
	const byRepo = new Map();
	for (const entry of entries) {
		const match = /^([\w.-]+\/[\w.-]+)\/((?:[\w. -]+\/)*[\w. -]+\.ya?ml)$/.exec(entry);
		if (!match) throw new Error(`Not a workflow: "${entry}" (use owner/repo/path/to/workflow.yml)`);
		const key = match[1].toLowerCase();
		const known = byRepo.get(key) ?? { repo: match[1], paths: [] };
		known.paths.push(match[2]);
		byRepo.set(key, known);
	}
	return byRepo;
}

function parseSettings(text, source) {
	let settings;
	try {
		settings = JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch (error) {
		throw new Error(`${source} is not valid JSON: ${error.message}`);
	}
	if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${source} must be a JSON object`);
	return settings;
}

/** An explicitly named file must exist; the default one is optional. */
function readConfig(file, localConfig) {
	if (file === undefined && !fs.existsSync(localConfig)) return {};
	const name = file ?? localConfig;
	if (!fs.existsSync(name)) throw new Error(`Configuration file not found: "${name}"`);
	return parseSettings(fs.readFileSync(name, 'utf8'), name);
}

export function options(argv, env = process.env, localConfig = LOCAL_CONFIG) {
	const { values } = parseArgs({
		args: argv,
		options: {
			repo: { type: 'string', multiple: true },
			config: { type: 'string' },
			days: { type: 'string' },
			since: { type: 'string' },
			out: { type: 'string' },
			merge: { type: 'string' },
			workflows: { type: 'string' },
			'public-only': { type: 'boolean' },
			token: { type: 'string' },
			'app-id': { type: 'string' },
			'app-private-key-file': { type: 'string' },
			'credit-usd': { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	if (values.help) return values;
	const config = readConfig(values.config, localConfig);
	const prices = env.COPILOT_COST_PRICES?.trim() ? parseSettings(env.COPILOT_COST_PRICES, 'COPILOT_COST_PRICES') : {};
	const fromEnv = (env.COPILOT_COST_REPOS ?? '').split(/[\s,]+/).filter(Boolean);
	const repos = values.repo?.length ? values.repo : fromEnv.length ? fromEnv : config.repos ?? [];
	for (const repo of repos) {
		if (!REPO.test(repo)) throw new Error(`Not a repository: "${repo}" (use owner/name or owner/*)`);
	}
	const csv = text => text.split(/[,\n]+/).map(t => t.trim()).filter(Boolean);
	const workflows = parseWorkflows(csv(values.workflows || env.COPILOT_COST_WORKFLOWS || '').length
		? csv(values.workflows || env.COPILOT_COST_WORKFLOWS) : config.workflows ?? []);
	if (repos.length === 0 && workflows.size === 0) throw new Error(NO_REPOS);
	const days = Number(values.days ?? config.days ?? 90);
	if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive whole number');
	const since = values.since ?? new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(since))) throw new Error('--since must be YYYY-MM-DD');
	const creditUsd = Number(values['credit-usd'] ?? prices.creditUsd ?? config.creditUsd ?? 0.01);
	if (!(creditUsd >= 0)) throw new Error('The price of an AI Credit (--credit-usd or creditUsd) must be a number');
	const actionsMinuteUsd = { ...ACTIONS_MINUTE_USD, ...config.actionsMinuteUsd, ...prices.actionsMinuteUsd };
	for (const [os, price] of Object.entries(actionsMinuteUsd)) {
		if (!Object.hasOwn(ACTIONS_MINUTE_USD, os) || typeof price !== 'number' || price < 0) {
			throw new Error('actionsMinuteUsd must have a number for linux, windows or macos');
		}
	}
	const out = values.out ?? 'data/cost-data.json';
	return {
		...values,
		repos,
		since: `${since}T00:00:00Z`,
		out,
		merge: values.merge ?? out,
		workflows,
		creditUsd,
		actionsMinuteUsd,
	};
}

async function expandRepos(auth, repos) {
	const out = new Set();
	for (const repo of repos) {
		if (!repo.endsWith('/*')) { out.add(repo); continue; }
		const owner = repo.slice(0, -2);
		let listed;
		if (auth.listInstallationRepos) {
			listed = await auth.listInstallationRepos(owner);
		} else {
			const client = await auth.clientFor(repo);
			const account = await client.json(`/users/${owner}`);
			listed = account.type === 'Organization'
				? await client.all(`/orgs/${owner}/repos?type=all`)
				: await client.all(`/users/${owner}/repos?type=owner`);
		}
		for (const r of listed) if (!r.archived && !r.fork) out.add(r.full_name);
	}
	return [...out];
}

function readPrevious(file) {
	if (!file || !fs.existsSync(file)) return { repos: [], records: [] };
	const data = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (data.schemaVersion !== 1) throw new Error(`${file}: unsupported schemaVersion ${data.schemaVersion}`);
	return data;
}

const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();

/** Earlier data under the name as GitHub spells it, so "o/Repo" and "o/repo" stay one repository. */
export function useRepoName(data, name) {
	const rename = (item, key) => (sameRepo(item[key], name) ? { ...item, [key]: name } : item);
	const repos = data.repos.map(r => rename(r, 'name'));
	return {
		...data,
		repos: repos.filter((r, i) => r.name !== name || repos.findIndex(x => x.name === name) === i),
		records: data.records.map(r => rename(r, 'repo')),
	};
}

/**
 * Earlier data without what may be private, for --public-only: only repositories recorded as public stay,
 * with their records. `isPrivate` names one that turned out to be private since.
 */
export function publicHistory(data, isPrivate = () => false) {
	const repos = data.repos.filter(r => r.private === false && !isPrivate(r.name));
	const names = new Set(repos.map(r => r.name.toLowerCase()));
	return { ...data, repos, records: data.records.filter(r => names.has(r.repo.toLowerCase())) };
}

/** Whether `old` is a cost that stays when `record` of the same run has none. */
function keepsCost(old, record) {
	if (!old || record.aic !== null || old.aic === null || old.costSource === 'no-model-call') return false;
	// The cost of an earlier attempt leaves out what the new one spent.
	return !record.id.startsWith('run:') || (old.attempt ?? 1) === (record.attempt ?? 1);
}

/**
 * New records win, but a known cost is never replaced by "unknown" (logs and artifacts expire), unless the
 * run was started again since. That a run called no model is no such cost: a later attempt can still call one.
 */
export function mergeRecords(previous, current) {
	const byId = new Map(previous.map(r => [r.id, r]));
	for (const record of current) {
		const old = byId.get(record.id);
		byId.set(record.id, keepsCost(old, record)
			? { ...record, aic: old.aic, models: old.models, costSource: old.costSource, reason: null }
			: record);
	}
	// A run first stored on its own may now be covered by its session.
	const covered = new Set();
	for (const session of [...byId.values()].filter(r => r.id.startsWith('session:') && r.runId)) {
		const run = byId.get(`run:${session.runId}`);
		if (run && !covered.has(run.id) && session.attempt === undefined) {
			const { workflow, event, attempt, actionsMinutes, minutesByOs, runnerOs, url } = run;
			byId.set(session.id, { ...session, workflow, event, attempt, actionsMinutes, ...(minutesByOs ? { minutesByOs } : {}), runnerOs, url });
		}
		covered.add(`run:${session.runId}`);
	}
	return [...byId.values()].filter(r => !covered.has(r.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function main(argv, log = message => process.stderr.write(`${message}\n`)) {
	const opts = options(argv);
	if (opts.help) { process.stdout.write(HELP); return; }
	const auth = resolveAuth(opts);
	log(`Authentication: ${auth.mode}`);
	const publicOnly = opts['public-only'] ?? false;
	let previous = readPrevious(opts.merge);
	if (publicOnly) previous = publicHistory(previous);

	const repos = await expandRepos(auth, opts.repos);
	const listed = new Set(repos.map(r => r.toLowerCase()));
	for (const { repo } of opts.workflows.values()) if (!listed.has(repo.toLowerCase())) repos.push(repo);
	const results = [];
	const failed = [];
	for (const [index, configuredName] of repos.entries()) {
		let repo = configuredName;
		let info = null;
		try {
			const rest = await auth.clientFor(repo);
			info = await rest.json(`/repos/${repo}`);
			if (publicOnly && info.private) {
				previous = publicHistory(previous, name => sameRepo(name, configuredName) || sameRepo(name, info.full_name));
				log(`Repository ${index + 1} of ${repos.length} is private or unreadable: skipped.`);
				continue;
			}
			repo = info.full_name;
			previous = useRepoName(previous, repo);
			results.push(await collectRepo({
				rest,
				userClient: auth.userClient,
				repo,
				since: opts.since,
				previous: new Map(previous.records.map(r => [r.id, r])),
				lastRead: previous.repos.find(r => r.name === repo)?.sessionsRead ?? null,
				configured: opts.workflows.get(configuredName.toLowerCase())?.paths ?? [],
				publicOnly,
				onlyConfigured: !listed.has(configuredName.toLowerCase()),
				log,
			}));
		} catch (error) {
			// A token without access gets "not found" for a repository that was made private.
			if (publicOnly && !info && error.status === 404) previous = publicHistory(previous, name => sameRepo(name, repo));
			if (publicOnly && !previous.repos.some(r => sameRepo(r.name, repo) && r.private === false)) {
				log(`Repository ${index + 1} of ${repos.length} is private or unreadable: skipped.`);
				continue;
			}
			repo = previous.repos.find(r => sameRepo(r.name, repo))?.name ?? repo;
			failed.push({ name: repo, private: null, coverageSince: opts.since, retentionDays: null, blindSpots: [], warnings: [`Not readable: ${error.message}`] });
			log(`${repo}: ${error.message}`);
		}
	}
	log(`API calls: ${Object.entries(auth.calls).map(([label, n]) => `${n} with the ${label}`).join(', ')}`);
	if (results.length === 0) throw new Error('No repository could be read.');

	const repoInfo = new Map(previous.repos.map(r => [r.name, r]));
	for (const r of [...results.map(x => x.repo), ...failed]) {
		const old = repoInfo.get(r.name);
		if (failed.includes(r) && old) { repoInfo.set(r.name, { ...old, warnings: r.warnings }); continue; }
		repoInfo.set(r.name, { ...r, coverageSince: old && old.coverageSince < r.coverageSince ? old.coverageSince : r.coverageSince });
	}
	const data = {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		since: opts.since,
		authMode: auth.mode,
		creditUsd: opts.creditUsd,
		actionsMinuteUsd: opts.actionsMinuteUsd,
		repos: [...repoInfo.values()].sort((a, b) => a.name.localeCompare(b.name)),
		records: mergeRecords(previous.records, results.flatMap(x => x.records)),
	};
	fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
	fs.writeFileSync(opts.out, `${JSON.stringify(data, null, 1)}\n`);
	log(`Wrote ${data.records.length} record(s) to ${opts.out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch(error => {
		process.stderr.write(`copilot-cost-discovery: ${error.message}\n`);
		process.exit(1);
	});
}
