/**
 * Whether a run of someone's own AI workflow can have called a model, from the workflow file and the
 * jobs and steps GitHub lists for the run. Says "no" only when nothing that ran could have done so.
 */

/** A step holding the Copilot token or CLI, or code outside the workflow file, may call a model. */
export const spendsCopilotCredits = source => /\bCOPILOT_GITHUB_TOKEN\b|@github\/copilot(?:@|\s|"|'|$)/m.test(source);
/**
 * The CLI under its own name, as in `copilot -p ...` or `gh copilot`: it also takes GH_TOKEN and GITHUB_TOKEN.
 * Files and branches such as `copilot-prompt.md` and `copilot/fix` are not commands. Any other mention counts,
 * because a step that is wrongly suspected only leaves a cost unknown.
 */
const NAMES_COPILOT = /(?<![\w.-])copilot(?:\.(?:exe|cmd|ps1))?(?![\w/-]|\.\w)/;
/** The Copilot SDK, and actions that call a model or whose code is in this repository. */
const MODEL_PACKAGE = /@github\/copilot-|\buses:\s*['"]?(?:\.\.?\/|[^\s'"]*(?:copilot|ai-inference))/i;
const MAY_CALL_MODEL = block => spendsCopilotCredits(block) || NAMES_COPILOT.test(block) || MODEL_PACKAGE.test(block);
const indentOf = line => line.length - line.trimStart().length;

/**
 * Names of the steps in a workflow file that cannot call a model; null when the file does not tell.
 * Reads only the usual block layout: a step it does not recognize is missing from the result, so a
 * run that executed it is never reported as free. It cannot look inside scripts that a step starts.
 */
export function stepsWithoutModel(source) {
	const outside = [];
	const steps = [];
	let list = null; // indentation of the `steps:` key we are in
	let dash = null; // indentation of its `- ` items
	for (const line of source.split(/\r?\n/)) {
		if (!line.trim() || line.trimStart().startsWith('#')) continue;
		const indent = indentOf(line);
		const item = /^\s*-\s/.test(line);
		if (list !== null && (indent < list || (indent === list && !item))) { list = null; dash = null; }
		if (list === null) {
			if (/^\s+steps:\s*$/.test(line)) list = indent;
			else outside.push(line);
			continue;
		}
		dash ??= indent;
		if (item && indent === dash) steps.push([line.replace('-', ' ')]);
		else steps.at(-1)?.push(line);
	}
	// A token for the whole job, or a job in another file, reaches steps we cannot judge.
	if (steps.length === 0 || spendsCopilotCredits(outside.join('\n')) || outside.some(l => /^\s+uses:/.test(l))) return null;
	const safe = new Set();
	const unsafe = new Set();
	for (const block of steps) {
		const keys = Math.min(...block.map(indentOf));
		const name = block.filter(l => indentOf(l) === keys).map(l => /^\s*name:\s*(.+?)\s*$/.exec(l)?.[1]).find(Boolean)
			?.replace(/^(['"])(.*)\1$/, '$2');
		if (name) (MAY_CALL_MODEL(block.join('\n')) ? unsafe : safe).add(name);
	}
	return new Set([...safe].filter(name => !unsafe.has(name)));
}

/** Cancelled before a runner picked the job up. Any other job without steps is incomplete data. */
export const neverStarted = job => !job.steps?.length && job.conclusion === 'cancelled' && !job.runner_id;

/**
 * True when no executed step can have called a model. `jobs` must hold all attempts of the run.
 * @param safeSteps result of stepsWithoutModel
 */
export function calledNoModel(jobs, safeSteps) {
	return jobs.every(job => {
		if (job.conclusion === 'skipped') return true;
		if (!job.steps?.length) return neverStarted(job);
		return job.steps.every(step => step.conclusion === 'skipped'
			|| step.name === 'Set up job' || step.name === 'Complete job'
			|| safeSteps?.has(step.name) || safeSteps?.has(step.name.replace(/^(?:Pre|Post) /, '')));
	});
}
