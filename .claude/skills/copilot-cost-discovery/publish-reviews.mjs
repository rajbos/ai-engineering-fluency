#!/usr/bin/env node
/**
 * Adds the cost of Copilot code reviews to the published report, from your own machine.
 *
 * Only the token of a signed-in user can read that cost, so the workflow cannot do it without storing
 * one. This uses your `gh` login, sends it to GitHub only, and pushes the result to gh-pages.
 * It never asks anything, because it also runs as a scheduled task: it checks first, says what it will do, and does it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { mergeRecords, useRepoName } from './discover.mjs';
import { resolveAuth } from './lib/auth.mjs';
import { collectReviews } from './lib/collect.mjs';
import { COPILOT } from './lib/github.mjs';
import { main as render } from './report.mjs';

const HELP = `Adds Copilot code review costs to the published report, with your gh login.

  node publish-reviews.mjs [options]

Pushes to the gh-pages branch of --remote without asking. Everyone can see the result when that
repository is public. Use --dry-run to look at the report first: that needs no push access.

  --dry-run             Write the report to --out and push nothing
  --out <dir>           Folder for --dry-run (default: site)
  --repo <owner/name>   Repository to read, repeatable (default: those in the report and in the configuration file)
  --config <file>       Configuration file (default: config.local.json, if it exists)
  --days <n>            Days to look back (default: 90)
  --remote <url>        GitHub repository with the gh-pages branch (default: origin of this clone)
  -h, --help            Show this help

Before it reads any review it checks your gh login, your push access and the published report.
Exit code 0: everything was read, and published unless this was a dry run. Exit code 1: nothing was
published, or only a part could be read. The last message says which.
`;

const DEFAULT_CONFIG = 'config.local.json';
const BRANCH = 'gh-pages';
const PUSH_ATTEMPTS = 4;
const here = path.dirname(fileURLToPath(import.meta.url));

/** Adds the reviews of `results` to the published data. */
export function applyReviews(published, results, now = Date.now()) {
	let data = published;
	for (const { repo } of results) data = useRepoName(data, repo.name);
	const repos = new Map(data.repos.map(r => [r.name, r]));
	for (const { repo } of results) {
		const old = repos.get(repo.name) ?? { retentionDays: null, blindSpots: [], warnings: [], coverageSince: repo.coverageSince };
		repos.set(repo.name, {
			...old,
			name: repo.name,
			private: repo.private,
			coverageSince: old.coverageSince < repo.coverageSince ? old.coverageSince : repo.coverageSince,
			onlyConfigured: false,
			sessionsRead: repo.sessionsRead,
			warnings: [...old.warnings.filter(w => !/agent (session|task)/i.test(w)), ...repo.warnings],
		});
	}
	return {
		...data,
		generatedAt: new Date(now).toISOString(),
		repos: [...repos.values()].sort((a, b) => a.name.localeCompare(b.name)),
		records: mergeRecords(data.records, results.flatMap(r => r.records)),
	};
}

/** Repositories to read: those reported on, except the ones that are only there for one workflow. */
export function reviewRepos(published, configured = []) {
	const names = new Map(published.repos.filter(r => !r.onlyConfigured).map(r => [r.name.toLowerCase(), r.name]));
	for (const name of configured) if (!name.endsWith('/*') && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
	return [...names.values()];
}

/** Runs `change` on the newest gh-pages and pushes; starts over when someone else pushed first. */
export function pushChange({ git, change, attempts = PUSH_ATTEMPTS, log = () => {} }) {
	for (let attempt = 1; ; attempt++) {
		change();
		git('add', '-A');
		git('commit', '-q', '-m', 'Update Copilot code review costs');
		try {
			git('push', '-q', 'origin', 'HEAD:gh-pages');
			return;
		} catch (error) {
			if (attempt >= attempts) throw new Error(`Could not push to gh-pages after ${attempts} attempts: ${error.message}.`);
			log('gh-pages could not be updated, trying again on its newest version');
			git('fetch', '-q', '--depth', '1', 'origin', 'gh-pages');
			git('reset', '-q', '--hard', 'FETCH_HEAD');
		}
	}
}

/** Runs git without prompts: nobody answers them in a scheduled task. */
export function runGit(args, cwd) {
	try {
		return execFileSync('git', args, {
			cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
		}).trim();
	} catch (error) {
		// Without credentials: a remote can hold them (https://user:token@github.com/...).
		throw new Error(`git ${args[0]}: ${String(error.stderr || error.message).trim().replace(/\/\/[^@/\s]*@/g, '//')}`);
	}
}

/** `owner/name` of a github.com remote (https or ssh), or null. */
export function remoteRepo(remote) {
	const match = /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]*@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/|(?:[^@/\s]+@)?github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
	return match?.[1] ?? null;
}

/** Repositories of the configuration file. Only a file that was asked for has to exist. */
export function configuredRepos(file) {
	if (file === undefined && !fs.existsSync(DEFAULT_CONFIG)) return [];
	const name = file ?? DEFAULT_CONFIG;
	if (!fs.existsSync(name)) throw new Error(`The configuration file ${name} does not exist.`);
	let repos;
	try {
		repos = JSON.parse(fs.readFileSync(name, 'utf8'))?.repos ?? [];
	} catch (error) {
		throw new Error(`The configuration file ${name} cannot be read: ${error.message}`);
	}
	if (!Array.isArray(repos) || !repos.every(r => /^[\w-]+\/([\w.-]+|\*)$/.test(r))) {
		throw new Error(`"repos" in ${name} must be a list of owner/name or owner/*.`);
	}
	return repos;
}

function readPublished(file) {
	const fix = `Restore an earlier version from the history of the ${BRANCH} branch.`;
	if (!fs.existsSync(file)) {
		throw new Error(`The ${BRANCH} branch has no cost-data.json. Run the workflow "Copilot cost report" first, or pass the right repository with --remote.`);
	}
	let data;
	try {
		data = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		throw new Error(`cost-data.json on the ${BRANCH} branch is not valid JSON. ${fix}`);
	}
	if (data?.schemaVersion !== undefined && data?.schemaVersion !== 1) {
		throw new Error(`cost-data.json on the ${BRANCH} branch has schemaVersion ${data.schemaVersion}, which this version cannot read. Update your clone with \`git pull\`.`);
	}
	if (data?.schemaVersion !== 1 || !Array.isArray(data.repos) || !Array.isArray(data.records)) {
		throw new Error(`cost-data.json on the ${BRANCH} branch is not a cost report. ${fix}`);
	}
	return data;
}

/**
 * Replaces the names of repositories that are private, or that may be, in everything that is printed.
 * A name stays hidden until GitHub or the published report says that it is public.
 */
function nameFilter() {
	const labels = new Map();
	return {
		hide: (name, label) => labels.set(name.toLowerCase(), label),
		show: name => labels.delete(name.toLowerCase()),
		clean(text) {
			for (const [name, label] of [...labels].sort((a, b) => b[0].length - a[0].length)) {
				text = text.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), () => label);
			}
			return text;
		},
	};
}

/** The clients and name of the gh login, after checking that it can read review costs. */
async function checkLogin(authenticate) {
	let auth;
	try {
		auth = authenticate();
	} catch {
		throw new Error('No gh login found. Install the GitHub CLI and run `gh auth login`.');
	}
	if (!auth.userClient) {
		throw new Error('The gh CLI uses a token that cannot read review costs. Remove GH_TOKEN and GITHUB_TOKEN from your environment if they are set, and sign in with `gh auth login` in the browser.');
	}
	const rest = await auth.clientFor();
	let user;
	try {
		user = await rest.json('/user');
	} catch (error) {
		if (error.status === 401) throw new Error('GitHub refused your gh login. Sign in again with `gh auth login`.');
		throw new Error(`Your gh login could not be checked: ${error.message}. Try again later.`);
	}
	try {
		// The call that reads the reviews of a pull request, for one that is not yours.
		await auth.userClient.json(`${COPILOT}/agents/sessions/resource/pull/1?page_size=1&page_number=1`);
	} catch (error) {
		if (error.status === 401 || error.status === 403) {
			throw new Error(`The login ${user.login} cannot read review costs (HTTP ${error.status} from the Copilot API). Use a login with access to Copilot, signed in with \`gh auth login\` in the browser.`);
		}
		throw new Error(`The Copilot API, which has the review costs, does not answer: ${error.message}. Try again later.`);
	}
	return { auth, rest, user };
}

/** The repository to publish to, after checking that `user` may push to it. */
async function checkTarget({ rest, user, slug, dryRun, names }) {
	let target;
	try {
		target = await rest.json(`/repos/${slug}`);
	} catch (error) {
		if (error.status === 404) throw new Error(`The login ${user.login} cannot find the repository of the remote. Check --remote and \`gh auth status\`.`);
		throw new Error(`The repository of the remote could not be checked: ${error.message}. Try again later.`);
	}
	if (target.private === false) for (const name of [slug, target.full_name]) names.show(name);
	else for (const name of [slug, target.full_name]) names.hide(name, 'the private repository of the remote');
	if (!dryRun && !target.permissions?.push) {
		throw new Error(`The login ${user.login} has no push access to ${target.full_name}. Use --dry-run to only write the report on this machine, or publish from your own fork: run the workflow "Copilot cost report" there and pass it with --remote.`);
	}
	return target;
}

/** Looks up every repository, so that names and visibility are known before anything is read or printed. */
async function lookUpRepos({ rest, list, published, names, log }) {
	const found = new Map();
	const failed = [];
	let skipped = 0;
	list.forEach((name, i) => {
		if (published.repos.find(r => r.name.toLowerCase() === name.toLowerCase())?.private !== false) names.hide(name, `repository ${i + 1} of ${list.length}`);
	});
	for (const [i, configured] of list.entries()) {
		try {
			const info = await rest.json(`/repos/${configured}`);
			if (info.private === false) for (const name of [configured, info.full_name]) names.show(name);
			else for (const name of [configured, info.full_name]) names.hide(name, `private repository ${i + 1} of ${list.length}`);
			published = useRepoName(published, info.full_name);
			// Your login sees your private repositories; the published page may not.
			if (info.private && published.repos.find(r => r.name === info.full_name)?.private !== true) {
				skipped++;
				log(`${info.full_name} is not in the published report: skipped.`);
			} else found.set(info.full_name, info);
		} catch (error) {
			failed.push(configured);
			log(`${configured}: ${error.message}`);
		}
	}
	return { infos: [...found.values()], failed, skipped, published };
}

/**
 * Rejects when nothing was published and when only a part could be read.
 * @param deps replaced in the tests, which use no network
 */
export async function main(argv, { log: print = message => process.stderr.write(`${message}\n`), authenticate = () => resolveAuth({}, {}), git: execGit = runGit } = {}) {
	const { values } = parseArgs({
		args: argv,
		options: {
			repo: { type: 'string', multiple: true },
			config: { type: 'string' },
			days: { type: 'string', default: '90' },
			remote: { type: 'string' },
			'dry-run': { type: 'boolean' },
			out: { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	if (values.help) { process.stdout.write(HELP); return; }
	const dryRun = Boolean(values['dry-run']);
	const names = nameFilter();
	const log = message => print(names.clean(message));
	let work = null;
	let pushed = false;
	const cleanUp = () => {
		if (!work) return;
		try {
			fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
		} catch (error) {
			log(`Could not remove the temporary folder ${work}: ${error.code}`);
		}
	};
	const interrupted = () => {
		cleanUp();
		log('publish-reviews: Interrupted. Nothing was published.');
		process.exit(130);
	};
	for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupted);

	try {
		const days = Number(values.days);
		if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a positive whole number.');
		if (values.out !== undefined && !dryRun) throw new Error('--out only works with --dry-run. Without it, the report is published.');
		if (values.repo?.some(r => !/^[\w-]+\/[\w.-]+$/.test(r))) throw new Error('--repo must be owner/name.');
		const since = `${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
		const configured = configuredRepos(values.config);

		let remote = values.remote;
		if (remote === undefined) {
			try {
				remote = execGit(['remote', 'get-url', 'origin'], here);
			} catch (error) {
				throw new Error(`The repository to publish to is unknown (${error.message}). Run this in a clone, or pass --remote.`);
			}
		}
		const slug = remoteRepo(remote);
		if (!slug) throw new Error('The remote is not a repository on github.com. Pass one with --remote https://github.com/owner/name.');
		names.hide(slug, 'the repository of the remote');

		log('Checking your login and the published report');
		const { auth, rest, user } = await checkLogin(authenticate);
		const target = await checkTarget({ rest, user, slug, dryRun, names });
		if (!execGit(['ls-remote', '--heads', remote, `refs/heads/${BRANCH}`])) {
			throw new Error(`${target.full_name} has no ${BRANCH} branch. Run the workflow "Copilot cost report" there first.`);
		}
		work = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-hidden-costs-'));
		const git = (...args) => execGit(args, work);
		execGit(['clone', '-q', '--depth', '1', '--branch', BRANCH, '--config', 'core.autocrlf=false', remote, work]);
		const file = path.join(work, 'cost-data.json');
		const report = readPublished(file);
		if (!dryRun) {
			try {
				// Git can use another login than gh. A new branch name, so that a push by someone else does not matter.
				git('push', '-q', '--dry-run', 'origin', 'HEAD:refs/heads/publish-reviews-check');
			} catch (error) {
				throw new Error(`Git cannot push to ${target.full_name}, although the login ${user.login} can. Run \`gh auth setup-git\` to let git use that login. (${error.message})`);
			}
		}

		const list = values.repo ? reviewRepos({ repos: [] }, values.repo) : reviewRepos(report, configured);
		if (list.length === 0) throw new Error('There are no repositories to read. Pass one with --repo.');
		const { infos, failed, skipped, published } = await lookUpRepos({ rest, list, published: report, names, log });
		if (infos.length === 0) throw new Error('None of the repositories can be read.');

		const out = values.out ?? 'site';
		log(dryRun
			? `Dry run: writes the report to ${out} and pushes nothing.`
			: `Will publish to the ${BRANCH} branch of ${target.full_name}. ${target.private === false
				? 'That repository is public, so everyone can see the result.'
				: 'Check who can see its Pages site.'}`);
		log(`Reads the reviews of ${infos.map(i => i.full_name).join(', ')} as ${user.login}, from ${since.slice(0, 10)}.`);

		const results = [];
		const partial = [];
		for (const info of infos) {
			try {
				const result = await collectReviews({
					rest,
					userClient: auth.userClient,
					info,
					since,
					previous: new Map(published.records.map(r => [r.id, r])),
					lastRead: published.repos.find(r => r.name === info.full_name)?.sessionsRead ?? null,
					log,
				});
				results.push(result);
				// Every warning is about reviews that could not be read.
				if (result.repo.warnings.length) partial.push(info.full_name);
			} catch (error) {
				failed.push(info.full_name);
				log(`${info.full_name}: ${error.message}`);
			}
		}
		log(`API calls: ${Object.entries(auth.calls).map(([label, n]) => `${n} with the ${label}`).join(', ')}`);
		if (results.length === 0) throw new Error('No review costs could be read.');

		const write = folder => {
			fs.writeFileSync(file, JSON.stringify(applyReviews(readPublished(file), results)));
			render(['--in', file, '--out', folder]);
		};
		const reviews = results.flatMap(r => r.records).filter(r => r.kind === 'code-review');
		log(`${reviews.length} code review(s), ${reviews.filter(r => r.aic !== null).length} with cost`);
		if (dryRun) write(out);
		else {
			git('config', 'user.name', user.login);
			git('config', 'user.email', `${user.id}+${user.login}@users.noreply.github.com`);
			pushChange({ git, change: () => write(work), log });
			pushed = true;
		}

		const done = `${dryRun ? `Dry run: wrote the report to ${out} and pushed nothing. It has` : `Published to the ${BRANCH} branch of ${target.full_name}:`} the review costs of ${results.map(r => r.repo.name).join(', ')}.`;
		const missing = [
			failed.length && `Not updated, because of the errors above: ${failed.join(', ')}.`,
			partial.length && `Only partly read, see the warnings above: ${partial.join(', ')}.`,
		].filter(Boolean);
		if (missing.length) throw new Error(`${done} ${missing.join(' ')} Run this again to add the rest.`);
		log(`${done}${skipped ? ` Skipped ${skipped} private repository(s).` : ''}`);
	} catch (error) {
		throw new Error(names.clean(pushed || dryRun ? error.message : `${error.message.replace(/[^.!?)]$/, '$&.')} Nothing was published.`));
	} finally {
		cleanUp();
		for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, interrupted);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch(error => {
		process.stderr.write(`publish-reviews: ${error.message}\n`);
		process.exitCode = 1;
	});
}
