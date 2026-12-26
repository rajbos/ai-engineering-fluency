/**
 * Access configuration: a personal access token, a GitHub App, or both.
 *
 * With an App, the user token is only used for the Copilot API (agent sessions and tasks). Everything
 * else (pull requests, runs, logs, artifacts) uses the App. Without an App, the token is used for both.
 * The Copilot API accepts neither App installation tokens nor personal access tokens.
 */
import { createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { COPILOT, createClient, HttpError, REST } from './github.mjs';

const b64url = value => Buffer.from(value).toString('base64url');

export function appJwt(appId, privateKey, now = Math.floor(Date.now() / 1000)) {
	const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
	const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
	const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey, 'base64url');
	return `${header}.${payload}.${signature}`;
}

function ghCliToken() {
	try {
		return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return '';
	}
}

/** Installation tokens and PATs are refused: "Personal Access Tokens are not supported for this endpoint". */
export const readsSessions = token => Boolean(token) && !/^(ghs_|ghp_|github_pat_)/.test(token);

export function resolveAuth(args, env = process.env, { ghFallback = ghCliToken, fetchFn = fetch } = {}) {
	const appId = args['app-id'] || env.COPILOT_COST_APP_ID;
	const keyFile = args['app-private-key-file'];
	const privateKey = keyFile ? fs.readFileSync(keyFile, 'utf8') : env.COPILOT_COST_APP_PRIVATE_KEY;
	if (Boolean(appId) !== Boolean(privateKey)) {
		throw new Error('A GitHub App needs both an app id and a private key.');
	}
	const pat = args.token || env.COPILOT_COST_TOKEN || '';
	const ambient = env.GITHUB_TOKEN || env.GH_TOKEN || '';
	let token = pat || ambient;
	if (!token && !appId) token = ghFallback();
	if (!token && !appId) {
		throw new Error('No credentials: pass --token / COPILOT_COST_TOKEN, or a GitHub App, or run `gh auth login`.');
	}

	/** Requests per credential, retries included. */
	const calls = {};
	const client = (label, only, getToken) => createClient(async () => {
		const value = await getToken();
		calls[label] = (calls[label] ?? 0) + 1;
		return value;
	}, { only, fetchFn });

	const userToken = [token, ambient].find(readsSessions) ?? '';
	const userClient = userToken ? client('user token, Copilot API', COPILOT, async () => userToken) : null;

	if (!appId) {
		const rest = client(`${token.startsWith('ghs_') ? 'workflow' : 'user'} token, GitHub API`, REST, async () => token);
		return { mode: 'token', clientFor: async () => rest, userClient, calls, listInstallationRepos: null };
	}

	const appClient = client('GitHub App', REST, async () => appJwt(appId, privateKey));
	const tokens = new Map();

	async function installationToken(installationId) {
		const cached = tokens.get(installationId);
		if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
		const res = await fetchFn(`${REST}/app/installations/${installationId}/access_tokens`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${appJwt(appId, privateKey)}`,
				Accept: 'application/vnd.github+json',
				'User-Agent': 'copilot-hidden-costs',
			},
		});
		if (!res.ok) throw new HttpError(`Creating an installation token: HTTP ${res.status}`, res.status);
		const body = await res.json();
		tokens.set(installationId, { token: body.token, expires: Date.parse(body.expires_at) });
		return body.token;
	}

	const clients = new Map();
	let anyInstallation = null;
	const installationClient = id => {
		if (!clients.has(id)) clients.set(id, client('GitHub App', REST, () => installationToken(id)));
		return clients.get(id);
	};

	return {
		mode: userToken ? 'app+token' : 'app',
		userClient,
		calls,
		async clientFor(repo) {
			try {
				return installationClient((await appClient.json(`/repos/${repo}/installation`)).id);
			} catch (error) {
				if (error.status !== 404) throw error;
				// Any installation of the App can read public repositories, also of other owners.
				anyInstallation ??= appClient.json('/app/installations?per_page=1').then(list => list[0]?.id ?? null);
				const id = await anyInstallation;
				if (id) return installationClient(id);
				if (!ambient) throw new Error('The GitHub App is not installed anywhere, so it cannot read repositories.');
				process.stderr.write(`The GitHub App is not installed anywhere: using the workflow token for ${repo}.\n`);
				return client('workflow token, GitHub API', REST, async () => ambient);
			}
		},
		async listInstallationRepos(owner) {
			const installations = await appClient.all('/app/installations');
			const match = installations.find(i => i.account?.login?.toLowerCase() === owner.toLowerCase());
			if (!match) throw new Error(`The GitHub App is not installed on ${owner}.`);
			return installationClient(match.id).all('/installation/repositories', 'repositories');
		},
	};
}
