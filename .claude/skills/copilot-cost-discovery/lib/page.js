/* Browser code of the report. Inlined after rollup.mjs, whose functions it uses.
   Names and titles come from repositories, so they only reach the page through textContent. */
/* global DEFAULT_PERIOD, FINDING_MIN, REVIEW_LEVELS, TIMELINE_ORDERS, average, axisCut, byModel, compareRepos, effortSequence, filtersFromQuery, findings, forecast, group, isIdle, legendSources, linearTrend, missingCost, modelLabel, pricedPrs, prKey, queryFromFilters, recordCost, repoLabels, reviewChoices, reviewTimeline, reviewersLabel, silentWorkflows, weekStart, weekly */
const data = JSON.parse(document.getElementById('data').textContent);
const now = Date.parse(data.generatedAt);
const DAY_MS = 86_400_000;

/** Fixed order: a source keeps its color whatever the filters show. */
const KINDS = {
	'code-review': ['Copilot code review', 'var(--c1)'],
	'agentic-workflow': ['Agentic workflows (gh-aw)', 'var(--c2)'],
	'custom-workflow': ['Your own AI workflows', 'var(--c3)'],
	'ai-security-scan': ['AI security scan', 'var(--c4)'],
	'security-agent': ['Security review on PRs', 'var(--c5)'],
	'cloud-agent': ['Copilot cloud agent', 'var(--c6)'],
	'other-agent': ['Other agents', 'var(--c7)'],
	'code-quality': ['Code quality', 'var(--c8)'],
};
const kindName = kind => KINDS[kind]?.[0] ?? kind;
/** Repository workflows by their own name; GitHub's built-in ones are all just called "Copilot". */
const sourceName = r => (['agentic-workflow', 'custom-workflow'].includes(r.kind) && r.workflow ? r.workflow : kindName(r.kind));
const REASONS = {
	'no-user-token': 'needs an OAuth user token',
	'not-in-api': 'GitHub reports no cost',
	'no-usage-reported': 'the run did not print its usage',
	'expired': 'logs or artifact expired',
	'read-failed': 'could not be read',
};

const num = (n, digits = 0) => n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const usd = n => `$${num(n, 2)}`;
const day = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthName = key => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function el(tag, props = {}, ...children) {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children.filter(c => c !== null && c !== undefined));
	return node;
}
function svg(tag, attrs = {}, text) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	if (text !== undefined) node.textContent = text;
	return node;
}
/** Links to GitHub open in a new tab, so the report keeps its filters and scroll position. */
const newTab = href => ({ href, target: '_blank', rel: 'noopener' });
const link = (text, href) => /^https:\/\/github\.com\//.test(href ?? '') ? el('a', { ...newTab(href), textContent: text }) : el('span', { textContent: text });
const prLink = (repo, pr, text) => link(text, `https://github.com/${repo}/pull/${pr}`);

// ---------------------------------------------------------------- theme
const browserDark = matchMedia('(prefers-color-scheme: dark)');
const browserTheme = () => (browserDark.matches ? 'dark' : 'light');
const root = document.documentElement;
const themeSwitch = el('button', { className: 'theme', onclick: () => {
	const next = (root.dataset.theme ?? browserTheme()) === 'dark' ? 'light' : 'dark';
	// Back on the browser's own theme there is nothing to override: follow the browser again.
	const own = next === browserTheme();
	if (own) delete root.dataset.theme; else root.dataset.theme = next;
	try {
		if (own) localStorage.removeItem('copilot-hidden-costs-theme'); else localStorage.setItem('copilot-hidden-costs-theme', next);
	} catch { /* storage is blocked: the choice lasts until the page closes */ }
	showTheme();
} }, el('i'), 'Dark theme');
themeSwitch.setAttribute('role', 'switch');
const showTheme = () => themeSwitch.setAttribute('aria-checked', (root.dataset.theme ?? browserTheme()) === 'dark');
browserDark.addEventListener('change', showTheme);
showTheme();
document.getElementById('title-tools').append(themeSwitch);

// ---------------------------------------------------------------- tooltip
const tip = el('div', { className: 'tip', hidden: true });
document.body.append(tip);
function showTip(x, y, title, rows) {
	tip.replaceChildren(el('strong', { textContent: title }), ...rows.map(([color, label, value]) => {
		const key = el('i');
		key.style.borderColor = color;
		return el('div', {}, key, el('span', { textContent: label }), el('b', { textContent: value }));
	}));
	tip.hidden = false;
	const box = tip.getBoundingClientRect();
	tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - box.width - 8))}px`;
	tip.style.top = `${Math.max(8, Math.min(y + 14, innerHeight - box.height - 8))}px`;
}
function hover(node, title, rows, isLink = false) {
	if (!isLink) {
		node.setAttribute('tabindex', '0');
		node.setAttribute('role', 'img');
	}
	node.setAttribute('aria-label', `${title}: ${rows.map(r => `${r[1]} ${r[2]}`).join(', ')}`);
	node.addEventListener('pointermove', e => showTip(e.clientX, e.clientY, title, rows));
	node.addEventListener('focus', () => { const b = node.getBoundingClientRect(); showTip(b.left + b.width / 2, isLink ? b.bottom : b.top, title, rows); });
	for (const type of ['pointerleave', 'blur']) node.addEventListener(type, () => { tip.hidden = true; });
}

// ---------------------------------------------------------------- charts
const M = { top: 24, right: 88, bottom: 28, left: 48 };
/** Draws at the real width, so text keeps its size on a phone. The height is fixed, so nothing jumps. */
const resized = new ResizeObserver(entries => {
	for (const { target, contentRect } of entries) {
		const width = Math.round(contentRect.width);
		if (!width || width === target.drawnWidth) continue;
		target.drawnWidth = width;
		target.replaceChildren(target.draw(width));
	}
});
function chart(height, draw) {
	const box = el('div', { className: 'chart', draw: width => draw(width, height) });
	box.style.height = `${height}px`;
	resized.observe(box);
	return box;
}
function frame(width, height, max, margin = M.right) {
	const root = svg('svg', { viewBox: `0 0 ${width} ${height}` });
	const raw = (max || 1) / 4;
	const power = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map(f => f * power).find(s => s >= raw);
	const top = Math.ceil((max || 1) / step) * step;
	const y = v => M.top + (height - M.top - M.bottom) * (1 - v / top);
	for (let v = 0; v <= top + step / 2; v += step) {
		root.append(
			svg('line', { x1: M.left, x2: width - margin, y1: y(v), y2: y(v), class: v === 0 ? 'base' : 'grid' }),
			svg('text', { x: M.left - 8, y: y(v) + 4, 'text-anchor': 'end' }, `$${num(v, step < 1 ? 2 : 0)}`),
		);
	}
	return { root, y, right: width - margin };
}

/**
 * Columns per week, stacked by `parts`, with optional average and trend lines. Columns above `cut` stop
 * at the top of the chart, with a visible break and their real value above it.
 */
function columns(weeks, { width, height, parts, avg = null, trend = null, cut = null, tipRows }) {
	// Only the average needs room for a label on the right.
	const margin = avg === null ? 12 : M.right;
	const slot = (width - M.left - margin) / weeks.length;
	const bar = Math.min(24, slot * 0.6);
	const totals = weeks.map(w => parts(w).reduce((sum, p) => sum + p.value, 0));
	const { root, y, right } = frame(width, height, cut ?? Math.max(...totals, avg ?? 0), margin);
	const every = Math.ceil(weeks.length / Math.max(1, Math.floor((width - M.left - margin) / 64)));
	if (avg !== null) {
		root.append(svg('line', { x1: M.left, x2: right, y1: y(avg), y2: y(avg), class: 'avg' }), svg('text', { x: right + 6, y: y(avg) + 4 }, `Avg ${usd(avg)}`));
	}
	weeks.forEach((week, i) => {
		const x = M.left + slot * i + (slot - bar) / 2;
		const g = svg('g', week.partial ? { class: 'partial' } : {});
		let base = 0;
		const isCut = cut !== null && totals[i] > cut && y(totals[i]) < M.top;
		const visible = parts(week).filter(p => p.value > 0);
		visible.forEach((part, index) => {
			const y1 = Math.max(y(base), M.top);
			base += part.value;
			const gap = index > 0 ? 2 : 0;
			if (isCut && y1 - gap <= M.top) return;
			const h = Math.max(y1 - Math.max(y(base), M.top) - gap, 0.5);
			const r = index === visible.length - 1 && !isCut ? Math.min(4, h) : 0;
			const yTop = y1 - gap - h;
			const path = svg('path', { d: `M${x},${yTop + h}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + bar - r}Q${x + bar},${yTop} ${x + bar},${yTop + r}V${yTop + h}Z` });
			path.style.fill = part.color;
			g.append(path);
		});
		root.append(g);
		if (isCut) {
			root.append(
				svg('path', { d: `M${x - 4},${M.top + 20}l${bar + 8},-8v5l${-bar - 8},8Z`, class: 'break' }),
				svg('text', { x: x + bar / 2, y: M.top - 8, 'text-anchor': 'middle', class: 'strong' }, usd(totals[i])),
			);
		}
		if (i % every === 0) root.append(svg('text', { x: x + bar / 2, y: height - 8, 'text-anchor': 'middle' }, day(week.start)));
		const hit = svg('rect', { x: M.left + slot * i, y: M.top, width: slot, height: height - M.top - M.bottom, class: 'hit' });
		hover(hit, `Week of ${day(week.start)}${week.partial ? ' (incomplete)' : ''}`, tipRows(week));
		root.append(hit);
	});
	if (trend) {
		const full = weeks.map((w, i) => (w.partial ? -1 : i)).filter(i => i >= 0);
		const cx = i => M.left + slot * (i + 0.5);
		const line = svg('line', { x1: cx(full[0]), x2: cx(full.at(-1)), y1: y(Math.max(trend.start, 0)), y2: y(Math.max(trend.end, 0)), class: 'trend', 'pointer-events': 'none' });
		root.append(line);
	}
	return root;
}

/** Cumulative cost this month, with the forecast as a dashed continuation. */
function monthLine(records, outlook, width, height) {
	const start = Date.parse(`${outlook.month}-01T00:00:00Z`);
	const end = Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth() + 1, 1);
	const { root, y, right } = frame(width, height, outlook.projected);
	const x = t => M.left + (right - M.left) * ((t - start) / (end - start));
	const points = [[start, 0]];
	let total = 0;
	for (let t = start; t < now; t += DAY_MS) {
		const stop = Math.min(t + DAY_MS, now);
		for (const r of records) {
			const at = Date.parse(r.createdAt);
			if (at >= t && at < stop) total += recordCost(r, data).usd;
		}
		points.push([stop, total]);
	}
	const d = points.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t)},${y(v)}`).join('');
	const area = svg('path', { d: `${d}L${x(now)},${y(0)}Z`, 'fill-opacity': 0.1 });
	area.style.fill = 'var(--accent)';
	const line = svg('path', { d, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round' });
	line.style.stroke = 'var(--accent)';
	const ahead = svg('line', { x1: x(now), y1: y(total), x2: x(end), y2: y(outlook.projected), 'stroke-width': 2, 'stroke-dasharray': '3 5' });
	ahead.style.stroke = 'var(--accent)';
	const dot = svg('circle', { cx: x(now), cy: y(total), r: 4, 'stroke-width': 2 });
	dot.style.cssText = 'fill:var(--accent);stroke:var(--surface)';
	root.append(area, line, ahead, dot, svg('text', { x: right + 6, y: y(outlook.projected) + 4 }, `≈ ${usd(outlook.projected)}`));
	for (let d1 = 1; d1 <= 31; d1 += width < 420 ? 14 : 7) {
		const t = start + (d1 - 1) * DAY_MS;
		if (t < end) root.append(svg('text', { x: x(t), y: height - 8, 'text-anchor': 'middle' }, day(t)));
	}
	points.slice(1).forEach(([, value], i) => {
		const t = start + i * DAY_MS;
		const hit = svg('rect', { x: x(t), y: M.top, width: x(t + DAY_MS) - x(t), height: height - M.top - M.bottom, class: 'hit' });
		hover(hit, day(t), [['var(--accent)', 'Spent so far', usd(value)]]);
		root.append(hit);
	});
	return root;
}

/** Sources are buttons that switch a source on or off in the Source filter; `lines` ([label, color, class]) only explain the chart. */
function legend(sources, lines = []) {
	const swatch = (color, className) => {
		const key = el('i', { className });
		key.style.color = color;
		return key;
	};
	const buttons = sources.map(({ kind, pressed, shown }) => {
		const button = el('button', { title: pressed ? 'Remove this source from the filter' : 'Show this source, next to the others you picked', onclick: () => toggleSource(kind) },
			swatch(KINDS[kind][1], shown ? '' : 'off'), kindName(kind), pressed ? el('span', { textContent: ' ✓', ariaHidden: 'true' }) : null);
		button.dataset.kind = kind;
		button.setAttribute('aria-pressed', pressed);
		return button;
	});
	const group = el('div', { className: 'sources' }, ...buttons);
	group.setAttribute('role', 'group');
	group.setAttribute('aria-label', 'Filter by source');
	return el('div', { className: 'legend' }, group, ...lines.map(([label, color, cls]) => el('span', {}, swatch(color, cls), label)));
}

const legendButton = kind => output.querySelector(`.legend button[data-kind="${kind}"]`);
/** The legend shares `chosen` with the Source filter. Without any source left, all are shown. */
function toggleSource(kind) {
	const top = legendButton(kind).getBoundingClientRect().top;
	if (!chosen.delete(kind)) chosen.add(kind);
	render();
	// render() replaced the button: keep keyboard focus and the scroll position on its successor.
	const button = legendButton(kind);
	(button ?? inputs.kind).focus({ preventScroll: Boolean(button) });
	if (button) scrollBy({ top: button.getBoundingClientRect().top - top, behavior: 'instant' });
}
const figure = (title, sub, ...body) => el('div', { className: 'figure' }, el('h3', { textContent: title }), el('p', { className: 'sub', textContent: sub }), ...body);

// ---------------------------------------------------------------- review effort
/** One hue from light to dark, because the levels are ordered. */
const LEVEL_COLORS = { lite: 'var(--e1)', balanced: 'var(--e2)', max: 'var(--e3)' };
const levelName = level => REVIEW_LEVELS[level] ?? 'Not recorded';
const percent = v => (v > 0 && v < 0.01 ? '<1%' : `${num(100 * v)}%`);

/** Two bars with the same levels: how often each was chosen, and what that cost. */
function effortBars({ levels, priced }) {
	const rows = [[priced ? 'Share of reviews with a known cost' : 'Share of reviews', g => g.reviewShare, g => `${num(priced ? g.known : g.runs)} reviews`], ['Share of their cost', g => g.costShare, g => (g.known ? usd(g.aicUsd) : 'not reported')]];
	const key = el('div', { className: 'legend' }, ...levels.filter(g => rows.some(([, share]) => share(g) > 0)).map(g => {
		const swatch = el('i');
		swatch.style.color = LEVEL_COLORS[g.level] ?? 'var(--axis)';
		return el('span', {}, swatch, levelName(g.level));
	}));
	return [key, ...rows.filter(([, share]) => levels.some(g => share(g) > 0)).map(([title, share, amount]) => {
		const shown = levels.filter(g => share(g) > 0);
		return el('div', { className: 'effort' },
			el('div', {}, el('b', { textContent: title }), el('span', { className: 'sub', textContent: shown.map(g => `${levelName(g.level)} ${percent(share(g))}`).join(' · ') })),
			el('div', { className: 'bar-row' }, ...shown.map(g => {
				const part = el('div');
				part.style.cssText = `flex-grow:${share(g)};background:${LEVEL_COLORS[g.level] ?? 'var(--axis)'}`;
				hover(part, `${title}: ${levelName(g.level)}`, [[LEVEL_COLORS[g.level] ?? 'var(--axis)', percent(share(g)), amount(g)]]);
				return part;
			})));
	})];
}

function effortSection(records, add) {
	const choices = reviewChoices(records, data);
	if (!choices.recorded) return;
	const max = choices.levels.find(g => g.level === 'max');
	const adaptive = choices.adaptive ? `GitHub's Adaptive setting let Copilot pick the level itself for ${num(choices.adaptive)} of the ${num(choices.reviews)} reviews. ` : '';
	const share = max?.known ? `Of the ${num(choices.priced)} reviews with a known cost, Max was ${percent(max.reviewShare)} of the reviews and ${percent(max.costShare)} of the cost.` : '';
	add('effort', 'What Copilot code review chose', `A higher level puts more and stronger models on the same pull request. ${adaptive}${share}`,
		el('div', {}, ...effortBars(choices)),
		table([
			named('Review effort', g => levelName(g.level), g => Object.keys(REVIEW_LEVELS).indexOf(g.level)),
			{ ...named('Reviewer models', g => reviewersLabel(g.review) || 'not recorded', g => reviewersLabel(g.review)), wide: true },
			named('Combined by', g => (g.review?.combinedBy ? modelLabel(g.review.combinedBy) : ''), g => (g.review?.combinedBy ? modelLabel(g.review.combinedBy) : '')),
			n('Reviews', g => g.runs),
			n('Average per review', g => (g.avgAic === null ? null : g.avgAic * data.creditUsd), usd),
			n('Highest review', g => (g.known ? g.maxAic * data.creditUsd : null), usd),
			cost,
			n('Share of review cost', g => g.costShare, percent),
			n('Without cost data', g => g.unknown || null),
		], choices.setups.sort((a, b) => b.aic - a.aic || b.runs - a.runs), 5),
		el('p', { className: 'sub', textContent: 'The models are the setup GitHub recorded for the review: 3× means three reviewers on that model. GitHub reports one cost for the whole review, so it cannot be split over these models.' }));
}

// ---------------------------------------------------------------- tables
/** Columns: { title, value(row), sort(row)?, text?, wide? }. A header click sorts by that column. */
function table(cols, rows, limit = 10) {
	let sorted = rows;
	let expanded = false;
	let active = null;
	const body = el('tbody');
	const more = el('button', { className: 'more', hidden: rows.length <= limit });
	const draw = () => {
		body.replaceChildren(...(expanded ? sorted : sorted.slice(0, limit)).map(row =>
			el('tr', {}, ...cols.map(c => el('td', { className: c.wide ? 'wide' : c.text ? '' : 'n' }, c.value(row) ?? '')))));
		more.textContent = expanded ? `Show first ${limit}` : `Show all ${num(rows.length)}`;
	};
	const head = el('tr', {}, ...cols.map(c => {
		const button = el('button', { textContent: c.title });
		const th = el('th', { className: c.text ? '' : 'n' }, button);
		button.onclick = () => {
			const direction = active?.th === th ? -active.direction : c.text ? 1 : -1;
			active?.th.removeAttribute('aria-sort');
			active = { th, direction };
			th.setAttribute('aria-sort', direction > 0 ? 'ascending' : 'descending');
			const key = c.sort ?? (row => String(c.value(row) ?? ''));
			sorted = [...rows].sort((a, b) => {
				const [x, y] = [key(a), key(b)];
				return direction * (typeof x === 'string' ? x.localeCompare(y) : (x ?? -1) - (y ?? -1));
			});
			draw();
		};
		return th;
	}));
	more.onclick = () => { expanded = !expanded; draw(); };
	draw();
	if (rows.length === 0) return el('p', { className: 'sub', textContent: 'Nothing found for these filters.' });
	return el('div', {}, el('div', { className: 'scroll' }, el('table', {}, el('thead', {}, head), body)), more);
}
const n = (title, get, format = num) => ({ title, sort: get, value: row => (get(row) === null || get(row) === undefined ? '' : format(get(row))) });
const credits = v => num(v, 1);
/** A group in which no run reported a cost is unknown, not free. */
const hasCost = g => Boolean(g.known || g.usd || !g.unknown);
const cost = { title: 'Cost', sort: g => (hasCost(g) ? g.usd : -1), value: g => (hasCost(g) ? usd(g.usd) : 'not reported') };
const usage = [
	cost,
	n('AI Credits', g => g.aic, credits),
	n('Actions minutes', g => g.actionsMinutes),
	n('Runs', g => g.runs),
	n('Runs without cost data', g => g.unknown || null),
	n('Pull requests', g => g.prs),
	n('Review rounds', g => g.reviews || null),
];
const named = (title, value = g => g.key, sort = g => g.key) => ({ title, text: true, value, sort });

/** Buttons of which one is on. */
function choice(label, options, current, pick) {
	const group = el('div', { className: 'choice' }, ...options.map(([value, text]) => {
		const button = el('button', { textContent: text, onclick: () => {
			for (const other of group.children) other.setAttribute('aria-pressed', other === button);
			pick(value);
		} });
		button.setAttribute('aria-pressed', value === current);
		return button;
	}));
	group.setAttribute('role', 'group');
	group.setAttribute('aria-label', label);
	return group;
}

// ---------------------------------------------------------------- review timeline
/** What the reader chose in the timeline and the breakdown; kept when a filter redraws the page. */
const view = { order: 'cost', table: false, allPulls: false, allRepos: false, by: null, fullScale: false };
const PULLS_SHOWN = 12;
const NO_COST = 'var(--ink-2)';

/** One review: a dot with an area that follows its cost, or a dashed ring when the cost is not known. */
function reviewDot(review, index, pull, maxAic) {
	const known = review.aic !== null;
	const color = LEVEL_COLORS[review.review?.level] ?? NO_COST;
	const mark = el('i', { className: known ? 'dot' : 'dot unknown', textContent: known ? '' : '?' });
	if (known) mark.style.setProperty('--size', maxAic ? Math.sqrt(review.aic / maxAic) : 0);
	mark.style.setProperty('--level', color);
	const isLink = /^https:\/\/github\.com\//.test(review.url ?? '');
	const node = el(isLink ? 'a' : 'span', isLink ? newTab(review.url) : {}, mark);
	const models = reviewersLabel(review.review).replaceAll(', ', '\n') || review.models.map(modelLabel).join('\n');
	hover(node, `Review ${index + 1} of ${pull.reviews.length}, ${day(review.createdAt)}`, [
		[known ? color : 'transparent', 'Cost', known ? usd(review.aic * data.creditUsd) : `not known: ${REASONS[review.reason] ?? 'no reason given'}`],
		['transparent', 'Effort level', `${levelName(review.review?.level)}${review.review?.adaptive ? ', picked by Copilot' : ''}`],
		...(models ? [['transparent', review.review?.reviewers?.length ? 'Reviewers' : 'Model', models]] : []),
	], isLink);
	// One tab stop per pull request; the arrow keys move between its reviews.
	node.tabIndex = index ? -1 : 0;
	return node;
}

function pullRow(pull, maxAic, oneRepo) {
	const dots = el('div', { className: 'dots', onkeydown: event => {
		const all = [...dots.children];
		const at = all.indexOf(event.target);
		const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[event.key];
		if (at < 0 || !all[to]) return;
		event.preventDefault();
		all[at].tabIndex = -1;
		all[to].tabIndex = 0;
		all[to].focus();
	} }, ...pull.reviews.map((r, i) => reviewDot(r, i, pull, maxAic)));
	dots.setAttribute('role', 'group');
	dots.setAttribute('aria-label', `Reviews of pull request ${pull.pr}, use the arrow keys`);
	const count = pull.reviews.length;
	const missing = count - pull.known;
	return el('li', {},
		el('div', { className: 'pull' }, prLink(pull.repo, pull.pr, `#${pull.pr}`), el('span', { textContent: pull.title ?? '', title: pull.title ?? '' }), oneRepo ? null : el('small', { textContent: pull.repo })),
		dots,
		el('div', { className: 'sum' }, el('b', { textContent: pull.usd === null ? 'Cost not known' : usd(pull.usd) }),
			el('span', { textContent: `${num(count)} review${count > 1 ? 's' : ''}${missing && pull.known ? `, ${num(missing)} without a known cost` : ''}` })));
}

/** Colors and sizes of the dots. */
function dotKey(reviews, maxAic) {
	const sample = (className, size, color, label) => {
		const mark = el('i', { className: `dot ${className}`, textContent: className ? '?' : '' });
		if (size !== null) mark.style.setProperty('--size', size);
		mark.style.setProperty('--level', color);
		return el('span', {}, mark, label);
	};
	const max = maxAic * data.creditUsd;
	const sizes = [0.1, 0.5, 1, 5, 10, 50, 100, 500].filter(v => v <= max).slice(-3);
	const has = test => reviews.some(test);
	return el('div', { className: 'key' },
		el('div', {}, ...Object.keys(REVIEW_LEVELS).filter(level => has(r => r.review?.level === level)).map(level => sample('', 0.4, LEVEL_COLORS[level], levelName(level))),
			has(r => r.aic !== null && !r.review) ? sample('', 0.4, NO_COST, 'Level not recorded') : null,
			has(r => r.aic === null) ? sample('unknown', null, NO_COST, 'Cost not known') : null),
		sizes.length ? el('div', {}, ...sizes.map(v => sample('', Math.sqrt(v / max), 'var(--axis)', `$${v}`))) : null);
}

function timelineSection(records, add) {
	const pulls = reviewTimeline(records, data);
	if (!pulls.length) return;
	const reviews = pulls.flatMap(p => p.reviews);
	const maxAic = Math.max(0, ...reviews.map(r => r.aic ?? 0));
	const oneRepo = new Set(pulls.map(p => p.repo)).size === 1;
	const body = el('div');
	const draw = () => {
		intro.hidden = order.hidden = key.hidden = view.table;
		if (view.table) { body.replaceChildren(pullTable(records)); return; }
		const rest = pulls.length - PULLS_SHOWN;
		body.replaceChildren(
			el('ol', { className: 'pulls' }),
			rest > 0 ? el('button', { className: 'more', onclick: () => { view.allPulls = !view.allPulls; rows(); } }) : '',
		);
		rows();
	};
	const rows = () => {
		const sorted = pulls.sort(TIMELINE_ORDERS[view.order]);
		body.querySelector('.pulls').replaceChildren(...(view.allPulls ? sorted : sorted.slice(0, PULLS_SHOWN)).map(p => pullRow(p, maxAic, oneRepo)));
		const more = body.querySelector('.more');
		if (more) more.textContent = view.allPulls ? `Show first ${PULLS_SHOWN}` : `Show all ${num(pulls.length)} pull requests`;
	};
	const intro = el('p', { className: 'sub', textContent: 'Each row is a pull request and each dot is one Copilot code review, in order. A bigger dot cost more. The cheapest ones are all drawn at the same small size, so you can still see them.' });
	const order = choice('Order', [['cost', 'Most expensive'], ['reviews', 'Most reviews'], ['newest', 'Newest']], view.order, by => { view.order = by; rows(); });
	const key = dotKey(reviews, maxAic);
	const mode = choice('Show as', [[false, 'Dots'], [true, 'Table']], view.table, table => { view.table = table; draw(); });
	add('reviews', 'Every review, pull request by pull request', null, intro, el('div', { className: 'controls' }, order, mode, key), body);
	draw();
}

function pullTable(records) {
	const pulls = group(records, data, prKey).sort((a, b) => b.usd - a.usd);
	const lists = new Map();
	for (const r of records) if (r.pr !== null) lists.set(prKey(r), [...(lists.get(prKey(r)) ?? []), r]);
	const efforts = new Map([...lists].map(([key, list]) => [key, effortSequence(list)]));
	return el('div', {}, el('p', { className: 'sub', textContent: 'All pull requests with AI activity, also without a review. A review round is one Copilot code review.' }), table([
		{ ...named('Pull request', g => { const [repo, pr] = g.key.split('#'); return prLink(repo, pr, `${g.key} ${lists.get(g.key)[0].prTitle ?? ''}`); }), wide: true },
		cost, n('AI Credits', g => g.aic, credits), n('Review rounds', g => g.reviews),
		named('Review effort, in order', g => efforts.get(g.key), g => efforts.get(g.key)), n('All AI runs', g => g.runs),
		n('Runs without cost data', g => g.unknown || null), named('Models', g => g.models.join(', '), g => g.models.join(', ')),
	], pulls));
}

// ---------------------------------------------------------------- repositories side by side
const REPOS_SHOWN = 6;

/** Sets the repository filter, or clears it when it was on this repository. The reader stays at the button. */
function toggleRepo(repo) {
	const find = () => [...output.querySelectorAll('.repos button')].find(b => b.dataset.repo === repo);
	const top = find().getBoundingClientRect().top;
	inputs.repo.value = inputs.repo.value === repo ? '' : repo;
	render();
	const button = find();
	button.focus({ preventScroll: true });
	scrollBy({ top: button.getBoundingClientRect().top - top, behavior: 'instant' });
}

function repoRow(item, label, scale) {
	const on = inputs.repo.value === item.repo;
	const button = el('button', { title: on ? 'Show all repositories again' : `Show only ${item.repo} on this page`, onclick: () => toggleRepo(item.repo) }, label, on ? el('span', { textContent: ' ✓', ariaHidden: 'true' }) : null);
	button.dataset.repo = item.repo;
	button.setAttribute('aria-pressed', on);
	const fact = (name, value) => el('div', {}, el('dt', { textContent: name }), el('dd', { textContent: value }));
	const many = (count, one) => `${num(count)} ${one}${count === 1 ? '' : 's'}`;
	return el('li', { className: on ? 'on' : '' },
		el('div', {}, button, el('div', { className: 'average' }, el('b', { textContent: usd(item.average) }), ' per review'), el('div', { className: 'sub', textContent: `${many(item.known, 'review')} with a known cost` })),
		el('dl', {},
			fact('Per pull request', item.perPr === null ? 'n/a' : usd(item.perPr)),
			fact('Reviews per pull request', item.reviewsPerPr === null ? 'n/a' : num(item.reviewsPerPr, 1)),
			fact('Pull requests', num(item.prs)),
			fact('Total review cost', usd(item.usd))),
		el('div', { className: 'levels' }, ...item.levels.map(l => {
			const fill = el('i');
			fill.style.cssText = `width:${scale ? 100 * l.average / scale : 0}%;background:${LEVEL_COLORS[l.level] ?? 'var(--axis)'}`;
			return el('div', {}, el('span', { textContent: levelName(l.level) }), el('div', {}, fill), el('b', { textContent: usd(l.average) }), el('span', { textContent: `${many(l.known, 'review')} (${percent(l.share)})` }), el('span', { textContent: l.costShare === null ? '' : `${percent(l.costShare)} of cost` }));
		})));
}

/** `records` are not filtered on repository: a chosen one is marked and the others stay to compare with. */
function repoSection(records, add) {
	const repos = compareRepos(records, data);
	if (repos.length < 2) return;
	const labels = repoLabels(data.records.map(r => r.repo));
	const scale = Math.max(...repos.flatMap(r => r.levels.map(l => l.average)));
	const list = el('ol', { className: 'repos' });
	const more = el('button', { className: 'more', hidden: repos.length <= REPOS_SHOWN, onclick: () => { view.allRepos = !view.allRepos; draw(); } });
	const draw = () => {
		const shown = repos.filter((r, i) => view.allRepos || i < REPOS_SHOWN || r.repo === inputs.repo.value);
		list.replaceChildren(...shown.map(r => repoRow(r, labels.get(r.repo), scale)));
		more.textContent = view.allRepos ? `Show first ${REPOS_SHOWN}` : `Show all ${num(repos.length)} repositories`;
	};
	draw();
	const without = new Set(records.filter(r => r.kind === 'code-review').map(r => r.repo)).size - repos.length;
	add('repositories', 'Repositories side by side', `Copilot code reviews with a known cost, highest average first. The bars show the average cost per effort level, all on one scale, followed by how often the repository got that level and which part of its review cost that was. An average of a few reviews says little. Choose a repository to filter the rest of the page.${without ? ` Left out, because no review has a known cost: ${num(without)} ${without === 1 ? 'repository' : 'repositories'}.` : ''}`, list, more);
}

// ---------------------------------------------------------------- filters
const thisMonth = data.generatedAt.slice(0, 7);
const lastMonth = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
/** The first one is the default, so Reset goes back to it. */
const PERIODS = [
	[DEFAULT_PERIOD, 'This month', (t, iso) => iso.slice(0, 7) === thisMonth],
	['all', 'All data', () => true],
	['7', 'Last 7 days', t => t >= now - 7 * DAY_MS],
	['30', 'Last 30 days', t => t >= now - 30 * DAY_MS],
	['90', 'Last 90 days', t => t >= now - 90 * DAY_MS],
	['last', 'Last month', (t, iso) => iso.slice(0, 7) === lastMonth],
];
const inputs = {};
const MANY = 'many';
const present = get => [...new Set(data.records.flatMap(get))].sort();
const allowed = { period: PERIODS.map(p => p[0]), repo: present(r => r.repo), source: present(r => r.kind), model: present(r => r.models.map(m => m.model)) };
const shared = filtersFromQuery(location.search, allowed);
/** The chosen sources, empty for all. The Source list and the chart legend both show and change this. */
const chosen = new Set(shared.source);
function filter(id, label, options, value) {
	// Without autocomplete="off" a browser can restore an old choice over the one in the address.
	inputs[id] = el('select', { autocomplete: 'off', onchange: () => render() }, ...options.map(([v, text]) => el('option', { value: v, textContent: text })));
	inputs[id].value = value;
	return el('label', {}, el('span', { textContent: label }), inputs[id]);
}
const panel = el('div', { className: 'filters', id: 'filters' },
	filter('period', 'Period', PERIODS, shared.period),
	filter('repo', 'Repository', [['', 'All repositories'], ...allowed.repo.map(r => [r, r])], shared.repo),
	filter('kind', 'Source', [['', 'All sources'], ...allowed.source.map(k => [k, kindName(k)])], ''),
	filter('model', 'Model', [['', 'All models'], ...allowed.model.map(m => [m, m])], shared.model),
	el('button', { textContent: 'Reset', onclick: () => { chosen.clear(); for (const s of Object.values(inputs)) s.selectedIndex = 0; render(); } }),
	el('button', { textContent: 'Download CSV', onclick: () => download() }),
);
// The list picks one source; this entry only shows that the legend picked more.
const manyOption = el('option', { value: MANY, hidden: true });
inputs.kind.append(manyOption);
inputs.kind.onchange = () => {
	chosen.clear();
	if (inputs.kind.value) chosen.add(inputs.kind.value);
	render();
};
/** Records for the chosen repository, sources and model; the period is applied separately. */
const scoped = (kinds = chosen, repo = inputs.repo.value) => data.records.filter(r => (!repo || r.repo === repo)
	&& (kinds.size === 0 || kinds.has(r.kind))
	&& (!inputs.model.value || r.models.some(m => m.model === inputs.model.value)));
const inPeriod = records => {
	const test = PERIODS.find(p => p[0] === inputs.period.value)[2];
	return records.filter(r => test(Date.parse(r.createdAt), r.createdAt));
};
/** Number of filters that differ from how the page opens. */
const filtered = () => (inputs.period.value === DEFAULT_PERIOD ? 0 : 1) + (inputs.repo.value ? 1 : 0) + (chosen.size ? 1 : 0) + (inputs.model.value ? 1 : 0);

/** The two main periods, always in view on top. It sets the Period filter, which has the other ones too. */
const periodSwitch = choice('Period', [[DEFAULT_PERIOD, 'This month'], ['all', 'All data']], shared.period, value => setPeriod(value));
const periodText = el('span', { className: 'sub' });
function setPeriod(value) {
	inputs.period.value = value;
	render();
}
/** Names the chosen period; "this month" is the month the data was collected in. */
function periodName() {
	const period = inputs.period.value;
	if (period === DEFAULT_PERIOD) return `${monthName(thisMonth)}, so far`;
	if (period === 'last') return monthName(lastMonth);
	return period === 'all' ? 'Everything collected' : PERIODS.find(p => p[0] === period)[1];
}
function showPeriod() {
	[DEFAULT_PERIOD, 'all'].forEach((value, i) => periodSwitch.children[i].setAttribute('aria-pressed', inputs.period.value === value));
	periodText.textContent = periodName();
}

/** Keeps the filters in the address, so a copied link opens the same view. */
function share() {
	const query = queryFromFilters(location.search, { period: inputs.period.value, repo: inputs.repo.value, source: chosen, model: inputs.model.value });
	if (query === location.search) return;
	try { history.replaceState(null, '', `${location.pathname}${query}${location.hash}`); } catch { /* not allowed for this address, such as some local files */ }
}

function download() {
	const cell = value => {
		const text = String(value ?? '');
		// A leading = + - @ would run as a formula in a spreadsheet.
		return `"${(/^[=+\-@\t]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
	};
	const rows = [['date', 'repository', 'source', 'workflow', 'pull_request', 'title', 'review_effort', 'reviewer_models', 'models', 'ai_credits', 'actions_minutes', 'cost_usd', 'missing_reason', 'url'],
		...inPeriod(scoped()).map(r => [r.createdAt, r.repo, kindName(r.kind), r.workflow, r.pr, r.prTitle, r.review ? levelName(r.review.level) : '', reviewersLabel(r.review), r.models.map(modelLabel).join('; '), r.aic, r.actionsMinutes, recordCost(r, data).usd.toFixed(4), r.reason, r.url])];
	const url = URL.createObjectURL(new Blob([rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
	el('a', { href: url, download: 'copilot-costs.csv' }).click();
	URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------- navigation
const SECTIONS = [['findings', 'Findings'], ['repositories', 'Repositories'], ['reviews', 'Reviews'], ['effort', 'Effort levels'], ['time', 'Over time'], ['breakdown', 'Breakdown'], ['runs', 'Every run'], ['missing', 'What is missing']];
const nav = el('nav', {}, ...SECTIONS.map(([id, label]) => el('a', { href: `#${id}`, textContent: label })));
nav.setAttribute('aria-label', 'Sections');
/** Only on a phone: there the filters stay closed until they are needed. */
const filterButton = el('button', { className: 'open-filters', onclick: () => {
	const open = bar.classList.toggle('open');
	filterButton.setAttribute('aria-expanded', open);
} });
filterButton.setAttribute('aria-expanded', 'false');
filterButton.setAttribute('aria-controls', 'filters');
const bar = el('div', { className: 'bar' }, nav, filterButton, panel);
const output = el('div');
document.getElementById('app').append(bar, el('div', { className: 'period' }, periodSwitch, periodText), output);
/** Links to a section stop below the bar, however high it is. */
const measureBar = () => { if (!bar.classList.contains('open')) root.style.setProperty('--bar', `${bar.offsetHeight + 24}px`); };
measureBar();
new ResizeObserver(measureBar).observe(bar);

const sections = () => [...output.querySelectorAll('section[id]')];
function markSection() {
	const line = bar.getBoundingClientRect().bottom + 80;
	const atEnd = scrollY > 0 && innerHeight + scrollY >= root.scrollHeight - 2;
	const current = atEnd ? sections().at(-1) : sections().findLast(s => s.getBoundingClientRect().top <= line);
	for (const a of nav.children) {
		const on = current ? a.hash === `#${current.id}` : false;
		if (on === a.hasAttribute('aria-current')) continue;
		a.toggleAttribute('aria-current', on);
		if (!on) continue;
		a.setAttribute('aria-current', 'true');
		// Only the list itself scrolls sideways; scrollIntoView could move the page too.
		nav.scrollTo({ left: a.offsetLeft - nav.offsetLeft - 16 });
	}
}
let waiting = false;
addEventListener('scroll', () => {
	if (waiting) return;
	waiting = true;
	requestAnimationFrame(() => { waiting = false; markSection(); });
}, { passive: true });

// ---------------------------------------------------------------- page
const stat = (label, value, sub) => el('div', {}, el('dt', { textContent: label }), el('dd', {}, el('b', { textContent: value }), el('span', { textContent: sub })));

/** Share of runs that report a cost. Runs that called no model have none to report, so they do not count. */
function costStat(total) {
	const could = total.runs - total.idle;
	return stat('Runs that report a cost', could ? `${num(Math.floor(100 * total.known / could))}%` : 'n/a',
		could ? `${num(total.known)} of ${num(could)}. ${total.unknown && total.known ? 'The total is a minimum' : ''}` : 'No run called a model');
}

/** The sentences on top, and which data they are based on. */
function findingsSection(records, total) {
	const found = findings(records, data);
	const reviews = records.filter(r => r.kind === 'code-review');
	const onReviews = reviews.some(r => r.aic !== null);
	const [known, all, noun] = onReviews ? [reviews.filter(r => r.aic !== null).length, reviews.length, 'reviews'] : [total.known, total.runs - total.idle, 'runs'];
	const lines = found.length
		? found.map(({ parts, pull }) => el('p', {}, ...parts.map((part, i) => (i % 2 ? el('b', { textContent: part }) : pull && i === 0 ? prStart(part, pull) : part))))
		: [el('p', {}, known < FINDING_MIN ? 'There is too little cost data here to say what stands out.' : 'Nothing stands out in these costs.')];
	const missing = all - known;
	// "All data" differs from how the page opens, but leaves nothing out.
	const narrowed = filtered() > (inputs.period.value === 'all' ? 1 : 0);
	const basis = el('p', { className: 'sub' }, `Based on ${all === 1 && !missing ? `1 ${noun.slice(0, -1)}` : `${missing ? `the ${num(known)} of ${num(all)}` : `all ${num(known)}`} ${noun}`} with a known cost${narrowed ? ', for the filters you set' : ''}. `,
		missing ? el('a', { href: '#missing', textContent: `Why ${missing === 1 ? '1 is' : `${num(missing)} are`} missing` }) : null);
	return [el('div', { className: 'lead' }, ...lines), basis];
}
/** "One pull request" links to it. */
function prStart(text, { repo, pr }) {
	const words = 'One pull request';
	return text.startsWith(words) ? el('span', {}, prLink(repo, pr, words), text.slice(words.length)) : text;
}

/** Tables with the same columns, one at a time. */
function breakdownSection(records, add) {
	const sourceKey = r => (['agentic-workflow', 'custom-workflow'].includes(r.kind) ? `${r.kind}|${r.repo}|${r.workflow}` : r.kind);
	const newest = keyOf => group(records, data, keyOf).sort((a, b) => b.key.localeCompare(a.key));
	const dearest = keyOf => group(records, data, keyOf).sort((a, b) => b.usd - a.usd);
	const TABS = {
		month: ['Month', 'Calendar months in UTC.', () => table([named('Month', g => monthName(g.key)), ...usage], newest(r => r.createdAt.slice(0, 7)))],
		week: ['Week', 'Weeks start on Monday, UTC.', () => table([named('Week of', g => `${day(g.key)}, ${g.key.slice(0, 4)}`), ...usage], newest(r => weekStart(r.createdAt)))],
		repository: ['Repository', 'Most expensive first.', () => table([named('Repository', g => link(g.key, `https://github.com/${g.key}`)), ...usage], dearest(r => r.repo))],
		source: ['Source', 'Copilot code review next to agentic workflows and your own AI workflows. Averages only count runs that reported a cost.', () => table([
			named('Source', g => { const [kind, , workflow] = g.key.split('|'); return workflow ?? kindName(kind); }),
			named('Type', g => kindName(g.key.split('|')[0])),
			named('Repository', g => g.key.split('|')[1] ?? 'all', g => g.key.split('|')[1] ?? ''),
			n('Average per run', g => (g.avgAic === null ? null : g.avgAic * data.creditUsd), usd),
			n('Highest run', g => (g.known ? g.maxAic * data.creditUsd : null), usd),
			cost,
			n('Runs', g => g.runs),
			n('Runs without cost data', g => g.unknown || null),
			n('Pull requests', g => g.prs),
			named('Models', g => g.models.join(', '), g => g.models.join(', ')),
		], dearest(sourceKey))],
		model: ['Model', 'AI Credits only. A run that used several models is split over them, except a Copilot code review: GitHub reports its whole cost under one main model, also when other models took part.', () => table([
			named('Model (reasoning effort)'), n('Cost', g => g.usd, usd), n('AI Credits', g => g.aic, credits), n('Runs', g => g.runs), n('Average per run', g => g.usd / g.runs, usd),
		], byModel(records, data))],
	};
	const body = el('div', { id: 'breakdown-panel', tabIndex: 0 });
	body.setAttribute('role', 'tabpanel');
	const tabs = Object.entries(TABS).map(([id, [label]]) => {
		const tab = el('button', { id: `by-${id}`, textContent: label, onclick: () => { view.by = id; show(id); } });
		tab.setAttribute('role', 'tab');
		tab.setAttribute('aria-controls', body.id);
		return tab;
	});
	const show = id => {
		for (const tab of tabs) {
			const on = tab.id === `by-${id}`;
			tab.setAttribute('aria-selected', on);
			tab.tabIndex = on ? 0 : -1;
		}
		body.setAttribute('aria-labelledby', `by-${id}`);
		body.replaceChildren(el('p', { className: 'sub', textContent: TABS[id][1] }), TABS[id][2]());
	};
	const list = el('div', { className: 'tabs', onkeydown: event => {
		const at = tabs.indexOf(event.target);
		const to = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
		if (at < 0 || to === undefined) return;
		event.preventDefault();
		tabs[to].click();
		tabs[to].focus();
	} }, ...tabs);
	list.setAttribute('role', 'tablist');
	list.setAttribute('aria-label', 'Costs per');
	add('breakdown', 'Where the money went', null, list, body);
	// One month in a table per month says nothing.
	show(view.by ?? (new Set(records.map(r => r.createdAt.slice(0, 7))).size > 1 ? 'month' : 'week'));
}

function timeSection(records, all, outlook, pulls, sourceItems, add) {
	const priced = pricedPrs(records);
	const prAverage = priced ? pulls.reduce((sum, p) => sum + p.usd, 0) / priced : null;
	const covered = data.repos.filter(r => !inputs.repo.value || r.name === inputs.repo.value).map(r => r.coverageSince).sort();
	const first = [covered[0] ?? data.since, records.at(-1).createdAt].sort().at(inputs.period.value === 'all' ? 0 : -1);
	const last = inputs.period.value === 'last' ? records[0].createdAt : data.generatedAt;
	const weeks = weekly(records, data, first, last);
	const full = weeks.filter(w => !w.partial);
	const avg = average(full.map(w => w.usd));
	const trend = linearTrend(full.map(w => w.usd));
	const kinds = Object.keys(KINDS).filter(k => weeks.some(w => w.kinds[k] > 0));
	const cut = axisCut(weeks.map(w => w.usd));
	const peak = weeks.reduce((a, b) => (b.usd > a.usd ? b : a));
	const others = average(full.filter(w => w !== peak).map(w => w.usd));

	const weekCard = el('div', { className: 'figure' });
	const draw = () => {
		const isCut = cut !== null && !view.fullScale;
		const slope = !trend ? 'A trend line needs four full weeks.'
			: Math.abs(trend.slope) < 0.05 * avg ? 'Trend: roughly flat.'
				: `Trend: ${trend.slope > 0 ? 'up' : 'down'} about ${usd(Math.abs(trend.slope))} per week, over ${full.length} full weeks.`;
		const text = isCut
			? `The week of ${day(peak.start)} cost ${usd(peak.usd)}. Its column is cut off, so you can compare the other weeks.${others === null ? '' : ` The other full weeks cost ${usd(others)} on average.`}`
			: cut === null ? slope : `The week of ${day(peak.start)} stands out, so read the average, trend and forecast with care. ${slope}`;
		const gaps = weeks.some(w => w.unknown) ? ' Runs without a known cost are not in the columns, so a low week can also be a week with little cost data.' : '';
		const lines = isCut ? [] : [['Average', 'var(--ink-2)', 'line dashed'], ...(trend ? [['Trend', 'var(--ink)', 'line']] : [])];
		weekCard.replaceChildren(
			el('h3', { textContent: 'Cost per week' }), el('p', { className: 'sub', textContent: `${text}${gaps} Faded weeks are incomplete and not used for the average or trend.` }),
			cut === null ? '' : choice('Scale', [[false, 'Cut the tallest week'], [true, 'Full scale']], view.fullScale, value => {
				view.fullScale = value;
				draw();
				weekCard.querySelector('.choice [aria-pressed="true"]').focus();
			}),
			legend(sourceItems, lines),
			chart(300, (width, height) => columns(weeks, {
				width, height, ...(isCut ? { cut } : { avg, trend }),
				parts: w => kinds.map(k => ({ value: w.kinds[k] ?? 0, color: KINDS[k][1] })),
				tipRows: w => [...kinds.filter(k => w.kinds[k] > 0).map(k => [KINDS[k][1], kindName(k), usd(w.kinds[k])]), ['transparent', 'Total', usd(w.usd)], ...(w.unknown ? [['transparent', 'Runs without a known cost', num(w.unknown)]] : [])],
			})));
	};
	draw();

	add('time', 'Cost over time', null, weekCard, el('div', { className: 'pair' },
		figure('Average cost per pull request, by week', 'All AI activity on a pull request, divided by the pull requests with cost data that week. The line is the average over the whole period.',
			chart(240, (width, height) => columns(weeks, {
				width, height, avg: prAverage,
				parts: w => [{ value: w.perPr ?? 0, color: 'var(--accent)' }],
				tipRows: w => [['var(--accent)', 'Per pull request', w.perPr === null ? 'none' : usd(w.perPr)], ['transparent', 'Pull requests', num(w.prs)]],
			}))),
		figure(`${monthName(outlook.month)}: spent and expected`, 'The dashed part is a forecast. The period filter does not apply here.', chart(240, (width, height) => monthLine(all, outlook, width, height))),
	), el('details', {}, el('summary', { textContent: 'How the forecast is made' }),
		el('p', { className: 'sub', textContent: `Spent so far + ${num(outlook.weeksLeft, 1)} weeks left × (average cost per PR × PRs per week + other cost per week). Averages use up to the last 8 weeks and only count PRs with cost data. "Other" is work without a pull request, such as scheduled agentic workflows. It is a straight-line estimate and does not know about holidays, releases or changed settings.` }),
		table([
			named('Repository', g => g.repo, g => g.repo),
			n('Spent this month', g => g.spent, usd),
			n('Cost per PR', g => g.costPerPr, usd),
			n('PRs per week', g => g.prsPerWeek, v => num(v, 1)),
			n('Other per week', g => g.otherPerWeek, usd),
			n('Weeks averaged', g => g.weeks, v => num(v, 1)),
			n('Expected month total', g => g.projected, usd),
		], outlook.repos)));
}

/** The section at the top of the screen and its position, to keep the reader there when the page is redrawn. */
function place() {
	if (scrollY < 200) return null;
	const section = sections().find(s => s.getBoundingClientRect().bottom > bar.getBoundingClientRect().bottom);
	return section ? { id: section.id, top: section.getBoundingClientRect().top } : null;
}

function render() {
	const before = place();
	tip.hidden = true;
	manyOption.textContent = `${chosen.size} sources`;
	inputs.kind.value = chosen.size > 1 ? MANY : [...chosen][0] ?? '';
	filterButton.textContent = filtered() ? `Filters (${filtered()})` : 'Filters';
	showPeriod();
	share();
	output.replaceChildren(...content());
	for (const a of nav.children) a.hidden = !document.getElementById(a.hash.slice(1));
	const after = before && document.getElementById(before.id);
	if (after) scrollBy({ top: after.getBoundingClientRect().top - before.top, behavior: 'instant' });
	markSection();
}

/** Says why there is nothing to show. When only the period is to blame, it offers all data. `all` ignores the period. */
function emptyMessage(all) {
	const others = inputs.repo.value || chosen.size || inputs.model.value;
	const when = { [DEFAULT_PERIOD]: ` in ${monthName(thisMonth)} yet`, last: ` in ${monthName(lastMonth)}`, all: '' }[inputs.period.value] ?? ` in the ${periodName().toLowerCase()}`;
	const text = !data.records.length ? 'No AI activity found yet.'
		: all.length ? `No AI activity found${when}${others ? ', for the filters you set' : ''}.`
			: 'No AI activity found for these filters.';
	const offer = all.length ? el('button', { textContent: `Show all data (${num(all.length)} ${all.length === 1 ? 'run' : 'runs'})`, onclick: () => {
		setPeriod('all');
		// This button is gone now.
		periodSwitch.children[1].focus({ preventScroll: true });
	} }) : null;
	return [el('div', { className: 'lead' }, el('p', { textContent: text })), offer].filter(Boolean);
}

/** The sections for the current filters. */
function content() {
	const all = scoped();
	const records = inPeriod(all);
	const nodes = [];
	const add = (id, title, sub, ...children) => nodes.push(el('section', { id }, el('h2', { textContent: title }), sub ? el('p', { className: 'sub', textContent: sub }) : null, ...children));
	const sourceItems = legendSources(inPeriod(scoped(new Set())), data, Object.keys(KINDS), chosen);
	if (records.length === 0) {
		nodes.push(el('section', { id: 'findings' }, ...emptyMessage(all), sourceItems.length ? legend(sourceItems) : ''));
		repoSection(inPeriod(scoped(chosen, '')), add);
		if (silent().length) missingSection(records, { idle: 0 }, add);
		return nodes;
	}

	const total = group(records, data, () => 'all')[0];
	const pulls = group(records, data, prKey);
	const outlook = forecast(all, data);
	const reviewed = pulls.filter(p => p.reviews > 0);
	const priced = pricedPrs(records);
	nodes.push(el('section', { id: 'findings' }, ...findingsSection(records, total), el('dl', { className: 'stats' },
		stat(total.unknown ? 'Total known cost' : 'Total cost', hasCost(total) ? usd(total.usd) : 'not reported', `${usd(total.aicUsd)} AI Credits, ${usd(total.actionsUsd)} Actions`),
		stat(`Expected for ${monthName(outlook.month)}`, outlook.projected ? `≈ ${usd(outlook.projected)}` : 'n/a', `${usd(outlook.spent)} so far${outlook.lowConfidence ? '. Rough: under 3 weeks of data' : ''}`),
		stat('Average per pull request', priced ? usd(pulls.reduce((sum, p) => sum + p.usd, 0) / priced) : 'n/a', `${num(priced)} of ${num(pulls.length)} have cost data`),
		stat('Reviews per pull request', reviewed.length ? num(total.reviews / reviewed.length, 1) : 'n/a', `${num(total.reviews)} on ${num(reviewed.length)} pull request${reviewed.length === 1 ? '' : 's'}`),
		costStat(total))));

	repoSection(inPeriod(scoped(chosen, '')), add);
	timelineSection(records, add);
	effortSection(records, add);
	timeSection(records, all, outlook, pulls, sourceItems, add);
	breakdownSection(records, add);

	add('runs', 'Every run', 'Newest first.', table([
		{ title: 'Date (UTC)', text: true, value: r => r.createdAt.slice(0, 16).replace('T', ' ') },
		named('Repository', r => r.repo, r => r.repo),
		named('Source', r => link(sourceName(r), r.url), sourceName),
		{ title: 'PR', sort: r => r.pr ?? -1, value: r => (r.pr === null ? '' : prLink(r.repo, r.pr, `#${r.pr}`)) },
		named('Model', r => r.models.map(modelLabel).join(', '), r => r.models.map(modelLabel).join(', ')),
		named('Review effort', r => (r.review ? levelName(r.review.level) : ''), r => (r.review ? levelName(r.review.level) : '')),
		{ title: 'AI Credits', sort: r => r.aic ?? -1, value: r => (r.aic === null ? REASONS[r.reason] ?? 'unknown' : isIdle(r) ? 'no model called' : credits(r.aic)) },
		n('Actions minutes', r => r.actionsMinutes),
		{ title: 'Cost', sort: r => (r.aic === null ? -1 : recordCost(r, data).usd), value: r => (r.aic === null && !recordCost(r, data).usd ? '' : usd(recordCost(r, data).usd)) },
	], records));

	missingSection(records, total, add);
	return nodes;
}

const silent = () => silentWorkflows(data.repos, { repo: inputs.repo.value, sources: chosen, model: inputs.model.value });

/** GitHub reports the cost of a code review since about this day: the last one without is from October 27, the first one with is from November 5, 2026. */
const REVIEW_COSTS_SINCE = '2026-11-05';

/** Which costs are not in the numbers, and why, from what the collector actually saw. */
function missingSection(records, total, add) {
	const missing = missingCost(records);
	const unreported = silent();
	const why = new Map(missing.map(m => [m.kind, m.reasons]));
	const reason = m => `${m.reasons.length > 1 ? 'mostly: ' : ''}${REASONS[m.reasons[0][0]] ?? 'unknown'}`;
	const early = records.filter(r => r.kind === 'code-review' && r.reason === 'not-in-api' && r.createdAt < REVIEW_COSTS_SINCE).length;
	const lines = [
		...missing.map(m => `${kindName(m.kind)}: ${num(m.runs)} without a known cost (${reason(m)})`),
		...(early ? [`GitHub reports the cost of code reviews only since early November 2026: ${num(early)} of the reviews without a known cost ${early === 1 ? 'is' : 'are'} older`] : []),
		...unreported.map(w => `${w.workflow} in ${w.repo}: looks like it uses Copilot, but none of its ${num(w.runs)} run${w.runs === 1 ? '' : 's'} in the whole scan reported a cost. Not included in the numbers`),
		...(total.idle ? [`${num(total.idle)} runs ended before calling a model, so they have no AI cost`] : []),
	];
	const repos = data.repos.filter(r => !inputs.repo.value || r.name === inputs.repo.value);
	add('missing', 'What is missing from these numbers', missing.length || unreported.length ? 'A run without a known cost is never counted as free. The real total is the same or higher.' : 'Every run here reports its cost.',
		lines.length ? el('ul', {}, ...lines.map(textContent => el('li', { textContent }))) : null,
		el('details', {}, el('summary', { textContent: 'Coverage per source and repository' }),
			el('p', { className: 'sub', textContent: 'How many runs reported a cost, and why the rest did not. Runs that ended before calling a model are left out of the percentage.' }),
			table([
				named('Source', g => kindName(g.key)),
				n('Runs', g => g.runs),
				n('Called no model', g => g.idle || null),
				n('With cost data', g => (g.runs > g.idle ? g.known / (g.runs - g.idle) : null), v => `${num(Math.floor(v * 100))}%`),
				named('Why cost is missing', g => [...(why.get(g.key) ?? [])].map(([key, count]) => `${REASONS[key] ?? 'unknown'} (${num(count)})`).join('; '), g => g.unknown),
			], group(records, data, r => r.kind).sort((a, b) => b.runs - a.runs)),
			table([
				named('Repository', r => r.name, r => r.name),
				named('Visibility', r => (r.private === null ? 'unknown' : r.private ? 'private' : 'public'), r => String(r.private)),
				{ title: 'Data since', text: true, value: r => r.coverageSince.slice(0, 10) },
				{ title: 'Logs and artifacts kept', text: true, value: r => (r.retentionDays ? `${r.retentionDays} days` : 'unknown (GitHub default: 90 days)') },
				{ title: 'AI workflows that report no cost', text: true, value: r => r.blindSpots.map(b => `${b.workflow} (${b.runs} runs)`).join(', ') || 'none found' },
			], repos)));
}
render();
// The sections did not exist yet when the browser looked for the one in the address.
if (SECTIONS.some(([id]) => location.hash === `#${id}`)) document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: 'instant' });
