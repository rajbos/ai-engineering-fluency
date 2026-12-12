// One slide of the Wrapped video as pictures: the slide's real markup and styles, drawn through an
// SVG image at a fixed size so the video looks the same at every panel size. The entrance is
// computed from the time asked for, not played, so frames never depend on how fast they are drawn.
import { setHtml } from '../shared/domUtils';
// The video draws slides outside the panel's document, so it must bring the logo sizes itself:
// without them an editor's SVG logo renders at its intrinsic size and covers the slide.
import editorLogoStyles from '../shared/editorLogos.css';
import { fluencyRadarStepper } from './fluencyRadar';
import { moodCssColors } from './scene';
import { formatCount, type CountFormat, type WrappedSlide } from './slides';

/** The layout size; the video is this scaled up, so text is large enough for a feed. */
export const LAYOUT_WIDTH = 1280;
export const LAYOUT_HEIGHT = 720;

const REVEAL_SECONDS = 0.8;
const COUNT_SECONDS = 1.6;
const BAR_SECONDS = 1;
const RADAR_START = 0.9;
const RADAR_SECONDS_PER_QUARTER = 0.9;

const VIDEO_STYLES = `
.wrapped { position: absolute; width: ${LAYOUT_WIDTH}px; height: ${LAYOUT_HEIGHT}px; background: none; }
.wrapped::before, .wrapped::after { display: none; }
.stage { padding-block: 56px 36px; overflow: hidden; }
`;

export function easeOut(progress: number): number {
	return 1 - (1 - Math.min(1, Math.max(0, progress))) ** 4;
}

/** Removes what makes no sense in a video (buttons) or cannot be drawn in an image (the icon font). */
function cleanMarkup(slide: HTMLElement): void {
	slide.querySelectorAll('button').forEach(button => (button.closest('[data-reveal]') ?? button).remove());
	slide.querySelectorAll('.codicon-arrow-right').forEach(arrow => {
		arrow.classList.remove('codicon', 'codicon-arrow-right');
		arrow.textContent = '→';
	});
}

export class SlidePicture {
	private readonly root: HTMLElement;
	private readonly reveals: HTMLElement[];
	private readonly counts: Array<{ node: HTMLElement; value: number; format: CountFormat }>;
	private readonly bars: HTMLElement[];
	private readonly columns: HTMLElement[];
	private readonly radar: ReturnType<typeof fluencyRadarStepper>;
	/** Seconds until nothing on the slide moves any more. */
	readonly settled: number;
	private still: HTMLImageElement | undefined;

	constructor(spec: WrappedSlide, styles: string) {
		const root = document.createElement('div');
		root.className = 'wrapped';
		const [a, b] = moodCssColors(spec.id);
		root.style.setProperty('--accent-a', a);
		root.style.setProperty('--accent-b', b);
		const style = document.createElement('style');
		style.textContent = `${editorLogoStyles}\n${styles}\n${VIDEO_STYLES}`;
		const stage = document.createElement('main');
		stage.className = 'stage';
		const slide = document.createElement('section');
		slide.className = `slide slide-${spec.id} hero-${spec.hero}`;
		setHtml(slide, spec.html);
		cleanMarkup(slide);
		stage.append(slide);
		root.append(style, stage);
		this.root = root;
		const all = (selector: string): HTMLElement[] => Array.from(slide.querySelectorAll<HTMLElement>(selector));
		this.reveals = all('[data-reveal]');
		this.bars = all('[data-bar]');
		this.columns = all('[data-bar-y]');
		this.counts = all('[data-count]').map(node => ({ node, value: Number(node.dataset.count), format: node.dataset.format as CountFormat }));
		this.radar = fluencyRadarStepper(slide);
		this.settled = Math.max(
			0.12 + this.reveals.length * 0.08 + REVEAL_SECONDS,
			this.counts.length > 0 ? 0.3 + COUNT_SECONDS : 0,
			0.45 + Math.max(this.bars.length, this.columns.length) * 0.08 + BAR_SECONDS,
			this.radar ? RADAR_START + this.radar.last * RADAR_SECONDS_PER_QUARTER : 0,
		);
	}

	private pose(seconds: number): void {
		this.reveals.forEach((node, index) => {
			const shown = easeOut((seconds - 0.12 - index * 0.08) / REVEAL_SECONDS);
			node.style.opacity = String(shown);
			node.style.transform = `translateY(${(26 * (1 - shown)).toFixed(2)}px)`;
		});
		for (const { node, value, format } of this.counts) {
			if (Number.isFinite(value)) { node.textContent = formatCount(value * easeOut((seconds - 0.3) / COUNT_SECONDS), format); }
		}
		this.bars.forEach((bar, index) => { bar.style.transform = `scaleX(${easeOut((seconds - 0.45 - index * 0.08) / BAR_SECONDS)})`; });
		this.columns.forEach((column, index) => { column.style.transform = `scaleY(${easeOut((seconds - 0.35 - index * 0.05) / BAR_SECONDS)})`; });
		this.radar?.show(Math.min(this.radar.last, Math.max(0, (seconds - RADAR_START) / RADAR_SECONDS_PER_QUARTER)));
	}

	/** The slide as it looks this many seconds after it came on screen. */
	async at(seconds: number): Promise<HTMLImageElement> {
		if (this.still) { return this.still; }
		this.pose(seconds);
		const markup = new XMLSerializer().serializeToString(this.root);
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LAYOUT_WIDTH}" height="${LAYOUT_HEIGHT}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`;
		const image = new Image();
		image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
		await image.decode();
		if (seconds >= this.settled) { this.still = image; }
		return image;
	}
}
