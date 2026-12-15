// Renders the Wrapped story to an MP4: slide by slide and frame by frame, over its own copy of the
// 3D scene, encoded with the browser's own video encoder. Nothing is recorded from the screen, so
// the panel's size and speed do not matter and nothing outside videoSlides() can end up in it.
// The PDF is the same story as stills: each shot as it stands once everything on it has arrived.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { writeMp4, type Mp4Sample } from './mp4';
import { WrappedScene, moodCssColors, type SceneMood } from './scene';
import logoUrl from '../../../assets/logo.png';
import { CARD_HEIGHT, CARD_WIDTH, fitText, renderShareCard } from './shareCard';
import { SlidePicture, easeOut } from './videoFrame';
import { SHOUTOUT_SECONDS, videoPeriod, videoShoutout, videoSlides, videoSlideSeconds } from './videoPlan';

const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
const EXIT_SECONDS = 0.3;
const GLOW_FADE_SECONDS = 1;
/** Frames waiting in the encoder before drawing pauses for it to catch up. */
const MAX_QUEUE = 4;

type CodecKind = 'avc' | 'vp9';

/** H.264 plays everywhere; VP9 is the fallback for machines without an H.264 encoder. */
const CODECS: ReadonlyArray<{ kind: CodecKind; codec: string }> = [
	{ kind: 'avc', codec: 'avc1.420028' },
	{ kind: 'vp9', codec: 'vp09.00.40.08' },
];

/** Scene time between two steps while it moves on to a page's slide: nothing in between is shown. */
const PAGE_SCENE_STEP_SECONDS = 0.25;
/** High enough that small text stays clean, at roughly a tenth of a PNG's size. */
const PAGE_JPEG_QUALITY = 0.92;

export class ExportCancelled extends Error {}

export interface ExportOptions {
	/** The Wrapped stylesheet, for the slides. */
	styles: string;
	onProgress: (fraction: number) => void;
	isCancelled: () => boolean;
}

interface Shot {
	mood: SceneMood;
	frames: number;
	/** Prepares the slide as it looks `seconds` after it came on screen; the result draws it. */
	prepare: (seconds: number) => Promise<(ctx: CanvasRenderingContext2D) => void>;
}

interface Stage {
	scene: WrappedScene;
	canvas: HTMLCanvasElement;
}

function buildShots(period: WrappedPeriodData, styles: string): Shot[] {
	return videoSlides(period).flatMap((spec): Shot[] => {
		const seconds = videoSlideSeconds(spec.id);
		if (spec.id === 'summary') {
			const card = document.createElement('canvas');
			renderShareCard(card, videoPeriod(period));
			// Where to get one of your own, just before the closing summary card.
			return [shoutoutShot(), { mood: spec.id, frames: Math.round(seconds * FPS), prepare: async at => ctx => drawCard(ctx, card, at) }];
		}
		const picture = new SlidePicture(spec, styles);
		return [{
			mood: spec.id,
			// A busy slide is never cut off before everything on it has arrived and can be read.
			frames: Math.round(Math.max(seconds, picture.settled + 1.6) * FPS),
			prepare: async at => {
				const image = await picture.at(at);
				return ctx => ctx.drawImage(image, 0, 0, WIDTH, HEIGHT);
			},
		}];
	});
}

/** The extension's logo with where to download it; the logo is bundled, so the canvas stays readable. */
function shoutoutShot(): Shot {
	const logo = new Image();
	logo.src = logoUrl;
	let loaded: Promise<HTMLImageElement | undefined> | undefined;
	return {
		mood: 'summary',
		frames: Math.round(SHOUTOUT_SECONDS * FPS),
		prepare: async at => {
			loaded ??= logo.decode().then(() => logo, () => undefined);
			const image = await loaded;
			return ctx => drawShoutout(ctx, image, at);
		},
	};
}

function drawShoutout(ctx: CanvasRenderingContext2D, logo: HTMLImageElement | undefined, seconds: number): void {
	const { title, line } = videoShoutout();
	const rise = (delay: number): number => easeOut((seconds - delay) / 0.8);
	ctx.save();
	ctx.textAlign = 'center';
	ctx.textBaseline = 'alphabetic';
	const logoShown = rise(0.1);
	if (logo) {
		const height = 460;
		const width = height * (logo.naturalWidth / logo.naturalHeight);
		ctx.globalAlpha = logoShown;
		ctx.drawImage(logo, (WIDTH - width) / 2, 150 + 30 * (1 - logoShown), width, height);
	}
	ctx.fillStyle = '#ffffff';
	ctx.globalAlpha = rise(0.35);
	fitText(ctx, title, WIDTH / 2, 760 + 26 * (1 - rise(0.35)), WIDTH - 240, 800, 92);
	ctx.fillStyle = 'rgba(255, 255, 255, 0.8)';
	ctx.globalAlpha = rise(0.55);
	fitText(ctx, line, WIDTH / 2, 850 + 26 * (1 - rise(0.55)), WIDTH - 240, 600, 48);
	ctx.restore();
}

function drawCard(ctx: CanvasRenderingContext2D, card: HTMLCanvasElement, seconds: number): void {
	const shown = easeOut(seconds / 0.9);
	const height = 920;
	const width = height * (CARD_WIDTH / CARD_HEIGHT);
	ctx.save();
	ctx.globalAlpha *= shown;
	ctx.translate((WIDTH - width) / 2, (HEIGHT - height) / 2 + 16 + 40 * (1 - shown));
	ctx.beginPath();
	ctx.roundRect(0, 0, width, height, 32);
	ctx.clip();
	ctx.drawImage(card, 0, 0, width, height);
	ctx.restore();
}

function drawGlows(ctx: CanvasRenderingContext2D, mood: SceneMood, alpha: number): void {
	const [a, b] = moodCssColors(mood);
	const glows: Array<[number, number, string]> = [[WIDTH * 0.15, HEIGHT * 0.05, a], [WIDTH * 0.86, HEIGHT, b]];
	ctx.globalAlpha = alpha * 0.42;
	for (const [x, y, color] of glows) {
		const glow = ctx.createRadialGradient(x, y, 0, x, y, WIDTH * 0.5);
		glow.addColorStop(0, color);
		glow.addColorStop(1, `${color}00`);
		ctx.fillStyle = glow;
		ctx.fillRect(0, 0, WIDTH, HEIGHT);
	}
	ctx.globalAlpha = 1;
}

/** The progress segments along the top, as in the panel. */
function drawSegments(ctx: CanvasRenderingContext2D, count: number, position: number): void {
	const margin = 48;
	const gap = 10;
	const width = (WIDTH - margin * 2 - gap * (count - 1)) / count;
	for (let index = 0; index < count; index++) {
		const x = margin + index * (width + gap);
		ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
		ctx.fillRect(x, 30, width, 6);
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(x, 30, width * Math.min(1, Math.max(0, position - index)), 6);
	}
}

function createStage(period: WrappedPeriodData): Stage | undefined {
	const canvas = document.createElement('canvas');
	try {
		const scene = new WrappedScene(canvas, false, { width: WIDTH, height: HEIGHT });
		scene.setData(period);
		return { scene, canvas };
	} catch {
		// No WebGL: the glows carry the video, as they do the panel.
		return undefined;
	}
}

function createFrameCanvas(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
	const canvas = document.createElement('canvas');
	canvas.width = WIDTH;
	canvas.height = HEIGHT;
	// In main memory, where the encoders read the frames.
	const ctx = canvas.getContext('2d', { willReadFrequently: true });
	if (!ctx) { throw new Error('No 2D canvas'); }
	return { canvas, ctx };
}

function drawBackground(ctx: CanvasRenderingContext2D): void {
	ctx.globalAlpha = 1;
	ctx.fillStyle = '#07060f';
	ctx.fillRect(0, 0, WIDTH, HEIGHT);
}

/** Draws one frame: backdrop, scene, slide, progress segments. */
function drawFrame(ctx: CanvasRenderingContext2D, stage: Stage | undefined, shots: readonly Shot[], index: number, i: number, drawSlide: (ctx: CanvasRenderingContext2D) => void): void {
	const { mood, frames } = shots[index];
	drawBackground(ctx);
	const mix = index === 0 ? 1 : Math.min(1, i / FPS / GLOW_FADE_SECONDS);
	if (mix < 1) { drawGlows(ctx, shots[index - 1].mood, 1 - mix); }
	drawGlows(ctx, mood, mix);
	if (stage) {
		stage.scene.step(1 / FPS);
		ctx.drawImage(stage.canvas, 0, 0, WIDTH, HEIGHT);
	}
	// Every slide but the last leaves before the next one comes in.
	const leaving = index < shots.length - 1 ? Math.max(0, 1 - (frames - i) / FPS / EXIT_SECONDS) : 0;
	ctx.save();
	ctx.globalAlpha = 1 - leaving;
	ctx.translate(-54 * leaving, 0);
	drawSlide(ctx);
	ctx.restore();
	drawSegments(ctx, shots.length, index + (i + 1) / frames);
}

/** Draws every frame in order, handing each to `emit`. */
async function drawStory(period: WrappedPeriodData, options: ExportOptions, emit: (canvas: HTMLCanvasElement, frame: number) => Promise<void>): Promise<void> {
	const { canvas, ctx } = createFrameCanvas();
	const shots = buildShots(period, options.styles);
	const total = shots.reduce((sum, shot) => sum + shot.frames, 0);
	const stage = createStage(videoPeriod(period));
	let frame = 0;
	try {
		for (const [index, shot] of shots.entries()) {
			stage?.scene.setMood(shot.mood);
			for (let i = 0; i < shot.frames; i++, frame++) {
				if (options.isCancelled()) { throw new ExportCancelled(); }
				// The slide loads asynchronously, so it comes first: the WebGL canvas can only be copied
				// in the same task it was drawn in.
				const drawSlide = await shot.prepare(i / FPS);
				drawFrame(ctx, stage, shots, index, i, drawSlide);
				await emit(canvas, frame);
				options.onProgress(frame / total);
			}
		}
	} finally {
		stage?.scene.dispose();
	}
}

/**
 * The story of a period as one JPEG per shot of the video, for a PDF. Each page is its shot at the
 * end of its time on screen, so it is complete; the progress segments are left out, because a
 * document viewer counts the pages itself. Throws {@link ExportCancelled}.
 */
export async function renderPages(period: WrappedPeriodData, options: ExportOptions): Promise<ArrayBuffer[]> {
	const { canvas, ctx } = createFrameCanvas();
	const shots = buildShots(period, options.styles);
	const stage = createStage(videoPeriod(period));
	const pages: ArrayBuffer[] = [];
	try {
		for (const [index, { mood, frames, prepare }] of shots.entries()) {
			if (options.isCancelled()) { throw new ExportCancelled(); }
			const seconds = frames / FPS;
			// As in drawStory: the slide first, then the scene and its copy in one task.
			const drawSlide = await prepare(seconds);
			drawBackground(ctx);
			drawGlows(ctx, mood, 1);
			if (stage) {
				stage.scene.setMood(mood);
				for (let at = 0; at < seconds; at += PAGE_SCENE_STEP_SECONDS) { stage.scene.step(PAGE_SCENE_STEP_SECONDS); }
				ctx.drawImage(stage.canvas, 0, 0, WIDTH, HEIGHT);
			}
			drawSlide(ctx);
			pages.push(await toJpeg(canvas));
			options.onProgress((index + 1) / shots.length);
		}
	} finally {
		stage?.scene.dispose();
	}
	return pages;
}

async function toJpeg(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
	const blob = await new Promise<Blob | null>(resolve => { canvas.toBlob(resolve, 'image/jpeg', PAGE_JPEG_QUALITY); });
	if (!blob) { throw new Error('Could not encode a page'); }
	return blob.arrayBuffer();
}

function toBytes(source: AllowSharedBufferSource): Uint8Array {
	return ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice() : new Uint8Array(source).slice();
}

async function encode(kind: CodecKind, config: VideoEncoderConfig, period: WrappedPeriodData, options: ExportOptions): Promise<Uint8Array<ArrayBuffer>> {
	const samples: Mp4Sample[] = [];
	let description: Uint8Array | undefined;
	const failures: Error[] = [];
	const encoder = new VideoEncoder({
		output: (chunk, metadata) => {
			const data = new Uint8Array(chunk.byteLength);
			chunk.copyTo(data);
			samples.push({ data, key: chunk.type === 'key' });
			const source = metadata?.decoderConfig?.description;
			if (source) { description = toBytes(source); }
		},
		error: error => { failures.push(error); },
	});
	try {
		encoder.configure(config);
		await drawStory(period, options, async (canvas, frame) => {
			while (encoder.encodeQueueSize > MAX_QUEUE && failures.length === 0) { await new Promise(resolve => setTimeout(resolve, 2)); }
			if (failures.length > 0) { throw failures[0]; }
			const picture = new VideoFrame(canvas, { timestamp: Math.round((frame * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
			encoder.encode(picture, { keyFrame: frame % (FPS * 2) === 0 });
			picture.close();
		});
		await encoder.flush();
		if (failures.length > 0) { throw failures[0]; }
		return writeMp4({ codec: kind, width: WIDTH, height: HEIGHT, fps: FPS, description, samples });
	} finally {
		if (encoder.state !== 'closed') { encoder.close(); }
	}
}

/** The story of a period as an MP4 file. Throws {@link ExportCancelled}, or an error when this machine cannot encode one. */
export async function renderVideo(period: WrappedPeriodData, options: ExportOptions): Promise<Uint8Array<ArrayBuffer>> {
	let lastError = new Error('No video encoder available');
	if (typeof VideoEncoder === 'undefined') { throw lastError; }
	for (const { kind, codec } of CODECS) {
		// Not the graphics card's encoder: it left flickering corrupted blocks in some frames.
		const config: VideoEncoderConfig = { codec, width: WIDTH, height: HEIGHT, bitrate: 8_000_000, framerate: FPS, hardwareAcceleration: 'prefer-software', ...(kind === 'avc' ? { avc: { format: 'avc' as const } } : {}) };
		const support = await VideoEncoder.isConfigSupported(config).catch(() => undefined);
		if (!support?.supported) { continue; }
		try {
			return await encode(kind, config, period, options);
		} catch (error) {
			// An encoder can accept a configuration and still fail on it: then try the next codec.
			if (error instanceof ExportCancelled) { throw error; }
			lastError = error instanceof Error ? error : new Error(String(error));
		}
	}
	throw lastError;
}
