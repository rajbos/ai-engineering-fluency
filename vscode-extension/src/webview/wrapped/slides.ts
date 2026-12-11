// The Wrapped story: which slides a period gets and the markup of each one.
//
// Animated values are rendered with their final text, so a slide reads correctly without any
// script-driven animation (reduced motion, screenshots); `data-count` tells the shell which
// numbers to count up and `data-bar` which bars to grow when the slide enters.
import type { WrappedPeriodData, WrappedRankedItem } from '../../../../src/wrappedData';
import { escapeHtml, formatCompact, formatCost, formatDurationShort, formatFixed, formatNumber, formatPercent } from '../shared/formatUtils';
import { getCurrentLanguage, localize, localizeFormat } from '../shared/localization';
import type { SceneMood } from './scene';
import { fluencySlideHtml } from './fluencyRadar';
import { CO2_GRAMS_PER_CAR_KM, WATER_LITERS_PER_BATHTUB, WATER_LITERS_PER_MUG, WATER_LITERS_PER_SHOWER_MINUTE } from '../shared/environmentalAnalogies';

export type CountFormat = 'compact' | 'number' | 'percent' | 'cost' | 'decimal';
export type HeroPlacement = 'none' | 'beside' | 'below';

export interface WrappedSlide {
	id: SceneMood;
	hero: HeroPlacement;
	html: string;
}

/** Seconds a slide stays up before autoplay moves on, unless it has its own entry in {@link SLIDE_SECONDS}. */
export const DEFAULT_SLIDE_SECONDS = 8;
/** Denser slides (rankings, grids of figures, the radar replay) get time to be read. */
const SLIDE_SECONDS: Partial<Record<SceneMood, number>> = {
	skyline: 10, models: 12, tools: 14, places: 14, spend: 14, tasks: 12, craft: 14, planet: 14, archetype: 12, moments: 18, journey: 12, fluency: 15, months: 13,
};

/** How long autoplay keeps a slide on screen, in seconds. */
export function slideSeconds(id: SceneMood): number {
	return SLIDE_SECONDS[id] ?? DEFAULT_SLIDE_SECONDS;
}

/** Formats a counted value; shared by the static markup and the count-up animation. */
export function formatCount(value: number, format: CountFormat): string {
	switch (format) {
		case 'compact': return formatCompact(Math.round(value));
		case 'percent': return formatPercent(value * 100, 0);
		case 'cost': return formatCost(value);
		case 'decimal': return formatFixed(value, 1);
		default: return formatNumber(Math.round(value));
	}
}

function count(value: number, format: CountFormat): string {
	return `<span class="count" data-count="${value}" data-format="${format}">${escapeHtml(formatCount(value, format))}</span>`;
}

function kicker(key: string): string {
	return `<p class="kicker" data-reveal>${escapeHtml(localize(key))}</p>`;
}

function stat(valueHtml: string, labelKey: string): string {
	return `<div class="stat" data-reveal><div class="stat-value">${valueHtml}</div><div class="stat-label">${escapeHtml(localize(labelKey))}</div></div>`;
}

function dayOf(dayKey: string): Date {
	return new Date(`${dayKey}T00:00:00.000Z`);
}

function formatDay(dayKey: string): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(dayOf(dayKey));
}

/** Short month name ("Jan") for the bars of the month slide and the counting panel. */
export function formatShortMonth(monthKey: string): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { month: 'short', timeZone: 'UTC' }).format(dayOf(`${monthKey}-01`));
}

export function formatMonth(monthKey: string): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { month: 'long', timeZone: 'UTC' }).format(dayOf(`${monthKey}-01`));
}

/** Weekday name for a Monday-first index; 2024-01-01 was a Monday. */
function formatWeekday(index: number): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + index)));
}

function formatHour(hour: number): string {
	return new Intl.DateTimeFormat(getCurrentLanguage(), { hour: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1, hour)));
}

/** The period as a phrase: "2026", "the last 90 days". */
export function periodName(period: WrappedPeriodData): string {
	return period.id === 'year' ? String(period.year ?? '') : localize(`wrapped.period.${period.id}`);
}

function rankList(items: readonly WrappedRankedItem[], valueText: (item: WrappedRankedItem) => string): string {
	const top = items[0]?.value ?? 0;
	const rows = items.map((item, index) => {
		const width = top > 0 ? Math.max(4, Math.round((item.value / top) * 100)) : 0;
		return `<li class="rank-row" data-reveal>`
			+ `<span class="rank-index">${index + 1}</span>`
			+ `<span class="rank-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>`
			+ `<span class="rank-value">${escapeHtml(valueText(item))}</span>`
			+ `<span class="rank-bar"><span class="rank-bar-fill" data-bar style="width:${width}%"></span></span>`
			+ `</li>`;
	});
	return `<ol class="rank-list">${rows.join('')}</ol>`;
}

function introSlide(period: WrappedPeriodData): WrappedSlide {
	const title = period.id === 'year' ? localizeFormat('wrapped.intro.title.year', String(period.year ?? '')) : localize(`wrapped.intro.title.${period.id}`);
	return {
		id: 'intro',
		hero: 'beside',
		html: `<p class="kicker" data-reveal>${escapeHtml(localize('wrapped.intro.kicker'))}</p>`
			+ `<h1 class="display" data-reveal>${escapeHtml(title)}</h1>`
			+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.intro.body'))}</p>`
			+ `<p data-reveal><button type="button" class="pill-button" id="wrapped-start">${escapeHtml(localize('wrapped.intro.start'))}</button></p>`,
	};
}

function scaleSlide(period: WrappedPeriodData): WrappedSlide {
	const { totals } = period;
	const novels = totals.novels >= 1
		? localizeFormat('wrapped.scale.novels', formatNumber(Math.round(totals.novels)))
		: localize('wrapped.scale.novels.small');
	return {
		id: 'scale',
		hero: 'none',
		html: kicker('wrapped.scale.kicker')
			+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.scale.lead'))}</p>`
			+ `<div class="mega" data-reveal>${count(totals.tokens, 'compact')}</div>`
			+ `<p class="mega-unit" data-reveal>${escapeHtml(localize('wrapped.scale.unit'))}</p>`
			+ `<p class="lead" data-reveal>${escapeHtml(novels)}</p>`
			+ `<div class="stats">${stat(count(totals.sessions, 'number'), 'wrapped.scale.sessions')}`
			+ `${stat(count(totals.interactions, 'number'), 'wrapped.scale.interactions')}`
			+ `${stat(count(totals.activeDays, 'number'), 'wrapped.scale.activeDays')}</div>`,
	};
}

function skylineSlide(period: WrappedPeriodData): WrappedSlide {
	const parts = [kicker('wrapped.skyline.kicker')];
	if (period.peakDay) {
		parts.push(`<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.skyline.peak', formatDay(period.peakDay.date)))}</h2>`);
		parts.push(`<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.skyline.peak.tokens', formatCompact(period.peakDay.tokens)))}</p>`);
	}
	const stats: string[] = [];
	if (period.streak) { stats.push(stat(count(period.streak.days, 'number'), 'wrapped.skyline.streak')); }
	if (period.rhythm.topWeekday >= 0) { stats.push(stat(escapeHtml(formatWeekday(period.rhythm.topWeekday)), 'wrapped.skyline.weekday')); }
	parts.push(`<div class="stats">${stats.join('')}</div>`);
	return { id: 'skyline', hero: 'below', html: parts.join('') };
}

/** A labelled row of name + share chips, for a grouping shown above a detailed ranking. */
function shareChips(labelKey: string, items: readonly WrappedRankedItem[]): string {
	const chips = items.map(item => `<span class="chip">${escapeHtml(item.name)} ${escapeHtml(formatPercent(item.share * 100, 0))}</span>`).join('');
	return `<p class="chip-row" data-reveal><span class="chip-label">${escapeHtml(localize(labelKey))}</span>${chips}</p>`;
}

function modelsSlide(period: WrappedPeriodData): WrappedSlide {
	const lead = period.modelCount > 1 ? localizeFormat('wrapped.models.lead', formatNumber(period.modelCount)) : localize('wrapped.models.lead.one');
	const families = period.modelFamilies ?? [];
	// The headline is the family ("Claude Opus"), the list below it the versions that made it up.
	const headline = families[0]?.name ?? period.models[0].name;
	return {
		id: 'models',
		hero: 'beside',
		html: kicker('wrapped.models.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(headline)}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(lead)}</p>`
			+ (families.length > 0 ? shareChips('wrapped.models.families', families) : '')
			+ rankList(period.models, item => formatPercent(item.share * 100, 0)),
	};
}

function toolsSlide(period: WrappedPeriodData): WrappedSlide {
	const { habits } = period;
	const parts = [
		kicker('wrapped.tools.kicker'),
		`<h2 class="headline" data-reveal>${escapeHtml(habits.tools[0].name)}</h2>`,
		`<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.tools.lead', formatCompact(habits.toolCalls), formatNumber(habits.distinctTools)))}</p>`,
		rankList(habits.tools, item => formatCompact(item.value)),
	];
	if (habits.mcpServers.length > 0) {
		const servers = habits.mcpServers.map(server => `<span class="chip">${escapeHtml(server.name)}</span>`).join('');
		parts.push(`<p class="chip-row" data-reveal><span class="chip-label">${escapeHtml(localize('wrapped.tools.mcp'))}</span>${servers}</p>`);
	}
	return { id: 'tools', hero: 'none', html: parts.join('') };
}

function placesColumn(titleKey: string, items: readonly WrappedRankedItem[], valueText: (item: WrappedRankedItem) => string): string {
	if (items.length === 0) { return ''; }
	return `<section class="column"><h3 class="column-title" data-reveal>${escapeHtml(localize(titleKey))}</h3>${rankList(items.slice(0, 4), valueText)}</section>`;
}

function placesSlide(period: WrappedPeriodData): WrappedSlide {
	const { totals } = period;
	const lines = totals.linesAdded + totals.linesRemoved > 0
		? `<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.places.lines', formatCompact(totals.linesAdded), formatCompact(totals.linesRemoved)))}</p>`
		: '';
	return {
		id: 'places',
		hero: 'none',
		html: kicker('wrapped.places.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.places.lead', formatNumber(period.editors.length), formatNumber(period.repositoryCount)))}</h2>`
			+ lines
			+ (period.products && period.products.length > 0 ? shareChips('wrapped.places.products', period.products) : '')
			+ `<div class="columns">`
			+ placesColumn('wrapped.places.editors', period.editors, item => formatPercent(item.share * 100, 0))
			+ placesColumn('wrapped.places.repositories', period.repositories, item => formatCompact(item.value))
			+ placesColumn('wrapped.places.languages', period.languages, item => formatCompact(item.value))
			+ `</div>`,
	};
}

/**
 * Estimated spend per product and per editor at API list prices: what the usage would cost
 * paid per token, for the user to hold against what their subscriptions cost them.
 */
function spendSlide(period: WrappedPeriodData, spend: NonNullable<WrappedPeriodData['spend']>): WrappedSlide {
	const { totals } = period;
	const costText = (item: WrappedRankedItem): string => formatCost(item.value);
	return {
		id: 'spend',
		hero: 'none',
		html: kicker('wrapped.spend.kicker')
			+ `<h2 class="headline" data-reveal>${count(totals.costUsd, 'cost')}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.spend.lead'))}</p>`
			+ `<div class="columns">`
			+ placesColumn('wrapped.spend.products', spend.products, costText)
			+ placesColumn('wrapped.places.editors', spend.editors, costText)
			+ `</div>`
			+ (totals.unpricedShare >= 0.01
				? `<p class="footnote" data-reveal>${escapeHtml(localizeFormat('wrapped.moments.unpriced', formatPercent(totals.unpricedShare * 100, 0)))}</p>`
				: ''),
	};
}

/** A friendly rounding for comparisons: one decimal below 10, whole numbers above. */
function roughly(value: number): string {
	return value < 10 ? formatFixed(value, 1) : formatNumber(Math.round(value));
}

function formatCo2(grams: number): string {
	return grams >= 1000 ? `${roughly(grams / 1000)} kg` : `${formatNumber(Math.round(grams))} g`;
}

/**
 * The footprint, told in trees and water: how many trees would need a year to absorb the CO₂
 * (or, under one tree, how many days one tree would need), then everyday comparisons.
 */
function planetSlide(period: WrappedPeriodData): WrappedSlide {
	const { co2Grams, waterLiters } = period.totals;
	const trees = period.totals.treesEquivalent ?? 0;
	const [headline, lead] = trees >= 1
		? [localizeFormat('wrapped.planet.trees', roughly(trees)), localize('wrapped.planet.trees.lead')]
		: [localizeFormat('wrapped.planet.days', roughly(trees * 365.25)), localize('wrapped.planet.days.lead')];
	const comparisons: string[] = [];
	const add = (amount: number, key: string): void => {
		if (amount >= 1) { comparisons.push(`<span class="chip">${escapeHtml(localizeFormat(key, roughly(amount)))}</span>`); }
	};
	add(co2Grams / CO2_GRAMS_PER_CAR_KM, 'wrapped.planet.car');
	add(waterLiters / WATER_LITERS_PER_MUG, 'wrapped.planet.mugs');
	add(waterLiters / WATER_LITERS_PER_SHOWER_MINUTE, 'wrapped.planet.shower');
	add(waterLiters / WATER_LITERS_PER_BATHTUB, 'wrapped.planet.bathtubs');
	return {
		id: 'planet',
		hero: 'none',
		html: kicker('wrapped.planet.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(headline)}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(lead)}</p>`
			+ `<div class="stats">`
			+ `<div class="stat" data-reveal><div class="stat-value">${escapeHtml(formatCo2(co2Grams))}</div><div class="stat-label">${escapeHtml(localize('wrapped.planet.co2'))}</div></div>`
			+ `<div class="stat" data-reveal><div class="stat-value">${escapeHtml(`${roughly(waterLiters)} L`)}</div><div class="stat-label">${escapeHtml(localize('wrapped.planet.water'))}</div></div>`
			+ `</div>`
			+ (comparisons.length > 0 ? `<p class="chip-row" data-reveal><span class="chip-label">${escapeHtml(localize('wrapped.planet.about'))}</span>${comparisons.join('')}</p>` : '')
			+ `<p class="footnote" data-reveal>${escapeHtml(localize('wrapped.planet.footnote'))}</p>`,
	};
}

function rhythmSlide(period: WrappedPeriodData): WrappedSlide {
	const { rhythm } = period;
	const chronotype = rhythm.chronotype ?? 'daytime';
	return {
		id: 'rhythm',
		hero: 'beside',
		html: kicker('wrapped.rhythm.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(localize(`wrapped.chronotype.${chronotype}.name`))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localize(`wrapped.chronotype.${chronotype}.body`))}</p>`
			+ `<div class="stats">${stat(escapeHtml(formatHour(rhythm.peakHour)), 'wrapped.rhythm.peak')}`
			+ (rhythm.topWeekday >= 0 ? stat(escapeHtml(formatWeekday(rhythm.topWeekday)), 'wrapped.skyline.weekday') : '')
			+ `</div>`,
	};
}

/** What the work was: task categories by share of the classified tokens. */
function tasksSlide(tasks: readonly WrappedRankedItem[]): WrappedSlide {
	const top = tasks[0];
	return {
		id: 'tasks',
		hero: 'none',
		html: kicker('wrapped.tasks.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(top.name)}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.tasks.lead', formatPercent(top.share * 100, 0)))}</p>`
			+ rankList(tasks, item => formatPercent(item.share * 100, 0)),
	};
}

/** Whether a period has anything for the skills-and-edits slide. */
function hasCraft(period: WrappedPeriodData): boolean {
	const edits = period.habits.editScope;
	return (period.habits.skills?.length ?? 0) > 0 || (edits !== undefined && edits.singleFileSessions + edits.multiFileSessions > 0);
}

/** The skills the user leaned on and how far their edits spread. */
function craftSlide(period: WrappedPeriodData): WrappedSlide {
	const { habits } = period;
	const skills = habits.skills ?? [];
	const edits = habits.editScope;
	const parts = [kicker('wrapped.craft.kicker')];
	if (skills.length > 0) {
		parts.push(
			`<h2 class="headline" data-reveal>${escapeHtml(skills[0].name)}</h2>`,
			`<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.craft.skillsLead', formatNumber(habits.skillCalls)))}</p>`,
			rankList(skills, item => formatCompact(item.value)),
		);
	} else {
		parts.push(`<h2 class="headline" data-reveal>${escapeHtml(localize('wrapped.craft.editsHeadline'))}</h2>`);
	}
	if (edits && edits.singleFileSessions + edits.multiFileSessions > 0) {
		const tiles = [
			stat(count(edits.singleFileSessions, 'number'), 'wrapped.craft.singleFile'),
			stat(count(edits.multiFileSessions, 'number'), 'wrapped.craft.multiFile'),
		];
		if (edits.editedFiles > 0) { tiles.push(stat(count(edits.editedFiles, 'number'), 'wrapped.craft.files')); }
		parts.push(`<div class="stats">${tiles.join('')}</div>`);
	}
	return { id: 'craft', hero: 'none', html: parts.join('') };
}

function archetypeSlide(period: WrappedPeriodData): WrappedSlide {
	const { archetype } = period;
	const stats = [stat(count(archetype.agenticShare, 'percent'), 'wrapped.archetype.evidence.agentic')];
	if (archetype.autonomousShare !== null) { stats.push(stat(count(archetype.autonomousShare, 'percent'), 'wrapped.archetype.evidence.autonomous')); }
	stats.push(stat(count(archetype.toolCallsPerSession, 'decimal'), 'wrapped.archetype.evidence.tools'));
	return {
		id: 'archetype',
		hero: 'beside',
		html: kicker('wrapped.archetype.kicker')
			+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.archetype.lead'))}</p>`
			+ `<h2 class="display display-accent" data-reveal>${escapeHtml(localize(`wrapped.archetype.${archetype.id}.name`))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localize(`wrapped.archetype.${archetype.id}.body`))}</p>`
			+ `<div class="stats">${stats.join('')}</div>`,
	};
}

function momentsSlide(period: WrappedPeriodData): WrappedSlide {
	const { habits, totals } = period;
	const tiles: string[] = [];
	if (habits.userCorrections > 0) { tiles.push(stat(count(habits.userCorrections, 'number'), 'wrapped.moments.corrections')); }
	if (habits.longestSessionMs > 0) { tiles.push(stat(escapeHtml(formatDurationShort(habits.longestSessionMs)), 'wrapped.moments.longest')); }
	if (habits.biggestSessionTokens > 0) { tiles.push(stat(count(habits.biggestSessionTokens, 'compact'), 'wrapped.moments.biggest')); }
	if (habits.subAgentCalls > 0) { tiles.push(stat(count(habits.subAgentCalls, 'number'), 'wrapped.moments.subagents')); }
	if ((habits.truncations ?? 0) > 0) { tiles.push(stat(count(habits.truncations ?? 0, 'number'), 'wrapped.moments.truncations')); }
	if ((habits.biggestRequestTokens ?? 0) > 0) { tiles.push(stat(count(habits.biggestRequestTokens ?? 0, 'compact'), 'wrapped.moments.biggestRequest')); }
	if (totals.cacheReadShare > 0) { tiles.push(stat(count(totals.cacheReadShare, 'percent'), 'wrapped.moments.cache')); }
	if (totals.costUsd > 0) { tiles.push(stat(count(totals.costUsd, 'cost'), 'wrapped.moments.cost')); }
	return {
		id: 'moments',
		hero: 'none',
		html: kicker('wrapped.moments.kicker')
			+ `<div class="stats stats-grid">${tiles.join('')}</div>`
			+ `<p class="footnote" data-reveal>${escapeHtml(localizeFormat('wrapped.coverage', formatNumber(habits.analyzedSessions)))}</p>`
			+ (totals.costUsd > 0 && totals.unpricedShare >= 0.01
				? `<p class="footnote" data-reveal>${escapeHtml(localizeFormat('wrapped.moments.unpriced', formatPercent(totals.unpricedShare * 100, 0)))}</p>`
				: ''),
	};
}

function journeyRow(labelKey: string, first: number, last: number, format: CountFormat): string {
	const direction = last > first ? 'up' : last < first ? 'down' : 'flat';
	return `<div class="journey-row" data-reveal>`
		+ `<span class="journey-label">${escapeHtml(localize(labelKey))}</span>`
		+ `<span class="journey-from">${escapeHtml(formatCount(first, format))}</span>`
		+ `<span class="journey-arrow journey-${direction} codicon codicon-arrow-right" aria-hidden="true"></span>`
		+ `<span class="journey-to">${count(last, format)}</span>`
		+ `</div>`;
}

function journeySlide(period: WrappedPeriodData, journey: NonNullable<WrappedPeriodData['journey']>): WrappedSlide {
	const { first, last } = journey;
	return {
		id: 'journey',
		hero: 'none',
		html: kicker('wrapped.journey.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.journey.lead', formatMonth(first.month), formatMonth(last.month)))}</h2>`
			+ `<div class="journey">`
			+ journeyRow('wrapped.journey.tokensPerDay', first.tokensPerActiveDay, last.tokensPerActiveDay, 'compact')
			+ journeyRow('wrapped.journey.agentic', first.agenticShare, last.agenticShare, 'percent')
			+ journeyRow('wrapped.journey.tools', first.toolCallsPerSession, last.toolCallsPerSession, 'decimal')
			+ `</div>`,
	};
}

/** The button that opens "How this was counted"; on the month slide and the summary slide. */
export function coverageButton(className = 'link-button'): string {
	return `<button type="button" class="${className}" data-open-coverage><span class="codicon codicon-checklist" aria-hidden="true"></span>${escapeHtml(localize('wrapped.coverage.open'))}</button>`;
}

function monthsSlide(period: WrappedPeriodData): WrappedSlide {
	const top = period.months.reduce((best, month) => (month.tokens > best.tokens ? month : best), period.months[0]);
	const max = Math.max(1, top.tokens);
	const bars = period.months.map((month, index) => {
		const height = month.tokens > 0 ? Math.max(3, Math.round((month.tokens / max) * 100)) : 0;
		const peak = month.month === top.month ? ' is-peak' : '';
		return `<li class="month${peak}" data-reveal style="--i:${index}">`
			+ `<span class="month-value">${month.tokens > 0 ? escapeHtml(formatCompact(month.tokens)) : ''}</span>`
			+ `<span class="month-bar"><span class="month-bar-fill" data-bar-y style="height:${height}%"></span></span>`
			+ `<span class="month-name">${escapeHtml(formatShortMonth(month.month))}</span></li>`;
	}).join('');
	return {
		id: 'months',
		hero: 'none',
		html: kicker('wrapped.months.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.months.peak', formatMonth(top.month)))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.months.peak.body', formatCompact(top.tokens), formatNumber(top.sessions)))}</p>`
			+ `<ol class="months" aria-label="${escapeHtml(localize('wrapped.months.chartLabel'))}">${bars}</ol>`
			+ `<p class="footnote" data-reveal>${coverageButton()}</p>`,
	};
}

function shareControls(shareUrl: string | undefined): string {
	if (!shareUrl) {
		return `<button type="button" class="pill-button pill-quiet" id="wrapped-share"><span class="codicon codicon-link" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.share'))}</button>`;
	}
	return `<button type="button" class="pill-button pill-quiet" id="wrapped-copy-link"><span class="codicon codicon-link" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.copyLink'))}</button>`
		+ `<button type="button" class="pill-button pill-quiet" id="wrapped-unshare"><span class="codicon codicon-circle-slash" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.unshare'))}</button>`;
}

function summarySlide(shareUrl: string | undefined): WrappedSlide {
	return {
		id: 'summary',
		hero: 'none',
		html: `<div class="summary">`
			+ `<div class="summary-card" data-reveal><canvas id="wrapped-card" class="summary-canvas" role="img" aria-label="${escapeHtml(localize('wrapped.summary.cardLabel'))}"></canvas></div>`
			+ `<div class="summary-side">`
			+ kicker('wrapped.summary.kicker')
			+ `<h2 class="headline" data-reveal>${escapeHtml(localize('wrapped.summary.title'))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.summary.privacy'))}</p>`
			+ `<p class="actions" data-reveal>`
			+ `<button type="button" class="pill-button" id="wrapped-save"><span class="codicon codicon-desktop-download" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.save'))}</button>`
			+ `<button type="button" class="pill-button" id="wrapped-save-video"><span class="codicon codicon-device-camera-video" aria-hidden="true"></span><span class="label">${escapeHtml(localize('wrapped.summary.saveVideo'))}</span></button>`
			+ `<button type="button" class="pill-button pill-quiet" id="wrapped-copy"><span class="codicon codicon-copy" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.copy'))}</button>`
			+ shareControls(shareUrl)
			+ coverageButton('pill-button pill-quiet')
			+ `<button type="button" class="pill-button pill-quiet" id="wrapped-feedback"><span class="codicon codicon-feedback" aria-hidden="true"></span>${escapeHtml(localize('wrapped.summary.feedback'))}</button>`
			+ `<button type="button" class="pill-button pill-quiet" id="wrapped-replay"><span class="codicon codicon-debug-restart" aria-hidden="true"></span>${escapeHtml(localize('wrapped.nav.replay'))}</button>`
			+ `</p>`
			+ `<p class="footnote video-status" id="wrapped-video-status" role="status"></p>`
			+ (shareUrl ? `<p class="footnote share-status" data-reveal>${escapeHtml(localize('wrapped.summary.shared'))} <span class="share-url">${escapeHtml(shareUrl)}</span></p>` : '')
			+ `</div></div>`,
	};
}

/** Where the work happened, what it cost, its footprint and what it was for. */
function workSlides(period: WrappedPeriodData): WrappedSlide[] {
	const slides: WrappedSlide[] = [];
	if (period.editors.length > 0) { slides.push(placesSlide(period)); }
	if (period.spend && period.spend.editors.length > 0 && period.totals.costUsd > 0) { slides.push(spendSlide(period, period.spend)); }
	// Gated on the tree figure, not CO₂: payloads built before it existed have no trees to lead with.
	if ((period.totals.treesEquivalent ?? 0) > 0) { slides.push(planetSlide(period)); }
	if (period.tasks && period.tasks.length > 0) { slides.push(tasksSlide(period.tasks)); }
	return slides;
}

/**
 * The slides for a period, in story order. A slide is left out when the period has nothing to
 * say for it (no tool calls recorded, no session start times, a single month of activity), so
 * the story never shows an empty ranking.
 */
export function buildSlides(period: WrappedPeriodData, shareUrl?: string): WrappedSlide[] {
	const slides = [introSlide(period), scaleSlide(period), skylineSlide(period)];
	if (period.models.length > 0) { slides.push(modelsSlide(period)); }
	if (period.habits.tools.length > 0) { slides.push(toolsSlide(period)); }
	if (hasCraft(period)) { slides.push(craftSlide(period)); }
	slides.push(...workSlides(period));
	if (period.rhythm.peakHour >= 0) { slides.push(rhythmSlide(period)); }
	if (period.habits.analyzedSessions > 0) { slides.push(archetypeSlide(period), momentsSlide(period)); }
	if (period.journey) { slides.push(journeySlide(period, period.journey)); }
	if (period.fluency) { slides.push({ id: 'fluency', hero: 'none', html: fluencySlideHtml(period.fluency) }); }
	// The receipts before the wrap-up: month totals to check against the Chart, with the way they were counted.
	if (period.months.filter(month => month.tokens > 0).length >= 2) { slides.push(monthsSlide(period)); }
	slides.push(summarySlide(shareUrl));
	return slides;
}

/** The plain-text summary the "Copy summary" button puts on the clipboard. */
export function summaryText(period: WrappedPeriodData): string {
	const { totals } = period;
	const lines = [localizeFormat('wrapped.summary.text.totals', periodName(period), formatCompact(totals.tokens), formatNumber(totals.sessions), formatNumber(totals.activeDays))];
	if (period.models[0]) { lines.push(localizeFormat('wrapped.summary.text.model', period.models[0].name)); }
	if (period.habits.analyzedSessions > 0) { lines.push(localizeFormat('wrapped.summary.text.style', localize(`wrapped.archetype.${period.archetype.id}.name`))); }
	const latest = period.fluency?.quarters.at(-1);
	if (latest) { lines.push(localizeFormat('wrapped.summary.text.fluency', String(latest.overall))); }
	return lines.join(' ');
}
