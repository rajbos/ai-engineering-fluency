/**
 * What Copilot code review decided for one review: the effort level and the reviewer models behind it.
 * GitHub stores this with the agent session, as JSON inside a string. The format is not documented, so
 * anything unexpected is "not recorded" (null), never a guess from the model or the price.
 */
import { parseModel } from './usage.mjs';

const LEVELS = { low: 'lite', medium: 'balanced', high: 'max', lite: 'lite', balanced: 'balanced', max: 'max' };
const PREFIX = 'gh.ccra.v1:';

function parse(text) {
	try {
		const value = JSON.parse(text);
		return value && typeof value === 'object' ? value : null;
	} catch {
		return null;
	}
}

const modelOf = raw => {
	const { model, effort } = parseModel(raw);
	return { model, effort };
};

/** Reviewers of the setup that was used; an entry without a model of its own runs on the main model. */
function reviewersOf(setup) {
	const list = typeof setup?.ensemble_config === 'string' ? parse(setup.ensemble_config) : setup?.ensemble_config;
	if (!Array.isArray(list)) return [];
	const merged = new Map();
	for (const entry of list) {
		const raw = entry?.model ?? setup.model;
		if (typeof raw !== 'string') return [];
		const reviewer = modelOf(raw);
		const key = `${reviewer.model}|${reviewer.effort}`;
		const total = merged.get(key) ?? { ...reviewer, count: 0 };
		total.count += Number.isInteger(entry.count) ? entry.count : 1;
		merged.set(key, total);
	}
	return [...merged.values()];
}

/** `{ level, adaptive, router, reviewers, combinedBy }`, or null when GitHub did not record a level. */
export function reviewChoice(session) {
	const identifiers = Array.isArray(session?.event_identifiers) ? session.event_identifiers : [];
	const raw = identifiers.find(id => typeof id === 'string' && id.startsWith(PREFIX));
	const info = raw ? parse(raw.slice(PREFIX.length)) : null;
	const level = LEVELS[info?.agent_metadata?.review_effort_level] ?? LEVELS[info?.review_effort_level];
	if (!level) return null;
	const setup = parse(info.effort_router_copilot_usage)?.ccra_router_snapshot?.effective;
	const combiner = setup?.agentic_aggregation?.model_name;
	return {
		level,
		// "auto" is the Adaptive setting: a router model picks the level for this review.
		adaptive: info.review_effort_level === 'auto',
		router: typeof info.effort_router_model === 'string' && info.effort_router_model ? info.effort_router_model : null,
		reviewers: reviewersOf(setup),
		combinedBy: typeof combiner === 'string' && combiner ? modelOf(combiner) : null,
	};
}
