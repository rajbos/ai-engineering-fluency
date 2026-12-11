// The "fluency over time" slide: a six-axis radar of the fluency categories that morphs from
// quarter to quarter.
//
// The markup is complete without script: it shows the latest quarter filled in and the first
// quarter as a dashed outline. `playFluencyRadar` then replays the quarters in order.
import { animate } from 'motion';
import { WRAPPED_FLUENCY_CATEGORIES, type WrappedFluency, type WrappedFluencyQuarter } from '../../../../src/wrappedData';
import { escapeHtml } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';

const SIZE = 360;
const CENTER = SIZE / 2;
const RADIUS = 128;
const MAX_STAGE = 4;
/** Seconds the radar takes to move from one quarter to the next. */
const SECONDS_PER_QUARTER = 1.3;

type Playback = { stop: () => void; pause: () => void; play: () => void };

function axisPoint(axis: number, stage: number): [number, number] {
	const angle = -Math.PI / 2 + (axis * Math.PI * 2) / WRAPPED_FLUENCY_CATEGORIES.length;
	const distance = (stage / MAX_STAGE) * RADIUS;
	return [CENTER + Math.cos(angle) * distance, CENTER + Math.sin(angle) * distance];
}

function polygonPoints(stages: readonly number[]): string {
	return stages.map((stage, axis) => axisPoint(axis, stage).map(value => value.toFixed(1)).join(',')).join(' ');
}

function quarterName(quarter: WrappedFluencyQuarter): string {
	return localizeFormat('wrapped.fluency.quarter', String(quarter.quarter));
}

function stageName(stage: number): string {
	return localizeFormat('wrapped.fluency.stage', String(stage));
}

function radarSvg(fluency: WrappedFluency): string {
	const first = fluency.quarters[0];
	const last = fluency.quarters[fluency.quarters.length - 1];
	const rings = [1, 2, 3, 4].map(stage => `<polygon class="radar-ring" points="${polygonPoints(WRAPPED_FLUENCY_CATEGORIES.map(() => stage))}"></polygon>`).join('');
	const axes = WRAPPED_FLUENCY_CATEGORIES.map((category, axis) => {
		const [x, y] = axisPoint(axis, MAX_STAGE);
		const [labelX, labelY] = axisPoint(axis, MAX_STAGE + 0.75);
		const anchor = Math.abs(labelX - CENTER) < 1 ? 'middle' : labelX > CENTER ? 'start' : 'end';
		const grew = fluency.growth?.category === category ? ' radar-label-growth' : '';
		return `<line class="radar-axis" x1="${CENTER}" y1="${CENTER}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"></line>`
			+ `<text class="radar-label${grew}" x="${labelX.toFixed(1)}" y="${(labelY + 4).toFixed(1)}" text-anchor="${anchor}">${escapeHtml(localize(`wrapped.fluency.category.${category}`))}</text>`;
	}).join('');
	const ghost = fluency.quarters.length > 1 ? `<polygon class="radar-ghost" points="${polygonPoints(first.stages)}"></polygon>` : '';
	const frames = escapeHtml(JSON.stringify(fluency.quarters.map(quarter => quarter.stages)));
	return `<svg class="radar" viewBox="-70 0 ${SIZE + 140} ${SIZE}" role="img" aria-label="${escapeHtml(localize('wrapped.fluency.chartLabel'))}">`
		+ rings + axes + ghost
		+ `<polygon class="radar-shape" data-fluency-frames="${frames}" points="${polygonPoints(last.stages)}"></polygon>`
		+ `</svg>`;
}

function headline(fluency: WrappedFluency): string {
	const first = fluency.quarters[0];
	const last = fluency.quarters[fluency.quarters.length - 1];
	if (fluency.growth) {
		return `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.fluency.growth', localize(`wrapped.fluency.category.${fluency.growth.category}`)))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.fluency.growth.body', stageName(fluency.growth.from), stageName(fluency.growth.to), quarterName(first), quarterName(last)))}</p>`;
	}
	if (fluency.quarters.length > 1) {
		return `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.fluency.steady', stageName(last.overall)))}</h2>`
			+ `<p class="lead" data-reveal>${escapeHtml(localizeFormat('wrapped.fluency.steady.body', quarterName(first), quarterName(last)))}</p>`;
	}
	return `<h2 class="headline" data-reveal>${escapeHtml(localizeFormat('wrapped.fluency.single', stageName(last.overall), quarterName(last)))}</h2>`
		+ `<p class="lead" data-reveal>${escapeHtml(localize('wrapped.fluency.single.body'))}</p>`;
}

/** Markup for the fluency slide. */
export function fluencySlideHtml(fluency: WrappedFluency): string {
	const lastIndex = fluency.quarters.length - 1;
	const chips = fluency.quarters.map((quarter, index) => `<li class="quarter${index === lastIndex ? ' is-active' : ''}" data-quarter="${index}">`
		+ `<span class="quarter-name">${escapeHtml(quarterName(quarter))}</span>`
		+ `<span class="quarter-stage">${escapeHtml(stageName(quarter.overall))}</span></li>`).join('');
	return `<div class="fluency">`
		+ `<div class="fluency-chart" data-reveal>${radarSvg(fluency)}</div>`
		+ `<div class="fluency-side">`
		+ `<p class="kicker" data-reveal>${escapeHtml(localize('wrapped.fluency.kicker'))}</p>`
		+ headline(fluency)
		+ `<ol class="quarters" data-reveal>${chips}</ol>`
		+ `<p class="footnote" data-reveal>${escapeHtml(localize('wrapped.fluency.note'))}</p>`
		+ `</div></div>`;
}

function readFrames(shape: Element): number[][] {
	try {
		const frames = JSON.parse(shape.getAttribute('data-fluency-frames') ?? '[]') as unknown;
		return Array.isArray(frames) ? frames as number[][] : [];
	} catch {
		return [];
	}
}

/** Puts the slide's radar at any point between its quarters (0 is the first, `last` the latest). Undefined when there is nothing to replay. */
export function fluencyRadarStepper(slide: HTMLElement): { last: number; show: (position: number) => void } | undefined {
	const shape = slide.querySelector('.radar-shape');
	const frames = shape ? readFrames(shape) : [];
	if (!shape || frames.length < 2) { return undefined; }
	const chips = Array.from(slide.querySelectorAll<HTMLElement>('.quarter'));
	const show = (position: number): void => {
		const from = Math.min(frames.length - 1, Math.floor(position));
		const to = Math.min(frames.length - 1, from + 1);
		const blend = position - from;
		shape.setAttribute('points', polygonPoints(frames[from].map((stage, axis) => stage + (frames[to][axis] - stage) * blend)));
		const active = Math.round(position);
		chips.forEach((chip, index) => { chip.classList.toggle('is-active', index === active); });
	};
	return { last: frames.length - 1, show };
}

/** Replays the quarters on the slide's radar, highlighting the quarter on screen. Returns undefined when there is nothing to replay. */
export function playFluencyRadar(slide: HTMLElement, delaySeconds: number): Playback | undefined {
	const stepper = fluencyRadarStepper(slide);
	if (!stepper) { return undefined; }
	const { last, show } = stepper;
	show(0);
	return animate(0, last, {
		duration: SECONDS_PER_QUARTER * last,
		delay: delaySeconds,
		ease: 'easeInOut',
		onUpdate: show,
		onComplete: () => { show(last); },
	});
}
