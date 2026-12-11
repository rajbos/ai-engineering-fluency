// Wrapped: a year-in-review story told as animated slides over a 3D scene.
//
// This file is the shell: it owns the slide deck (navigation, autoplay, period switching), runs
// the enter/exit transitions with `motion`, and keeps the three.js scene in step with the slide
// on screen. Slide markup lives in slides.ts, the scene in scene.ts, the summary image in
// shareCard.ts.
import { animate, stagger } from 'motion';
import { el, setHtml } from '../shared/domUtils';
import themeStyles from '../shared/theme.css';
import dataTableStyles from '../shared/dataTable.css';
import styles from './styles.css';
import { getWindowData } from '../../../../src/webview/shared/dataLoader';
import { registerMessageHandler } from '../shared/messageHandler';
import { escapeHtml, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { applyWebviewLocale, type WebviewLocaleFields } from '../shared/webviewLocale';
import { createViewStateManager } from '../shared/viewState';
import { WRAPPED_PERIOD_IDS, type WrappedData, type WrappedPeriodData, type WrappedPeriodId } from '../../../../src/wrappedData';
import { WrappedScene, moodCssColors, type SceneMood } from './scene';
import { buildSlides, formatCount, periodName, slideSeconds, summaryText, type CountFormat, type WrappedSlide } from './slides';
import { renderShareCard } from './shareCard';
import { wireVideoButton } from './videoControl';
import { playFluencyRadar } from './fluencyRadar';
import { onHorizontalSwipe } from './swipe';
import { coverageHtml } from './coverage';

declare function acquireVsCodeApi<TState = unknown>(): {
	postMessage: (message: unknown) => void;
	setState: (newState: TState) => void;
	getState: () => TState | undefined;
};

type ShareLinks = Partial<Record<WrappedPeriodId, string>>;
type InitialWrapped = WebviewLocaleFields & { data: WrappedData | null; loading?: boolean; shares?: ShareLinks };
type Position = { period: WrappedPeriodId; slide: number };
type HostMessage = { command: 'data'; data: WrappedData; shares?: ShareLinks; resume?: Position } | { command: 'shares'; shares: ShareLinks } | { command: 'progress'; done: number; total: number } | { command: 'error' };
type ViewState = { period: WrappedPeriodId | ''; slide: number };
type Playback = { stop: () => void; pause: () => void; play: () => void };

const EASE_OUT: [number, number, number, number] = [0.22, 1, 0.36, 1];

const vscode = acquireVsCodeApi<ViewState>();
const initial = getWindowData<InitialWrapped>('__INITIAL_WRAPPED__') ?? { data: null, loading: true };
applyWebviewLocale(initial);

const viewState = createViewStateManager<ViewState>(vscode, { period: '', slide: 0 });
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let data: WrappedData | null = initial.data;
/** Link of each period that is published on the team server. */
let shares: ShareLinks = initial.shares ?? {};
let loading = initial.loading === true || !initial.data;
let hasError = false;
/** Sessions analysed so far while the review is being built. */
let analysis: { done: number; total: number } | undefined;
let periodId: WrappedPeriodId = 'year';
let slides: WrappedSlide[] = [];
let slideIndex = 0;
let playing = !reducedMotion;
let scene: WrappedScene | undefined;
/** Bumped on every slide change so a late exit animation cannot swap in stale content. */
let transition = 0;
let running: Playback[] = [];
let progress: Playback | undefined;
/** The last slide's timer ran out: pressing play starts the story again from the intro. */
let storyFinished = false;
/** The "How this was counted" overlay while it is open, and whether autoplay was running when it opened. */
let coverage: { layer: HTMLElement; resume: boolean; opener: HTMLElement | null } | undefined;

function currentPeriod(): WrappedPeriodData | undefined {
	return data?.periods[periodId];
}

function stopRunning(): void {
	for (const playback of running) { playback.stop(); }
	running = [];
	progress?.stop();
	progress = undefined;
}

function setAccent(mood: SceneMood): void {
	const root = document.querySelector<HTMLElement>('.wrapped');
	if (!root) { return; }
	const [a, b] = moodCssColors(mood);
	root.style.setProperty('--accent-a', a);
	root.style.setProperty('--accent-b', b);
}

function iconButton(id: string, icon: string, label: string, className = 'icon-button'): HTMLButtonElement {
	const button = el('button', className);
	button.id = id;
	button.type = 'button';
	button.title = label;
	button.setAttribute('aria-label', label);
	const glyph = el('span', `codicon codicon-${icon}`);
	glyph.setAttribute('aria-hidden', 'true');
	button.append(glyph);
	return button;
}

function buildPeriodSelect(): HTMLElement {
	const wrapper = el('label', 'period');
	const text = el('span', 'sr-only', localize('wrapped.period.label'));
	const select = el('select', 'period-select');
	select.id = 'wrapped-period';
	for (const id of WRAPPED_PERIOD_IDS) {
		const period = data?.periods[id];
		if (!period) { continue; }
		const option = el('option', undefined, periodName(period));
		option.value = id;
		option.selected = id === periodId;
		select.append(option);
	}
	select.addEventListener('change', () => { selectPeriod(select.value as WrappedPeriodId); });
	wrapper.append(text, select);
	return wrapper;
}

function buildProgress(): HTMLElement {
	const bar = el('div', 'progress');
	slides.forEach((_, index) => {
		const segment = el('button', 'segment');
		segment.type = 'button';
		segment.dataset.slide = String(index);
		segment.setAttribute('aria-label', localizeFormat('wrapped.nav.slide', String(index + 1), String(slides.length)));
		segment.append(el('span', 'segment-fill'));
		segment.addEventListener('click', () => { goTo(index); });
		bar.append(segment);
	});
	return bar;
}

function buildTopBar(): HTMLElement {
	const top = el('header', 'top');
	const bar = el('div', 'bar');
	const brand = el('span', 'brand', localize('wrapped.title'));
	const controls = el('div', 'controls');
	if (data) { controls.append(buildPeriodSelect()); }
	if (slides.length > 1 && !reducedMotion) {
		const play = iconButton('wrapped-play', playing ? 'debug-pause' : 'play', localize(playing ? 'wrapped.nav.pause' : 'wrapped.nav.play'));
		play.addEventListener('click', togglePlaying);
		controls.append(play);
	}
	const refresh = iconButton('wrapped-refresh', 'refresh', localize('wrapped.nav.refresh'));
	refresh.addEventListener('click', () => { loading = true; analysis = undefined; render(); vscode.postMessage({ command: 'refresh' }); });
	controls.append(refresh);
	bar.append(brand, controls);
	top.append(buildProgress(), bar);
	return top;
}

/** The single message a state without slides shows: loading, failed, or nothing in the period. */
function messageHtml(): string {
	const key = hasError ? 'wrapped.error' : loading ? 'wrapped.loading' : 'wrapped.empty.body';
	const title = !hasError && !loading ? `<h2 class="headline">${escapeHtml(localize('wrapped.empty.title'))}</h2>` : '';
	const detail = loading && !hasError ? `<p class="footnote" id="wrapped-progress">${escapeHtml(analysisText())}</p>` : '';
	return `${title}<p class="lead${loading && !hasError ? ' pulse' : ''}">${escapeHtml(localize(key))}</p>${detail}`;
}

/** What the loading state says under its headline: the count so far, or what to expect before the first count. */
function analysisText(): string {
	return analysis && analysis.total > 0
		? localizeFormat('wrapped.loading.progress', formatNumber(analysis.done), formatNumber(analysis.total))
		: localize('wrapped.loading.note');
}

function render(): void {
	const root = document.getElementById('root');
	if (!root) { return; }
	stopRunning();
	coverage = undefined;
	const period = currentPeriod();
	slides = period && period.totals.tokens > 0 && !hasError ? buildSlides(period, shares[period.id]) : [];
	slideIndex = Math.min(slideIndex, Math.max(0, slides.length - 1));

	const style = document.createElement('style');
	style.textContent = `${themeStyles}\n${dataTableStyles}\n${styles}`;
	const wrapped = el('div', `wrapped${scene ? '' : ' no-webgl'}${reducedMotion ? ' reduced' : ''}`);
	const stage = el('main', 'stage');
	const slide = el('section', 'slide');
	slide.id = 'wrapped-slide';
	slide.setAttribute('aria-live', 'polite');
	stage.append(slide);
	// The canvas outlives re-renders: the WebGL context is created once and kept.
	wrapped.append(sceneCanvas(), buildTopBar(), stage);
	if (slides.length > 1) {
		const previous = iconButton('wrapped-prev', 'chevron-left', localize('wrapped.nav.previous'), 'nav-button nav-prev');
		const next = iconButton('wrapped-next', 'chevron-right', localize('wrapped.nav.next'), 'nav-button nav-next');
		previous.addEventListener('click', () => { goTo(slideIndex - 1); });
		next.addEventListener('click', () => { goTo(slideIndex + 1); });
		wrapped.append(previous, next);
	}
	root.replaceChildren(style, wrapped);
	if (period) { scene?.setData(period); }
	if (slides.length === 0) {
		setHtml(slide, messageHtml());
		// Beside the scene, like the intro: the intro's hero sits on the right while the review is built.
		slide.className = 'slide slide-message hero-beside';
		setAccent('intro');
		scene?.setMood('intro');
		return;
	}
	showSlide(false);
}

let canvas: HTMLCanvasElement | undefined;
function sceneCanvas(): HTMLCanvasElement {
	if (!canvas) {
		canvas = el('canvas', 'scene');
		canvas.setAttribute('aria-hidden', 'true');
	}
	return canvas;
}

function updateChrome(): void {
	document.querySelectorAll<HTMLElement>('.segment').forEach((segment, index) => {
		segment.classList.toggle('is-done', index < slideIndex);
		segment.classList.toggle('is-current', index === slideIndex);
		segment.setAttribute('aria-current', index === slideIndex ? 'step' : 'false');
		// The segment of the slide on screen has nowhere to go.
		(segment as HTMLButtonElement).disabled = index === slideIndex;
		const fill = segment.querySelector<HTMLElement>('.segment-fill');
		if (fill) { fill.style.transform = ''; }
	});
	const previous = document.getElementById('wrapped-prev') as HTMLButtonElement | null;
	const next = document.getElementById('wrapped-next') as HTMLButtonElement | null;
	if (previous) { previous.disabled = slideIndex === 0; }
	if (next) { next.disabled = slideIndex === slides.length - 1; }
}

function fileBaseName(period: WrappedPeriodData): string {
	return `ai-engineering-wrapped-${period.id === 'year' ? String(period.year ?? 'year') : period.id}`;
}

function wireSlide(period: WrappedPeriodData): void {
	document.getElementById('wrapped-start')?.addEventListener('click', () => { goTo(1); });
	document.getElementById('wrapped-replay')?.addEventListener('click', () => { goTo(0); });
	document.getElementById('wrapped-copy')?.addEventListener('click', () => {
		vscode.postMessage({ command: 'copySummary', text: summaryText(period) });
	});
	const card = document.getElementById('wrapped-card') as HTMLCanvasElement | null;
	if (card) { renderShareCard(card, period); }
	document.querySelectorAll<HTMLElement>('[data-open-coverage]').forEach(button => button.addEventListener('click', () => { openCoverage(button); }));
	document.getElementById('wrapped-share')?.addEventListener('click', () => {
		vscode.postMessage({ command: 'share', period: period.id, dataUrl: card?.toDataURL('image/png') });
	});
	document.getElementById('wrapped-copy-link')?.addEventListener('click', () => { vscode.postMessage({ command: 'copyLink', period: period.id }); });
	document.getElementById('wrapped-feedback')?.addEventListener('click', () => { vscode.postMessage({ command: 'feedback' }); });
	document.getElementById('wrapped-unshare')?.addEventListener('click', () => { vscode.postMessage({ command: 'unshare', period: period.id }); });
	document.getElementById('wrapped-save')?.addEventListener('click', () => {
		if (!card) { return; }
		vscode.postMessage({ command: 'saveImage', dataUrl: card.toDataURL('image/png'), fileName: `${fileBaseName(period)}.png` });
	});
	wireVideoButton(period, {
		styles,
		save: (video, source) => { vscode.postMessage({ command: 'saveVideo', video, fileName: `${fileBaseName(source)}.mp4` }); },
		onBusy: busy => { if (busy) { scene?.stop(); } else if (!document.hidden) { scene?.start(); } },
	});
}

/**
 * Staggered reveal, count-ups and growing bars for the slide that just came in. The slide itself
 * glides in from the side it was navigated from; that also guarantees it ends at rest, whatever
 * state an interrupted exit left it in.
 */
function animateIn(slide: HTMLElement, direction: number): void {
	running.push(animate(slide, { opacity: [0, 1], x: [30 * direction, 0], filter: ['blur(8px)', 'blur(0px)'] }, { duration: 0.45, ease: EASE_OUT }));
	const reveals = Array.from(slide.querySelectorAll<HTMLElement>('[data-reveal]'));
	if (reveals.length > 0) {
		// Hidden up front: a staggered element would otherwise show at full opacity until its delay ends.
		for (const node of reveals) { node.style.opacity = '0'; }
		running.push(animate(reveals, { opacity: [0, 1], y: [26, 0], filter: ['blur(10px)', 'blur(0px)'] }, { duration: 0.8, delay: stagger(0.08, { startDelay: 0.12 }), ease: EASE_OUT }));
	}
	slide.querySelectorAll<HTMLElement>('[data-count]').forEach(node => {
		const value = Number(node.dataset.count);
		const format = node.dataset.format as CountFormat;
		if (!Number.isFinite(value) || value === 0) { return; }
		running.push(animate(0, value, { duration: 1.7, delay: 0.3, ease: EASE_OUT, onUpdate: latest => { node.textContent = formatCount(latest, format); } }));
	});
	const radar = playFluencyRadar(slide, 0.9);
	if (radar) { running.push(radar); }
	const columns = Array.from(slide.querySelectorAll<HTMLElement>('[data-bar-y]'));
	if (columns.length > 0) {
		for (const column of columns) { column.style.transform = 'scaleY(0)'; }
		running.push(animate(columns, { scaleY: [0, 1] }, { duration: 0.9, delay: stagger(0.05, { startDelay: 0.35 }), ease: EASE_OUT }));
	}
	const bars = Array.from(slide.querySelectorAll<HTMLElement>('[data-bar]'));
	if (bars.length > 0) {
		for (const bar of bars) { bar.style.transform = 'scaleX(0)'; }
		running.push(animate(bars, { scaleX: [0, 1] }, { duration: 1, delay: stagger(0.08, { startDelay: 0.45 }), ease: EASE_OUT }));
	}
}

/** Fills the current progress segment over the slide's time and then moves on. */
function startProgress(): void {
	const fill = document.querySelector<HTMLElement>('.segment.is-current .segment-fill');
	if (!fill || reducedMotion || slides.length < 2) { return; }
	const started = transition;
	const last = slideIndex >= slides.length - 1;
	storyFinished = false;
	progress = animate(fill, { scaleX: [0, 1] }, {
		duration: slideSeconds(slides[slideIndex].id),
		ease: 'linear',
		onComplete: () => {
			if (started !== transition || !playing) { return; }
			if (!last) { goTo(slideIndex + 1); return; }
			// The last slide fills its segment like the others, then the story stops, like a player at its end.
			storyFinished = true;
			togglePlaying();
		},
	});
	if (!playing) { progress.pause(); }
}

function fillSlide(slide: HTMLElement, animated: boolean, direction: number): void {
	const period = currentPeriod();
	const spec = slides[slideIndex];
	if (!period || !spec) { return; }
	slide.className = `slide slide-${spec.id} hero-${spec.hero}`;
	setHtml(slide, spec.html);
	wireSlide(period);
	updateChrome();
	setAccent(spec.id);
	scene?.setMood(spec.id);
	viewState.patch({ slide: slideIndex, period: periodId });
	// The host keeps it too: the webview's own state is gone once the panel is closed.
	vscode.postMessage({ command: 'position', period: periodId, slide: slideIndex });
	if (animated) { animateIn(slide, direction); }
	startProgress();
}

function showSlide(withExit: boolean, direction = 1): void {
	const slide = document.getElementById('wrapped-slide');
	if (!slide) { return; }
	stopRunning();
	const id = ++transition;
	if (reducedMotion || !withExit) { fillSlide(slide, !reducedMotion, direction); return; }
	running.push(animate(slide, { opacity: [1, 0], x: [0, -36 * direction], filter: ['blur(0px)', 'blur(8px)'] }, {
		duration: 0.26,
		ease: 'easeIn',
		onComplete: () => { if (id === transition) { fillSlide(slide, true, direction); } },
	}));
}

function goTo(index: number): void {
	const target = Math.max(0, Math.min(slides.length - 1, index));
	if (target === slideIndex || slides.length === 0) { return; }
	const direction = target > slideIndex ? 1 : -1;
	slideIndex = target;
	showSlide(true, direction);
}

function togglePlaying(): void {
	playing = !playing;
	if (playing && storyFinished) { storyFinished = false; goTo(0); }
	const button = document.getElementById('wrapped-play');
	const label = localize(playing ? 'wrapped.nav.pause' : 'wrapped.nav.play');
	button?.setAttribute('aria-label', label);
	if (button) { button.title = label; }
	button?.querySelector('.codicon')?.setAttribute('class', `codicon codicon-${playing ? 'debug-pause' : 'play'}`);
	if (playing) { progress?.play(); } else { progress?.pause(); }
}

function selectPeriod(id: WrappedPeriodId): void {
	if (!data?.periods[id]) { return; }
	periodId = id;
	slideIndex = 0;
	viewState.patch({ period: id, slide: 0 });
	render();
}

/** The position this webview saved before it was hidden, when it had one. */
function savedPosition(): Position | undefined {
	const saved = viewState.restore();
	return saved.period ? { period: saved.period, slide: saved.slide } : undefined;
}

/**
 * Continues the story where the user left it, paused, instead of replaying it from the intro:
 * coming back to the panel should show the slide they were reading, not start the clock again.
 */
function resumeAt(position: Position | undefined): void {
	if (!position || !data?.periods[position.period] || data.periods[position.period].totals.tokens === 0) { return; }
	periodId = position.period;
	slideIndex = Math.max(0, position.slide);
	if (slideIndex > 0) { playing = false; }
}

function adoptData(next: WrappedData): void {
	data = next;
	if (!next.periods[periodId] || next.periods[periodId].totals.tokens === 0) { periodId = next.defaultPeriod; }
}

/** Opens "How this was counted" over the slide, pausing autoplay while it is read. */
function openCoverage(opener: HTMLElement | null): void {
	const period = currentPeriod();
	const root = document.querySelector<HTMLElement>('.wrapped');
	if (coverage || !data || !period || !root) { return; }
	const resume = playing;
	if (playing) { togglePlaying(); }
	const layer = el('div', 'coverage-layer');
	setHtml(layer, coverageHtml(data, period));
	root.append(layer);
	coverage = { layer, resume, opener };
	layer.querySelectorAll<HTMLElement>('[data-close-coverage]').forEach(target => target.addEventListener('click', closeCoverage));
	layer.querySelector('#wrapped-open-chart')?.addEventListener('click', () => { vscode.postMessage({ command: 'openChart' }); });
	layer.querySelector<HTMLElement>('#wrapped-coverage-close')?.focus();
}

function closeCoverage(): void {
	if (!coverage) { return; }
	const { layer, resume, opener } = coverage;
	coverage = undefined;
	layer.remove();
	if (resume && !playing) { togglePlaying(); }
	opener?.focus();
}

function onKeyDown(event: KeyboardEvent): void {
	if (coverage) {
		// The overlay is a dialog: Escape closes it, and the deck does not move behind it.
		if (event.key === 'Escape') { event.preventDefault(); closeCoverage(); }
		return;
	}
	const target = event.target as HTMLElement | null;
	if (target && ['SELECT', 'INPUT', 'TEXTAREA'].includes(target.tagName)) { return; }
	const step: Record<string, () => void> = {
		ArrowRight: () => goTo(slideIndex + 1),
		PageDown: () => goTo(slideIndex + 1),
		ArrowLeft: () => goTo(slideIndex - 1),
		PageUp: () => goTo(slideIndex - 1),
		Home: () => goTo(0),
		End: () => goTo(slides.length - 1),
		// The keyboard's media keys, where the system passes them on.
		MediaTrackNext: () => goTo(slideIndex + 1),
		MediaTrackPrevious: () => goTo(slideIndex - 1),
		MediaPlayPause: () => { if (!reducedMotion) { togglePlaying(); } },
	};
	// Space pauses and resumes, unless it is activating the button that has focus.
	if (event.key === ' ' && target?.tagName !== 'BUTTON' && !reducedMotion && slides.length > 1) { step[' '] = togglePlaying; }
	const action = step[event.key];
	if (!action) { return; }
	event.preventDefault();
	action();
}

function createScene(): void {
	try {
		scene = new WrappedScene(sceneCanvas(), reducedMotion);
	} catch {
		// No WebGL (remote desktop, a blocked GPU): the CSS backdrop carries the slides on its own.
		scene = undefined;
	}
}

registerMessageHandler<HostMessage>(message => {
	if (message.command === 'data') {
		loading = false;
		hasError = false;
		const first = !data;
		adoptData(message.data);
		shares = message.shares ?? shares;
		if (first) { resumeAt(message.resume ?? savedPosition()); }
	} else if (message.command === 'progress') {
		analysis = { done: message.done, total: message.total };
		// Only the count changes: no re-render, so the scene and the page stay put.
		const line = document.getElementById('wrapped-progress');
		if (line && loading) { line.textContent = analysisText(); }
		return;
	} else if (message.command === 'shares') {
		shares = message.shares;
	} else if (message.command === 'error') {
		loading = false;
		hasError = true;
	} else {
		return;
	}
	render();
});

function bootstrap(): void {
	if (data) {
		adoptData(data);
		resumeAt(savedPosition());
	}
	createScene();
	render();
	scene?.start();
	const root = document.getElementById('root');
	if (root && typeof ResizeObserver !== 'undefined') { new ResizeObserver(() => { scene?.resize(); }).observe(root); }
	document.addEventListener('visibilitychange', () => { if (document.hidden) { scene?.stop(); } else { scene?.start(); } });
	document.addEventListener('keydown', onKeyDown);
	onHorizontalSwipe(document, direction => { if (!coverage) { goTo(slideIndex + direction); } });
	window.addEventListener('unload', () => { scene?.dispose(); });
	if (!initial.data) { vscode.postMessage({ command: 'ready' }); }
}

bootstrap();
