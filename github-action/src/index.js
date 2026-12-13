/**
 * Entry point of the PR AI-cost GitHub Action (issue #2805; design:
 * docs/specs/pr-ai-cost-action.md).
 *
 * Zero runtime dependencies: inputs come from INPUT_* env vars, outputs are appended to
 * $GITHUB_OUTPUT, the event payload is read from $GITHUB_EVENT_PATH. Runs on node20.
 *
 * Flow: run the published CLI (`work-items --json`) on the runner checkout → optionally query
 * `gh api` for cloud-agent credits → optionally read sharing-server aggregates → post/update the
 * marker comment (mode comment/both) → optionally POST the AI-spend report (mode report/both).
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { buildCommentBody } from './commentTemplate.js';
import { finiteOrZero, formatOutputValue } from './outputs.js';
import { redactSecrets } from './redact.js';
import { isValidCliVersion, sanitizeText } from './sanitize.js';
import { upsertPrComment } from './github.js';
import { runWorkItemsJson } from './runCli.js';
import { collectCloudAgentCredits } from './cloudAgent.js';
import { buildAiSpendReport, getPrAiSpend, postAiSpend } from './sharingServer.js';

function input(name, fallback = '') {
	// The runner sets INPUT_<NAME> with the name uppercased and spaces as underscores; hyphens
	// stay in the variable name, so accept both spellings.
	const base = name.toUpperCase().replace(/ /g, '_');
	return process.env[`INPUT_${base}`] ?? process.env[`INPUT_${base.replace(/-/g, '_')}`] ?? fallback;
}

function inputBool(name, fallback) {
	const raw = input(name);
	if (raw === '') { return fallback; }
	return raw === 'true' || raw === '1' || raw === 'yes';
}

function setOutput(name, value) {
	const file = process.env.GITHUB_OUTPUT;
	// Only ever write to the runner-provided absolute output path, and only with a
	// well-formed output name — nothing here may be influenced by event/issue data.
	if (!file || !isAbsolute(file)) { return; }
	if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) { throw new Error(`invalid output name: ${name}`); }
	appendFileSync(file, `${name}=${formatOutputValue(value)}\n`);
}

function fail(message) {
	// Last line of defense for anything thrown below: never print either credential input.
	console.error(`[pr-ai-cost] ${redactSecrets(message, [input('github-token'), input('sharing-server-token')])}`);
	process.exitCode = 1;
}

function readEvent() {
	try {
		return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
	} catch {
		return {};
	}
}

function utcPeriod(date = new Date()) {
	return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function main() {
	const mode = input('mode', 'comment');
	if (!['comment', 'report', 'both'].includes(mode)) {
		throw new Error(`invalid mode "${mode}" (expected comment|report|both)`);
	}
	const token = input('github-token');
	const commentOnPr = inputBool('comment-on-pr', true);
	const serverUrl = input('sharing-server-url').replace(/\/$/, '');
	const serverToken = input('sharing-server-token');
	const windowDays = Number.parseInt(input('window-days', '30'), 10) || 30;
	const cliVersion = input('cli-version', 'latest') || 'latest';
	if (!isValidCliVersion(cliVersion)) {
		throw new Error('invalid cli-version (expected an npm version such as 0.8.1, or a dist-tag such as latest)');
	}
	const includeCloudAgent = inputBool('include-cloud-agent', false);

	const [owner, repo] = (process.env.GITHUB_REPOSITORY || '').split('/');
	if (!owner || !repo) { throw new Error('GITHUB_REPOSITORY is not set to owner/repo'); }
	const event = readEvent();
	const prNumberRaw = input('pr-number') || event.pull_request?.number;
	const prNumber = prNumberRaw ? Number.parseInt(String(prNumberRaw), 10) : undefined;
	if ((mode === 'comment' || mode === 'both') && commentOnPr && !Number.isInteger(prNumber)) {
		throw new Error('no PR number: set the pr-number input or run on a pull_request event');
	}

	const repository = `${owner}/${repo}`;
	console.log(`[pr-ai-cost] mode=${mode} repo=${repository} pr=${prNumber ?? '-'} window=${windowDays}d cli=@${cliVersion}`);

	// 1. Local sessions on the runner, via the published CLI (all logic in shared src/).
	const payload = await runWorkItemsJson({
		cliVersion,
		windowDays,
		repository,
		prNumber,
		workspace: process.env.GITHUB_WORKSPACE || process.cwd(),
	});
	const totals = payload.totals ?? { sessions: 0, tokens: 0, interactions: 0 };
	const local = {
		sessions: finiteOrZero(totals.sessions),
		tokens: finiteOrZero(totals.tokens),
		interactions: finiteOrZero(totals.interactions),
		costUsd: finiteOrZero(totals.costUsd),
		copilotCredits: finiteOrZero(totals.copilotCredits),
		corrections: finiteOrZero(totals.corrections),
	};

	// 2. Cloud-agent credits for the repo, via gh api (optional).
	const cloud = includeCloudAgent ? collectCloudAgentCredits(token, owner, repo) : { aiCredits: 0, premiumRequests: 0, tasksScanned: 0 };

	// 3. Sharing-server aggregates (optional).
	let server = { sessions: 0, tokens: 0, interactions: 0, costUsd: 0, copilotCredits: 0, corrections: 0 };
	if (serverUrl && prNumber) {
		const aggregate = await getPrAiSpend(serverUrl, serverToken, owner, repo, prNumber);
		server = {
			sessions: aggregate.sessions ?? 0,
			tokens: aggregate.tokens ?? 0,
			interactions: aggregate.interactions ?? 0,
			costUsd: aggregate.estimatedCostUsd ?? 0,
			copilotCredits: aggregate.copilotCredits ?? 0,
			corrections: aggregate.corrections ?? 0,
		};
	}

	// 4. PR comment (mode comment/both, comment-on-pr true).
	if ((mode === 'comment' || mode === 'both') && commentOnPr) {
		const items = (payload.items ?? []).map((item) => ({ ...item, title: sanitizeText(item.title ?? '') }));
		const body = buildCommentBody({
			local,
			server,
			cloudCredits: cloud.aiCredits,
			items,
			repository,
			prNumber,
			windowDays,
			cliPackage: `@rajbos/ai-engineering-fluency@${cliVersion}`,
			updatedAt: new Date().toISOString(),
		});
		const comment = await upsertPrComment(token, owner, repo, prNumber, body);
		setOutput('comment-id', comment.id);
		setOutput('comment-url', comment.url);
		console.log(`[pr-ai-cost] comment ${comment.id} ${comment.url}`);
	}

	// 5. Sharing-server report (mode report/both).
	let reported = false;
	if ((mode === 'report' || mode === 'both') && serverUrl) {
		if (!serverToken) { throw new Error('sharing-server-token is required when reporting to a sharing server'); }
		const report = buildAiSpendReport({
			period: utcPeriod(),
			prNumber,
			windowDays,
			totals: { ...totals, workItems: payload.items?.length ?? 0 },
			cloudCredits: cloud.aiCredits,
			cliVersion,
			generatedAt: new Date().toISOString(),
		});
		reported = await postAiSpend(serverUrl, serverToken, owner, repo, report);
		console.log(`[pr-ai-cost] ai-spend report ${reported ? 'accepted' : 'failed'}`);
	}

	setOutput('pr-sessions', local.sessions);
	setOutput('pr-tokens', local.tokens);
	setOutput('pr-cost-usd', local.costUsd);
	setOutput('pr-ai-credits', local.copilotCredits + finiteOrZero(cloud.aiCredits));
	setOutput('pr-corrections', local.corrections);
	setOutput('ai-spend-reported', reported);
}

main().catch((err) => fail(err.stack || String(err)));
