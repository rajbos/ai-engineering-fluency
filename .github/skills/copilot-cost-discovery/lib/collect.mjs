/** Discovers the AI spend of one repository as a flat list of records. */
import { COPILOT, mapLimited } from './github.mjs';
import { reviewChoice } from './review.mjs';
import { scriptCheck } from './scripts.mjs';
import { parseModel, parseUsageArtifact, parseUsageLog, round, sessionCredits, unzip } from './usage.mjs';
import { calledNoModel, executedSteps, looksLikeAiWorkflow, neverStarted, safeSteps } from './workflow.mjs';

const CONCURRENCY = 6;
const NO_MODEL_CALL = { aic: 0, models: [], costSource: 'no-model-call', reason: null };
const reportsCost = record => record.aic !== null && record.costSource !== 'no-model-call';
const DAY_MS = 86_400_000;
/** Which check a stored record had for a model call; raise it to look at the jobs of runs without a cost once more. */
const MODEL_CALL_CHECK = 2;
/** All steps of a run of GitHub Code Quality that only does static analysis. A run with any other step stays unknown. */
const CODEQL_STEPS = new Set(['Checkout repository', 'Setup proxy for registries', 'Initialize CodeQL', 'Perform CodeQL Analysis', 'Record Successful outcome']);
/** Runs that belong to an agent session. */
const SESSION_KINDS = ['code-review', 'cloud-agent', 'other-agent', 'security-agent'];

const DYNAMIC_KINDS = [
	[/^dynamic\/agents\/copilot-pull-request-reviewer$/, 'code-review'],
	[/^dynamic\/copilot-pull-request-reviewer\//, 'code-review'],
	[/^dynamic\/agents\/github-advanced-security$/, 'security-agent'],
	[/^dynamic\/github-code-scanning\/ai-scan$/, 'ai-security-scan'],
	[/^dynamic\/github-code-quality\//, 'code-quality'],
	[/^dynamic\/copilot-swe-agent\//, 'cloud-agent'],
	[/^dynamic\/agents\//, 'other-agent'],
];

/** Kind of AI workflow by its path, or null when the path alone does not say. */
export function classifyPath(path) {
	const dynamic = DYNAMIC_KINDS.find(([pattern]) => pattern.test(path));
	if (dynamic) return dynamic[1];
	// GitHub Agentic Workflows (gh-aw) compile `name.md` to `name.lock.yml`.
	return /^\.github\/workflows\/.+\.lock\.ya?ml$/.test(path) ? 'agentic-workflow' : null;
}

/**
 * Whether a stored record can be reused instead of read again. Reasons that can still change
 * (missing token, failed read, cost not published yet) are retried.
 */
export function isSettled(record, now = Date.now()) {
	if (!record || (record.status === 'in_progress' || record.status === 'queued')) return false;
	if (record.aic !== null) return true;
	if (record.reason === 'no-user-token' || record.reason === 'read-failed') return false;
	return now - Date.parse(record.createdAt) > 3 * DAY_MS;
}

export function sessionKind(session) {
	if (session.agent_slug === 'copilot-pr-reviews' || session.event_type === 'review-request') return 'code-review';
	if (String(session.event_type).startsWith('code_scanning')) return 'security-agent';
	if (session.agent_slug === 'copilot-swe-agent') return 'cloud-agent';
	return 'other-agent';
}

/**
 * Pull request of a run. GitHub drops the link for dynamic runs and closed pull requests, so fall
 * back to the head commit and then, for PR-bound runs, to the newest PR on that branch.
 */
export function attributePullRequest(run, pulls) {
	const linked = run.pull_requests?.[0]?.number;
	if (linked) return linked;
	const bySha = pulls.find(p => p.head?.sha === run.head_sha);
	if (bySha) return bySha.number;
	if (run.event !== 'dynamic' && !run.event?.startsWith('pull_request')) return null;
	const repo = run.head_repository?.full_name;
	const onBranch = pulls
		.filter(p => p.head?.ref === run.head_branch && p.head?.repo?.full_name === repo && p.created_at <= run.created_at)
		.sort((a, b) => b.created_at.localeCompare(a.created_at));
	return onBranch[0]?.number ?? null;
}

/**
 * The jobs that really ran, each as the list of its copies. "Re-run failed jobs" lists untouched jobs
 * again in the new attempt, with another id but their original name and times. Jobs of one attempt are
 * never copies of each other, even when a matrix gives them the same name.
 */
export function distinctJobs(jobs) {
	const byKey = new Map();
	for (const job of jobs) {
		if (job.conclusion === 'skipped') continue;
		const key = JSON.stringify([job.name, job.started_at, job.completed_at]);
		const known = byKey.get(key) ?? [];
		byKey.set(key, known);
		const original = known.find(copies => copies.every(copy => copy.run_attempt !== job.run_attempt));
		if (original) original.push(job); else known.push([job]);
	}
	return [...byKey.values()].flat();
}

/** Minutes on GitHub-hosted runners, in total and per operating system, because their prices differ. */
export function jobMinutes(jobs) {
	const byOs = {};
	for (const [job] of distinctJobs(jobs)) {
		if (!job.started_at || !job.completed_at || job.labels?.includes('self-hosted')) continue;
		const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
		const os = job.labels?.some(l => l.startsWith('macos')) ? 'macos'
			: job.labels?.some(l => l.startsWith('windows')) ? 'windows' : 'linux';
		byOs[os] = (byOs[os] ?? 0) + Math.max(1, Math.ceil(ms / 60_000));
	}
	return {
		actionsMinutes: Object.values(byOs).reduce((sum, minutes) => sum + minutes, 0),
		minutesByOs: byOs,
		runnerOs: ['macos', 'windows'].find(os => byOs[os]) ?? 'linux',
	};
}

async function listPulls(rest, repo, since) {
	const pulls = [];
	for await (const page of rest.pages(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc`)) {
		for (const pr of page) {
			if (pr.updated_at < since) return pulls;
			pulls.push(pr);
		}
	}
	return pulls;
}

/** Runs created since `since`, listed per week to stay under GitHub's 1,000 results per filter. */
async function listRuns(rest, repo, workflowId, since, now) {
	const runs = new Map();
	for (let from = Date.parse(since); from <= now; from += 7 * DAY_MS) {
		const day = t => new Date(t).toISOString().slice(0, 10);
		const range = `${day(from)}..${day(Math.min(from + 6 * DAY_MS, now))}`;
		for (const run of await rest.all(`/repos/${repo}/actions/workflows/${workflowId}/runs?created=${range}`, 'workflow_runs', 10)) {
			runs.set(run.id, run);
		}
	}
	return [...runs.values()];
}

async function sessionsOfPull(userClient, pullId) {
	const sessions = new Map();
	for (let page = 1; page <= 20; page++) {
		const body = await userClient.json(`${COPILOT}/agents/sessions/resource/pull/${pullId}?page_size=100&page_number=${page}`);
		const before = sessions.size;
		for (const s of body.sessions ?? []) sessions.set(s.id, s);
		if ((body.sessions?.length ?? 0) < 20 || sessions.size === before) break;
	}
	return [...sessions.values()];
}

/**
 * Agent sessions of the pull requests. `lastRead` ({ at, since }) is the last scan that read all of
 * them: pull requests without changes since then keep their stored sessions, which saves calls with the user token.
 * Reviews stored before `review` existed are read once more to add it.
 */
async function collectSessions({ repo, userClient, pulls: allPulls, since, now, previous, lastRead, warn, log }) {
	if (!userClient) {
		if (!lastRead) warn('Cost per code review and agent session is unavailable: run publish-reviews.mjs on your own machine to add it (see the README).');
		// Sessions that publish-reviews.mjs added earlier: their runs need no record of their own.
		const known = [...previous.values()].filter(r => r.repo === repo && r.id.startsWith('session:') && r.createdAt >= since);
		return { records: known.map(r => ({ ...r })), complete: false };
	}
	// Three days of margin, because the cost of a session can appear later (see isSettled).
	const unchangedBefore = lastRead && lastRead.since <= since ? Date.parse(lastRead.at) - 3 * DAY_MS : -Infinity;
	const incomplete = new Set([...previous.values()]
		.filter(r => r.repo === repo && r.id.startsWith('session:') && r.kind === 'code-review' && r.review === undefined && r.createdAt >= since).map(r => r.pr));
	const pulls = allPulls.filter(pr => Date.parse(pr.updated_at) >= unchangedBefore || incomplete.has(pr.number));
	const unchanged = new Set(allPulls.filter(pr => !pulls.includes(pr)).map(pr => pr.number));
	const kept = [...previous.values()].filter(r => r.repo === repo && r.id.startsWith('session:') && unchanged.has(r.pr) && r.createdAt >= since);
	log(`  reading the agent sessions of ${pulls.length} pull request(s), ${unchanged.size} unchanged since the last scan`);
	let denied = false;
	let failed = 0;
	let firstError = null;
	const found = [];
	await mapLimited(pulls, CONCURRENCY, async pr => {
		if (denied) return;
		try {
			for (const session of await sessionsOfPull(userClient, pr.id)) {
				if (session.created_at >= since) found.push({ session, pr });
			}
		} catch (error) {
			firstError ??= error;
			if (error.status === 401 || error.status === 403) denied = true;
			else failed++;
		}
	});
	if (firstError) log(`  first failed session call: ${firstError.message}`);
	if (denied) {
		warn(`This token may not read Copilot agent sessions: cost per code review is unavailable (HTTP ${firstError.status}).`);
		return { records: [], complete: false, denied: true };
	}
	if (failed) warn(`Agent sessions of ${failed} pull request(s) could not be read (HTTP ${firstError.status ?? 'error'}).`);

	const tasks = new Map();
	const needed = found.filter(f => !isSettled(previous.get(`session:${f.session.id}`), now) && f.session.task_id);
	log(`  reading the cost of ${needed.length} new session(s)`);
	const unread = new Set();
	await mapLimited([...new Set(needed.map(f => f.session.task_id))], CONCURRENCY, async id => {
		try {
			// Same data as GET /agents/repos/{owner}/{repo}/tasks/{id}, which allows only 60 calls per window.
			const task = await userClient.json(`${COPILOT}/agents/tasks/${encodeURIComponent(id)}`);
			for (const s of task.sessions ?? []) tasks.set(s.id, s);
		} catch {
			unread.add(id);
		}
	});
	if (unread.size) warn(`${unread.size} agent task(s) could not be read, so their cost is missing.`);

	const records = found.map(({ session, pr }) => {
		const id = `session:${session.id}`;
		const old = previous.get(id);
		const choice = sessionKind(session) === 'code-review' ? { review: reviewChoice(session) ?? old?.review ?? null } : {};
		if (isSettled(old, now)) return { ...old, ...choice };
		const detail = tasks.get(session.id);
		const aic = sessionCredits(detail);
		const { model, effort } = parseModel(detail?.model ?? session.model);
		const kind = sessionKind(session);
		return {
			id,
			repo,
			kind,
			workflow: null,
			runId: session.workflow_run_id || null,
			pr: pr.number,
			prTitle: pr.title,
			createdAt: session.created_at,
			status: session.state ?? null,
			aic,
			costSource: aic === null ? 'none' : 'agent-task',
			reason: aic !== null ? null : unread.has(session.task_id) ? 'read-failed' : 'not-in-api',
			models: model === 'unknown' ? [] : [{ model, effort, aic: aic ?? 0 }],
			...choice,
			actionsMinutes: old?.actionsMinutes ?? 0,
			...(old?.minutesByOs ? { minutesByOs: old.minutesByOs } : {}),
			runnerOs: old?.runnerOs ?? 'linux',
			url: pr.html_url,
		};
	});
	return { records: [...kept.map(r => ({ ...r })), ...records], complete: !failed && !unread.size };
}

/**
 * Usage of a run whose session is not listed with a pull request, by the session that its log names. The log can
 * hold text from others, so only a session that GitHub says belongs to this run counts. Null when there is none.
 */
async function usageFromSession(userClient, run, log) {
	const ids = [...new Set([...log.matchAll(/\bCOPILOT_AGENT_SESSION_ID: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/g)].map(m => m[1]))].slice(0, 5);
	const read = async path => {
		try {
			return await userClient.json(`${COPILOT}/agents/${path}`);
		} catch (error) {
			if (error.status === 404) return null;
			throw error;
		}
	};
	try {
		const sessions = (await Promise.all(ids.map(id => read(`sessions/${id}`)))).filter(s => s?.workflow_run_id === run.id);
		if (sessions.length === 0) return null;
		const details = await Promise.all(sessions.map(async session => {
			const task = session.task_id ? await read(`tasks/${encodeURIComponent(session.task_id)}`) : null;
			return task?.sessions?.find(s => s.id === session.id) ?? null;
		}));
		const credits = details.map(sessionCredits);
		const known = credits.every(aic => aic !== null);
		const models = sessions.map((session, i) => ({ ...parseModel(details[i]?.model ?? session.model), aic: credits[i] ?? 0 })).filter(m => m.model !== 'unknown');
		return {
			aic: known ? round(credits.reduce((sum, aic) => sum + aic, 0)) : null,
			models,
			costSource: known ? 'agent-task' : 'none',
			reason: known ? null : 'not-in-api',
			session: sessions[0],
		};
	} catch {
		return { aic: null, models: [], costSource: 'none', reason: 'read-failed' };
	}
}

async function usageFromArtifact(rest, repo, runId) {
	const artifacts = await rest.all(`/repos/${repo}/actions/runs/${runId}/artifacts`, 'artifacts', 3);
	const artifact = artifacts.find(a => a.name === 'usage' || a.name.endsWith('-usage'));
	if (!artifact) return { models: null, expired: false };
	if (artifact.expired) return { models: null, expired: true };
	const files = unzip(await rest.buffer(`/repos/${repo}/actions/artifacts/${artifact.id}/zip`));
	return { models: parseUsageArtifact(files), expired: false };
}

async function usageFromLogs(rest, repo, jobs) {
	let log = '';
	let expired = false;
	for (const copies of distinctJobs(jobs)) {
		if (neverStarted(copies[0])) continue;
		let found = false;
		for (const { id } of copies) {
			try {
				log += `${await rest.text(`/repos/${repo}/actions/jobs/${id}/logs`)}\n`;
				found = true;
				break;
			} catch (error) {
				// Logs expire; anything else is a real failure.
				if (error.status !== 404 && error.status !== 410) throw error;
			}
		}
		if (!found) expired = true;
	}
	return { usage: parseUsageLog(log), expired, log };
}

/** The jobs of an agentic workflow that call a model, also in a matrix (`agent (linux)`) or a called workflow (`x / agent`). */
const MODEL_JOB = /(?:^|\/ )(?:agent|detection)(?: \(.*\))?$/;

/**
 * AI Credits, models, where they were read and, when missing, why. `isFree` judges a run by its steps; a cost in
 * the log is better evidence than that, so the log goes first. `fromSession` finds the cost by the session in the log.
 */
async function runUsage(rest, repo, kind, run, jobs, { isFree = async () => false, fromSession = async () => null } = {}) {
	let expired = false;
	if (kind === 'agentic-workflow') {
		const modelJobs = jobs.filter(j => MODEL_JOB.test(j.name));
		// Without a known model job, only a run in which nothing ran is certain to be free.
		if ((modelJobs.length ? modelJobs : jobs).every(j => j.conclusion === 'skipped')) {
			return NO_MODEL_CALL;
		}
		const artifact = await usageFromArtifact(rest, repo, run.id);
		if (artifact.models) {
			const aic = round(artifact.models.reduce((sum, m) => sum + m.aic, 0));
			return { aic, models: artifact.models, costSource: 'usage-artifact', reason: null };
		}
		expired = artifact.expired;
	}
	const logs = await usageFromLogs(rest, repo, jobs);
	const bySession = logs.usage ? null : await fromSession(logs.log);
	if (bySession) return bySession;
	// Without the log of every job the sum may be too low, and that is not a known cost.
	if (!logs.usage?.aic && await isFree()) return NO_MODEL_CALL;
	if (logs.usage && !logs.expired) return { ...logs.usage, costSource: 'usage-log', reason: null };
	return { aic: null, models: [], costSource: 'none', reason: expired || logs.expired ? 'expired' : 'no-usage-reported' };
}

const sourceOf = (rest, repo, path, ref) => rest.text(
	`/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`,
	{ Accept: 'application/vnd.github.raw' },
);

/**
 * Judges whether a run of `workflow` called no model, by the workflow file from the time of the run: a step
 * that is harmless today may have called a model back then. GitHub does not say which version ran. It is
 * the one of the run's commit or, for events such as `pull_request_target`, of the default branch, so both
 * have to agree, and so do the scripts that its steps started. Today's file says nothing about older runs: its
 * steps can have other names. The default branch goes first: its few versions are read once, so runs that did call
 * a model take no calls of their own.
 */
function freeRunCheck(rest, repo, workflow, scriptsMayCallModel) {
	const versions = new Map();
	const stepsAt = sha => {
		if (!versions.has(sha)) {
			versions.set(sha, sourceOf(rest, repo, workflow.path, sha).then(safeSteps, error => {
				if (error.status === 404) return null;
				throw error;
			}));
		}
		return versions.get(sha);
	};
	const freeAt = async (jobs, sha) => {
		const steps = await stepsAt(sha);
		return calledNoModel(jobs, steps) && !await scriptsMayCallModel(sha, executedSteps(jobs, steps));
	};
	let commits;
	return async (run, jobs) => {
		if (calledNoModel(jobs, null)) return true;
		if (!workflow.source) return false;
		commits ??= rest.all(`/repos/${repo}/commits?path=${encodeURIComponent(workflow.path)}`, undefined, 3);
		// Newest first. None means that the file was not on the default branch yet.
		const onDefault = (await commits).find(c => Date.parse(c.commit.committer.date) <= Date.parse(run.created_at));
		return (!onDefault || await freeAt(jobs, onDefault.sha)) && freeAt(jobs, run.head_sha);
	};
}

/** AI workflows of the repository. `configured` ones were named by the user, `detected` ones hold a Copilot token. */
async function findWorkflows(rest, repo, configured, onlyConfigured, warn) {
	const workflows = await rest.all(`/repos/${repo}/actions/workflows`, 'workflows');
	const wanted = new Set(configured.map(path => path.split('/').pop()));
	const targets = [];
	for (const w of workflows) {
		const own = w.path.startsWith('.github/workflows/');
		if (own && wanted.delete(w.path.split('/').pop())) {
			const kind = classifyPath(w.path) ?? 'custom-workflow';
			let source = null;
			if (kind === 'custom-workflow') try { source = await sourceOf(rest, repo, w.path); } catch { /* removed: only runs without jobs can be judged */ }
			targets.push({ ...w, kind, source });
			continue;
		}
		if (onlyConfigured) continue;
		const kind = classifyPath(w.path);
		if (kind) { targets.push({ ...w, kind }); continue; }
		if (!own || w.state !== 'active') continue;
		try {
			const source = await sourceOf(rest, repo, w.path);
			if (looksLikeAiWorkflow(source)) targets.push({ ...w, kind: 'custom-workflow', detected: true, source });
		} catch { /* removed or renamed: nothing to count */ }
	}
	for (const file of wanted) warn(`Configured workflow ${file} was not found.`);
	return targets;
}

async function collectRuns({ rest, repo, pulls, since, now, previous, sessionRecords, configured, onlyConfigured, userClient, warn, log }) {
	const sessionsByRun = new Map();
	for (const record of sessionRecords) {
		if (record.runId && !sessionsByRun.has(record.runId)) sessionsByRun.set(record.runId, record);
	}
	const records = [];
	const blindSpots = [];
	const scriptsMayCallModel = scriptCheck(rest, repo);
	let failed = 0;

	/** Reads one run; returns its record, or null when a session record covers it. */
	async function readRun(workflow, run, isFree) {
		const id = `run:${run.id}`;
		const session = sessionsByRun.get(run.id);
		const attempt = run.run_attempt ?? 1;
		const cached = previous.get(session?.id ?? id);
		const settled = cached?.attempt === attempt && isSettled(cached, now);
		const judged = ['custom-workflow', 'code-quality'].includes(workflow.kind) && !session;
		const bySession = userClient && SESSION_KINDS.includes(workflow.kind) && !session;
		// Stored before this check for a model call existed: look at the jobs once, the logs were already read.
		const unchecked = settled && judged && workflow.source !== null && cached.aic === null && cached.modelCallChecked !== MODEL_CALL_CHECK;
		// Stored before sessions were looked up by the log: read the run once more.
		const unsearched = settled && bySession && cached.aic === null && !cached.sessionChecked;
		if (settled && !unchecked && !unsearched) return session ? null : cached;

		const jobs = await rest.all(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=all`, 'jobs', 3);
		if (unchecked) return { ...cached, ...(await isFree(run, jobs) ? NO_MODEL_CALL : {}), modelCallChecked: MODEL_CALL_CHECK };
		const shared = { workflow: workflow.name, event: run.event, attempt, ...jobMinutes(jobs), url: run.html_url };
		if (session) {
			// Runs behind a session never print a usage block, so their logs are not worth a download.
			Object.assign(session, shared);
			return null;
		}
		// Reviews and agents report their cost through sessions, which need a user token, not in their logs.
		const { session: found, ...usage } = !userClient && ['code-review', 'cloud-agent', 'other-agent'].includes(workflow.kind)
			? { aic: null, models: [], costSource: 'none', reason: 'no-user-token' }
			: await runUsage(rest, repo, workflow.kind, run, jobs, {
				...(judged ? { isFree: () => isFree(run, jobs) } : {}),
				...(bySession ? { fromSession: text => usageFromSession(userClient, run, text) } : {}),
			});
		const pr = found?.resource_type === 'pull' && found.resource_number ? found.resource_number : attributePullRequest(run, pulls);
		return {
			id,
			repo,
			kind: workflow.kind,
			runId: run.id,
			pr,
			prTitle: pulls.find(p => p.number === pr)?.title ?? null,
			createdAt: run.created_at,
			status: run.conclusion,
			...usage,
			...(found && workflow.kind === 'code-review' ? { review: reviewChoice(found) } : {}),
			...shared,
			...(judged && workflow.source !== null ? { modelCallChecked: MODEL_CALL_CHECK } : {}),
			...(bySession ? { sessionChecked: true } : {}),
		};
	}

	async function readRuns(workflow, runs) {
		const isFree = workflow.kind === 'code-quality'
			? async (_, jobs) => calledNoModel(jobs, CODEQL_STEPS)
			: freeRunCheck(rest, repo, workflow, scriptsMayCallModel);
		const out = await mapLimited(runs, CONCURRENCY, async run => {
			try {
				return await readRun(workflow, run, isFree);
			} catch {
				failed++;
				return null;
			}
		});
		return out.filter(Boolean);
	}

	for (const workflow of await findWorkflows(rest, repo, configured, onlyConfigured, warn)) {
		const runs = (await listRuns(rest, repo, workflow.id, since, now))
			.filter(run => run.status === 'completed' && run.conclusion !== 'skipped')
			.sort((a, b) => b.created_at.localeCompare(a.created_at));
		log(`  ${workflow.name} (${workflow.kind}): ${runs.length} run(s)`);
		const found = await readRuns(workflow, runs);
		// A detected workflow may only look like it calls a model, so without any cost it is named instead of
		// counted. That takes all of its runs: the only one with a cost can be an old one.
		if (!workflow.detected || found.some(reportsCost)) {
			records.push(...found);
		} else if (runs.length > 0) {
			blindSpots.push({ workflow: workflow.name, path: workflow.path, runs: runs.length });
		}
	}
	if (failed) warn(`${failed} workflow run(s) could not be read.`);
	return { records, blindSpots };
}

/** Days this repository keeps logs and artifacts; null when the token may not read the setting. */
async function retentionDays(rest, repo) {
	try {
		return (await rest.json(`/repos/${repo}/actions/permissions/artifact-and-log-retention`)).days ?? null;
	} catch {
		return null;
	}
}

/** Only the agent sessions of a repository, for publish-reviews.mjs. `info` is the repository from the API. */
export async function collectReviews({ rest, userClient, info, since, now = Date.now(), previous = new Map(), lastRead = null, log = () => {} }) {
	const repo = info.full_name;
	const warnings = [];
	const warn = message => { warnings.push(message); log(`  ! ${message}`); };
	log(`${repo}:`);
	const pulls = await listPulls(rest, repo, since);
	const { records, complete, denied } = await collectSessions({ repo, userClient, pulls, since, now, previous, lastRead, warn, log });
	if (denied) throw new Error('the Copilot API refused the token');
	const sessionsRead = complete ? { at: new Date(now).toISOString(), since } : lastRead;
	return { repo: { name: repo, private: info.private, coverageSince: since, sessionsRead, warnings }, records };
}

/**
 * @param configured workflow paths or file names the user listed for this repository
 * @param onlyConfigured read just those workflows (the repository itself is not in the repo list)
 */
export async function collectRepo({
	rest, userClient, repo, since, now = Date.now(), previous = new Map(), lastRead = null, configured = [], onlyConfigured = false, publicOnly = false, log = () => {},
}) {
	const warnings = [];
	const warn = message => { warnings.push(message); log(`  ! ${message}`); };
	const info = await rest.json(`/repos/${repo}`);
	if (publicOnly && info.private) throw new Error('private repository skipped');
	log(`${repo}:`);
	const pulls = await listPulls(rest, repo, since);
	log(`  ${pulls.length} pull request(s) updated since ${since.slice(0, 10)}`);
	const { records: sessions, complete } = onlyConfigured
		? { records: [], complete: false }
		: await collectSessions({ repo, userClient, pulls, since, now, previous, lastRead, warn, log });
	const sessionsRead = complete ? { at: new Date(now).toISOString(), since } : lastRead;
	log(`  ${sessions.length} agent session(s)`);
	const { records, blindSpots } = await collectRuns({
		rest, repo, pulls, since, now, previous, sessionRecords: sessions, configured, onlyConfigured, userClient, warn, log,
	});
	log(`  ${records.length} workflow run(s) without a session`);
	return {
		repo: { name: repo, private: info.private, coverageSince: since, retentionDays: await retentionDays(rest, repo), onlyConfigured, sessionsRead, blindSpots, warnings },
		records: [...sessions, ...records],
	};
}
