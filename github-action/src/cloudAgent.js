/**
 * Copilot cloud-agent AI credits for one repository, via the `gh` CLI (agents API).
 *
 * Mirrors docs/features/CLOUD-AGENT-COST.md: `GET /agents/repos/{owner}/{repo}/tasks` lists the
 * repo's tasks; each task's `sessions[].usage` carries `{ type: 'ai_credits', amount }` in
 * nano-credits (divide by 1e9) or `{ type: 'premium_requests', amount }` for older sessions.
 * Best-effort: any failure (no gh, no permission, API change) yields zeros, never fails the run.
 */
import { execFileSync } from 'node:child_process';

import { createLookup } from './trustedExecutable.js';

const MAX_TASK_DETAILS = 100;

/** A task id safe to put in an API path: a positive integer or a short [A-Za-z0-9_-] token. */
export function isSafeTaskId(id) {
	if (typeof id === 'number') { return Number.isSafeInteger(id) && id > 0; }
	return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function ghApi(gh, token, path, jq) {
	const args = ['api', path];
	if (jq) { args.push('--jq', jq); }
	const out = execFileSync(gh.bin, args, {
		encoding: 'utf8',
		timeout: 60_000,
		maxBuffer: 32 * 1024 * 1024,
		env: { ...gh.env, GH_TOKEN: token },
	});
	return out.trim();
}

/** Sum of AI credits (nano-credits / 1e9) and premium requests across the repo's recent tasks. */
export function collectCloudAgentCredits(token, owner, repo) {
	const zeros = { aiCredits: 0, premiumRequests: 0, tasksScanned: 0 };
	try {
		// gh gets the token, so it must be the installed one, never a file from the checkout.
		const lookup = createLookup();
		const gh = { bin: lookup.find('gh'), env: lookup.childEnv(process.env) };
		const listJson = ghApi(gh, token, `/agents/repos/${owner}/${repo}/tasks?per_page=100`);
		const tasks = JSON.parse(listJson || '[]');
		if (!Array.isArray(tasks)) { return zeros; }
		let aiNano = 0;
		let premium = 0;
		for (const task of tasks.slice(0, MAX_TASK_DETAILS)) {
			const id = task.id ?? task.task_id;
			// The id comes from an API response and becomes part of the next `gh api` path, so only
			// a plain id is accepted: no `/`, `..`, `?` or other path/query syntax.
			if (!isSafeTaskId(id)) { continue; }
			try {
				const detail = JSON.parse(ghApi(gh, token, `/agents/repos/${owner}/${repo}/tasks/${id}`));
				for (const session of detail.sessions ?? []) {
					const usage = session?.usage ?? {};
					const amount = Number(usage.amount ?? usage.credits ?? 0);
					if (usage.type === 'ai_credits') { aiNano += amount; }
					else if (usage.type === 'premium_requests') { premium += amount; }
				}
			} catch { /* one task failing must not sink the rest */ }
		}
		return { aiCredits: aiNano / 1e9, premiumRequests: premium, tasksScanned: Math.min(tasks.length, MAX_TASK_DETAILS) };
	} catch (err) {
		console.warn(`[pr-ai-cost] cloud-agent credits unavailable (${err.message?.split('\n')[0]}); continuing without them`);
		return zeros;
	}
}
