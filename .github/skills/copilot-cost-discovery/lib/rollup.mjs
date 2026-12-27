/**
 * Totals, averages, trend and forecast. Used by Node and inlined into the report page, so this
 * file has no imports and touches neither the file system nor the DOM. All dates are UTC.
 */
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** The forecast averages over at most this many recent weeks. */
export const FORECAST_WEEKS = 8;

/** Monday of the week a timestamp falls in, as `YYYY-MM-DD`. */
export function weekStart(iso) {
	const d = new Date(iso);
	d.setUTCHours(0, 0, 0, 0);
	d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
	return d.toISOString().slice(0, 10);
}

export function modelLabel(m) {
	return m.effort ? `${m.model} (${m.effort})` : m.model;
}

export function recordCost(record, data) {
	const repo = data.repos.find(r => r.name === record.repo);
	// Standard GitHub-hosted runners are free for public repositories.
	const rate = os => (repo && repo.private === false ? 0 : data.actionsMinuteUsd[os] ?? data.actionsMinuteUsd.linux);
	// Records from before the minutes were kept per operating system only have the total and one system.
	const minutes = record.minutesByOs ?? { [record.runnerOs]: record.actionsMinutes ?? 0 };
	const aicUsd = (record.aic ?? 0) * data.creditUsd;
	const actionsUsd = Object.entries(minutes).reduce((sum, [os, n]) => sum + n * rate(os), 0);
	return { aicUsd, actionsUsd, usd: aicUsd + actionsUsd };
}

export const prKey = record => (record.pr === null ? null : `${record.repo}#${record.pr}`);

/** The run ended before it could call a model, so it has no cost to report. */
export const isIdle = record => record.costSource === 'no-model-call';

/** Pull requests with at least one known cost: the others would drag averages towards zero. */
export const pricedPrs = records => new Set(records.filter(r => r.pr !== null && r.aic !== null && !isIdle(r)).map(prKey)).size;

/** Totals of `records` per key; records whose key is null are left out. */
export function group(records, data, keyOf) {
	const groups = new Map();
	for (const record of records) {
		const key = keyOf(record);
		if (key === null) continue;
		if (!groups.has(key)) {
			groups.set(key, { key, runs: 0, unknown: 0, idle: 0, reviews: 0, aic: 0, actionsMinutes: 0, aicUsd: 0, actionsUsd: 0, usd: 0, maxAic: 0, prs: new Set(), models: new Set() });
		}
		const g = groups.get(key);
		const cost = recordCost(record, data);
		g.runs++;
		if (record.aic === null) g.unknown++;
		if (isIdle(record)) g.idle++;
		if (record.kind === 'code-review') g.reviews++;
		if (record.pr !== null) g.prs.add(prKey(record));
		for (const m of record.models) g.models.add(modelLabel(m));
		g.aic += record.aic ?? 0;
		g.maxAic = Math.max(g.maxAic, record.aic ?? 0);
		g.actionsMinutes += record.actionsMinutes ?? 0;
		g.aicUsd += cost.aicUsd;
		g.actionsUsd += cost.actionsUsd;
		g.usd += cost.usd;
	}
	return [...groups.values()].map(g => {
		const known = g.runs - g.unknown - g.idle;
		return { ...g, prs: g.prs.size, models: [...g.models].sort(), known, avgAic: known ? g.aic / known : null };
	});
}

/** Runs without a reported cost per kind, most first, with the number of runs per reason. */
export function missingCost(records) {
	const kinds = new Map();
	for (const record of records) {
		if (record.aic !== null) continue;
		const entry = kinds.get(record.kind) ?? { kind: record.kind, runs: 0, reasons: new Map() };
		entry.runs++;
		entry.reasons.set(record.reason, (entry.reasons.get(record.reason) ?? 0) + 1);
		kinds.set(record.kind, entry);
	}
	return [...kinds.values()].sort((a, b) => b.runs - a.runs)
		.map(entry => ({ ...entry, reasons: [...entry.reasons].sort((a, b) => b[1] - a[1]) }));
}

/**
 * Workflows that look like they call a model but of which no run reported a cost. They have no records, so the
 * filters are applied here. Their model is unknown: with a model chosen they are left out.
 */
export function silentWorkflows(repos, { repo = '', sources = new Set(), model = '' } = {}) {
	if (model || (sources.size && !sources.has('custom-workflow'))) return [];
	return repos.filter(r => !repo || r.name === repo).flatMap(r => r.blindSpots.map(b => ({ repo: r.name, workflow: b.workflow, runs: b.runs })));
}

/** Review effort levels of Copilot code review, cheapest first. */
export const REVIEW_LEVELS = { lite: 'Lite', balanced: 'Balanced', max: 'Max' };

export const reviewersLabel = review => (review?.reviewers ?? []).map(m => `${m.count}× ${modelLabel(m)}`).join(', ');

/**
 * Copilot code reviews per effort level and set of reviewer models, cheapest level first. `level` is
 * null for reviews without a recorded level. Both shares only cover reviews with a known cost, so that
 * they can be compared; without any, `reviewShare` covers all reviews.
 */
export function reviewChoices(records, data) {
	const reviews = records.filter(r => r.kind === 'code-review');
	const order = Object.keys(REVIEW_LEVELS);
	const priced = reviews.filter(r => r.aic !== null);
	const cost = priced.reduce((sum, r) => sum + r.aic, 0);
	const summary = keyOf => group(reviews, data, keyOf).map(g => {
		const { review } = reviews.find(r => keyOf(r) === g.key);
		return { ...g, level: review?.level ?? null, review: review ?? null, reviewShare: priced.length ? g.known / priced.length : g.runs / reviews.length, costShare: g.known && cost ? g.aic / cost : null };
	}).sort((a, b) => (order.indexOf(a.level) + 4) % 4 - (order.indexOf(b.level) + 4) % 4 || b.known - a.known || b.runs - a.runs);
	return {
		reviews: reviews.length,
		priced: priced.length,
		recorded: reviews.filter(r => r.review).length,
		adaptive: reviews.filter(r => r.review?.adaptive).length,
		levels: summary(r => r.review?.level ?? ''),
		setups: summary(r => JSON.stringify([r.review?.level, reviewersLabel(r.review), r.review?.combinedBy])),
	};
}

/** Levels of one pull request's reviews in order, such as `Max ×3, Balanced`; empty when none is recorded. */
export function effortSequence(records) {
	const reviews = records.filter(r => r.kind === 'code-review').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	if (!reviews.some(r => r.review)) return '';
	const steps = [];
	for (const { review } of reviews) {
		const name = REVIEW_LEVELS[review?.level] ?? 'not recorded';
		if (steps.at(-1)?.name === name) steps.at(-1).count++; else steps.push({ name, count: 1 });
	}
	return steps.map(s => (s.count > 1 ? `${s.name} ×${s.count}` : s.name)).join(', ');
}

/**
 * One entry per pull request with a Copilot code review, its reviews in order. `usd` is the AI cost of
 * the `known` reviews only, and null when none of them has a known cost.
 */
export function reviewTimeline(records, data) {
	const pulls = new Map();
	for (const record of records) {
		if (record.kind !== 'code-review' || record.pr === null) continue;
		const key = prKey(record);
		if (!pulls.has(key)) pulls.set(key, { key, repo: record.repo, pr: record.pr, title: record.prTitle, reviews: [] });
		pulls.get(key).reviews.push(record);
	}
	return [...pulls.values()].map(pull => {
		const reviews = pull.reviews.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		const priced = reviews.filter(r => r.aic !== null);
		const usd = priced.length ? priced.reduce((sum, r) => sum + r.aic, 0) * data.creditUsd : null;
		return { ...pull, reviews, known: priced.length, last: reviews.at(-1).createdAt, usd };
	});
}

/** Orders for the timeline. Pull requests without a known cost come last, not first as if they were free. */
export const TIMELINE_ORDERS = {
	cost: (a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.reviews.length - a.reviews.length,
	reviews: (a, b) => b.reviews.length - a.reviews.length || (b.usd ?? -1) - (a.usd ?? -1),
	newest: (a, b) => b.last.localeCompare(a.last),
};

/** Repository names without their owner, except when two owners have a repository with that name. */
export function repoLabels(names) {
	const short = name => name.slice(name.indexOf('/') + 1);
	const all = [...new Set(names)];
	return new Map(all.map(name => [name, all.some(other => other !== name && short(other).toLowerCase() === short(name).toLowerCase()) ? name : short(name)]));
}

/**
 * What a Copilot code review costs per repository, highest average first. Everything is about the `known`
 * reviews with a known cost; repositories without one are left out. `usd` is AI cost only. Per level,
 * `share` is its part of the reviews and `costShare` its part of the cost, null when the cost is zero.
 */
export function compareRepos(records, data) {
	const repos = new Map();
	for (const record of records) {
		if (record.kind !== 'code-review' || record.aic === null || isIdle(record)) continue;
		repos.set(record.repo, [...(repos.get(record.repo) ?? []), record]);
	}
	const cost = list => list.reduce((sum, r) => sum + r.aic, 0) * data.creditUsd;
	return [...repos].map(([repo, reviews]) => {
		const onPr = reviews.filter(r => r.pr !== null);
		const prs = new Set(onPr.map(prKey)).size;
		const total = cost(reviews);
		const levels = [...Object.keys(REVIEW_LEVELS), null].map(level => {
			const own = reviews.filter(r => (r.review?.level ?? null) === level);
			return { level, known: own.length, share: own.length / reviews.length, costShare: total ? cost(own) / total : null, average: own.length ? cost(own) / own.length : null };
		}).filter(l => l.known);
		return { repo, known: reviews.length, usd: cost(reviews), average: cost(reviews) / reviews.length, prs, perPr: prs ? cost(onPr) / prs : null, reviewsPerPr: prs ? onPr.length / prs : null, levels };
	}).sort((a, b) => b.average - a.average || a.repo.localeCompare(b.repo));
}

/** The findings need this many runs with a known cost: a share of three reviews says nothing. */
export const FINDING_MIN = 10;

/**
 * Up to three plain sentences about the records, most telling first. In `parts`, every second entry is a
 * figure to stress. `pull` is the pull request a sentence is about, and `named` marks a sentence with
 * repository names. Only known costs count, and a sentence is left out when there is too little data
 * behind it.
 */
export function findings(records, data) {
	const money = v => `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	const percentage = v => `${Math.round(100 * v)}%`;
	const found = [];
	const reviews = records.filter(r => r.kind === 'code-review');
	const priced = reviews.filter(r => r.aic !== null);
	const enough = priced.length >= FINDING_MIN;

	const max = enough ? reviewChoices(reviews, data).levels.find(g => g.level === 'max') : null;
	if (max?.known >= 3 && max.reviewShare < 0.5 && max.costShare >= 1.5 * max.reviewShare) {
		found.push({ id: 'max', parts: ['', percentage(max.costShare), ' of the review cost came from ', percentage(max.reviewShare), ' of the reviews: the ones at effort level Max.'] });
	}

	const compared = compareRepos(reviews, data).filter(r => r.known >= FINDING_MIN);
	const [high, low] = [compared[0], compared.at(-1)];
	if (compared.length > 1 && low.average >= 0.01 && high.average >= 1.5 * low.average) {
		const labels = repoLabels(records.map(r => r.repo));
		found.push({ id: 'repos', named: true, parts: ['On average, a review in ', labels.get(high.repo), ' cost ', `${(high.average / low.average).toFixed(1)} times`, ' as much as one in ', labels.get(low.repo), '.'] });
	}

	const [pull] = reviewTimeline(reviews, data)
		.filter(p => p.known === p.reviews.length && p.known >= 3 && p.usd >= 0.01)
		.sort(TIMELINE_ORDERS.cost);
	if (pull) found.push({ id: 'pull', pull: { repo: pull.repo, pr: pull.pr }, parts: ['One pull request was reviewed ', `${pull.known} times`, ' for ', money(pull.usd), '.'] });

	const spread = (list, one, many) => {
		const costs = list.map(r => r.aic * data.creditUsd).sort((a, b) => a - b);
		const median = (costs[(costs.length - 1) >> 1] + costs[costs.length >> 1]) / 2;
		if (costs.at(-1) < 3 * median || median < 0.01) return;
		found.push({ id: 'spread', parts: [`The most expensive ${one} cost `, money(costs.at(-1)), `. Half of the ${many} cost `, money(median), ' or less.'] });
	};
	const runs = records.filter(r => r.aic !== null && !isIdle(r));
	if (enough) spread(priced, 'review', 'reviews');
	else if (!priced.length && runs.length >= FINDING_MIN) spread(runs, 'run', 'runs');
	return found.slice(0, 3);
}

/**
 * Where to cut the axis when one value dwarfs the rest, or null when nothing needs cutting. Only a single
 * value above three times the next one is cut; the chart has to mark that column and print its value.
 */
export function axisCut(values) {
	const [first, second, third] = [...values].sort((a, b) => b - a);
	return third > 0 && first > 3 * second ? second * 1.5 : null;
}

/** The period the page opens with. The address leaves it out, so every other period, also `all`, is in there. */
export const DEFAULT_PERIOD = 'month';

/** Filters from a query string. Anything that is not in `allowed` (an array per filter) is ignored. */
export function filtersFromQuery(query, allowed) {
	const params = new URLSearchParams(query);
	const one = (name, fallback) => (allowed[name].includes(params.get(name)) ? params.get(name) : fallback);
	const source = (params.get('source') ?? '').split(',').filter(kind => allowed.source.includes(kind));
	return { period: one('period', DEFAULT_PERIOD), repo: one('repo', ''), model: one('model', ''), source: [...new Set(source)] };
}

/** `query` with these filters in it: defaults are left out and other parameters are kept. */
export function queryFromFilters(query, { period, repo, model, source }) {
	const params = new URLSearchParams(query);
	const values = { period: period === DEFAULT_PERIOD ? '' : period, repo, source: [...source].join(','), model };
	for (const [name, value] of Object.entries(values)) {
		if (value) params.set(name, value); else params.delete(name);
	}
	const text = params.toString().replaceAll('%2F', '/').replaceAll('%2C', ',');
	return text ? `?${text}` : '';
}

/** AI Credits per model; a run that used several models is split over them. */
export function byModel(records, data) {
	const groups = new Map();
	for (const record of records) {
		if (record.aic === null) continue;
		for (const m of record.models) {
			const key = modelLabel(m);
			const g = groups.get(key) ?? { key, runs: 0, aic: 0, usd: 0 };
			g.runs++;
			g.aic += m.aic ?? 0;
			g.usd += (m.aic ?? 0) * data.creditUsd;
			groups.set(key, g);
		}
	}
	return [...groups.values()].sort((a, b) => b.usd - a.usd);
}

/**
 * Every week from `from` to `to`, empty ones included. `partial` marks weeks the data does not
 * cover fully; those are left out of averages and trends.
 */
export function weekly(records, data, from, to) {
	const byWeek = Map.groupBy ? Map.groupBy(records, r => weekStart(r.createdAt)) : records.reduce((map, r) => {
		const key = weekStart(r.createdAt);
		return map.set(key, [...(map.get(key) ?? []), r]);
	}, new Map());
	const weeks = [];
	for (let t = Date.parse(weekStart(from)); t <= Date.parse(to); t += WEEK) {
		const start = new Date(t).toISOString().slice(0, 10);
		const list = byWeek.get(start) ?? [];
		const kinds = {};
		let usd = 0;
		let prUsd = 0;
		for (const record of list) {
			const cost = recordCost(record, data).usd;
			usd += cost;
			if (record.pr !== null) prUsd += cost;
			kinds[record.kind] = (kinds[record.kind] ?? 0) + cost;
		}
		const prs = pricedPrs(list);
		weeks.push({ start, usd, kinds, prs, unknown: list.filter(r => r.aic === null).length, perPr: prs ? prUsd / prs : null, partial: t < Date.parse(from) || t + WEEK > Date.parse(to) });
	}
	return weeks;
}

/**
 * Sources to list in the chart legend, in the fixed `order`: `records` is not filtered on source,
 * so the ones left out by the filter stay listed. `selected` is a Set, empty for all sources. Its
 * sources are always there, even when they cost nothing, so the filter can be undone from the legend.
 */
export function legendSources(records, data, order, selected) {
	const paid = new Set(records.filter(r => recordCost(r, data).usd > 0).map(r => r.kind));
	return order.filter(kind => paid.has(kind) || selected.has(kind))
		.map(kind => ({ kind, pressed: selected.has(kind), shown: selected.size === 0 || selected.has(kind) }));
}

export const average = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/** Least-squares line through equally spaced values; null below four points. */
export function linearTrend(values) {
	const n = values.length;
	if (n < 4) return null;
	const mx = (n - 1) / 2;
	const my = average(values);
	let sxy = 0;
	let sxx = 0;
	values.forEach((v, i) => { sxy += (i - mx) * (v - my); sxx += (i - mx) ** 2; });
	const slope = sxy / sxx;
	return { slope, start: my - slope * mx, end: my + slope * mx };
}

/**
 * Expected month total per repository:
 *   spent so far + weeks left x (average cost per PR x PRs per week + other cost per week)
 * "Other" is AI spend without a pull request, such as scheduled agentic workflows. Averages use
 * the last FORECAST_WEEKS weeks, or less when the repository's data starts later.
 */
export function forecast(records, data) {
	const now = Date.parse(data.generatedAt);
	const today = new Date(now);
	const monthStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
	const monthEnd = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
	const weeksLeft = (monthEnd - now) / WEEK;
	const repos = [];
	for (const repo of new Set(records.map(r => r.repo))) {
		const own = records.filter(r => r.repo === repo);
		const first = Math.min(...own.map(r => Date.parse(r.createdAt)));
		const from = Math.max(now - FORECAST_WEEKS * WEEK, first);
		const weeks = Math.max((now - from) / WEEK, 1);
		const recent = own.filter(r => Date.parse(r.createdAt) >= from);
		const sum = list => list.reduce((total, r) => total + recordCost(r, data).usd, 0);
		const withPr = recent.filter(r => r.pr !== null);
		const prs = pricedPrs(withPr);
		const costPerPr = prs ? sum(withPr) / prs : 0;
		const prsPerWeek = prs / weeks;
		const otherPerWeek = sum(recent.filter(r => r.pr === null)) / weeks;
		const spent = sum(own.filter(r => Date.parse(r.createdAt) >= monthStart));
		const remaining = weeksLeft * (costPerPr * prsPerWeek + otherPerWeek);
		repos.push({ repo, spent, costPerPr, prsPerWeek, otherPerWeek, weeks, remaining, projected: spent + remaining, lowConfidence: weeks < 3 });
	}
	repos.sort((a, b) => b.projected - a.projected);
	const total = key => repos.reduce((sum, r) => sum + r[key], 0);
	return {
		month: today.toISOString().slice(0, 7),
		weeksLeft,
		spent: total('spent'),
		projected: total('projected'),
		lowConfidence: repos.some(r => r.lowConfidence),
		repos,
	};
}

/** Machine-readable summary, written next to the raw data. */
export function rollups(data) {
	const { records } = data;
	const byCost = list => list.sort((a, b) => b.usd - a.usd);
	const byKey = list => list.sort((a, b) => b.key.localeCompare(a.key));
	return {
		generatedAt: data.generatedAt,
		total: group(records, data, () => 'all')[0] ?? null,
		months: byKey(group(records, data, r => r.createdAt.slice(0, 7))),
		weeks: byKey(group(records, data, r => weekStart(r.createdAt))),
		repos: byCost(group(records, data, r => r.repo)),
		kinds: byCost(group(records, data, r => r.kind)),
		models: byModel(records, data),
		reviewLevels: reviewChoices(records, data).levels.map(({ review, ...level }) => level),
		pulls: byCost(group(records, data, prKey)),
		forecast: forecast(records, data),
	};
}
