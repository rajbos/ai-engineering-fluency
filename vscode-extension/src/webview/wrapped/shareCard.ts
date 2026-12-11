// The Wrapped summary card: a fixed-size poster drawn on a 2D canvas, shown on the last slide
// and saved as a PNG. Drawn by hand rather than captured from the DOM so the saved image is the
// same at every panel size and never includes the 3D backdrop's frame timing.
import type { WrappedPeriodData } from '../../../../src/wrappedData';
import { formatCompact, formatNumber } from '../shared/formatUtils';
import { localize, localizeFormat } from '../shared/localization';
import { periodName, rankedModels } from './slides';

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;
const MARGIN = 84;
const FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", sans-serif';
const INK = '#ffffff';
const INK_SOFT = 'rgba(255, 255, 255, 0.72)';
const ACCENT_A = '#8b6bff';
const ACCENT_B = '#00e0a4';
const ACCENT_C = '#ff4fa3';

function font(weight: number, size: number): string {
	return `${weight} ${size}px ${FONT}`;
}

function drawBackdrop(ctx: CanvasRenderingContext2D): void {
	ctx.fillStyle = '#0b0918';
	ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
	const glows: Array<[number, number, number, string]> = [
		[160, 180, 720, 'rgba(139, 107, 255, 0.55)'],
		[980, 520, 640, 'rgba(255, 79, 163, 0.34)'],
		[300, 1240, 760, 'rgba(0, 224, 164, 0.36)'],
	];
	for (const [x, y, radius, color] of glows) {
		const glow = ctx.createRadialGradient(x, y, 0, x, y, radius);
		glow.addColorStop(0, color);
		glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
		ctx.fillStyle = glow;
		ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
	}
}

/** Draws text, shrinking the font until it fits `maxWidth`; returns nothing, mutates the canvas. */
export function fitText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth: number, weight: number, size: number): void {
	let fitted = size;
	ctx.font = font(weight, fitted);
	while (fitted > 24 && ctx.measureText(text).width > maxWidth) {
		fitted -= 4;
		ctx.font = font(weight, fitted);
	}
	ctx.fillText(text, x, y);
}

function drawLabel(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
	ctx.fillStyle = INK_SOFT;
	ctx.font = font(600, 26);
	ctx.fillText(text.toUpperCase(), x, y);
}

function drawStat(ctx: CanvasRenderingContext2D, value: string, label: string, x: number, y: number, width: number): void {
	ctx.fillStyle = INK;
	fitText(ctx, value, x, y, width, 800, 68);
	drawLabel(ctx, label, x, y + 44);
}

/** Weekly totals as bars along the bottom edge: the skyline, flattened. */
function drawWeeks(ctx: CanvasRenderingContext2D, dailyTokens: readonly number[], top: number, height: number): void {
	const weeks: number[] = [];
	for (let i = 0; i < dailyTokens.length; i += 7) {
		weeks.push(dailyTokens.slice(i, i + 7).reduce((sum, tokens) => sum + tokens, 0));
	}
	const max = Math.max(1, ...weeks);
	const slot = (CARD_WIDTH - MARGIN * 2) / Math.max(1, weeks.length);
	const gradient = ctx.createLinearGradient(0, top, 0, top + height);
	gradient.addColorStop(0, ACCENT_B);
	gradient.addColorStop(1, ACCENT_A);
	ctx.fillStyle = gradient;
	weeks.forEach((tokens, index) => {
		const barHeight = Math.max(4, Math.sqrt(tokens / max) * height);
		ctx.fillRect(MARGIN + index * slot, top + height - barHeight, Math.max(2, slot * 0.72), barHeight);
	});
}

function drawRanking(ctx: CanvasRenderingContext2D, title: string, names: readonly string[], x: number, y: number, width: number): void {
	drawLabel(ctx, title, x, y);
	ctx.fillStyle = INK;
	names.slice(0, 3).forEach((name, index) => {
		fitText(ctx, `${index + 1}  ${name}`, x, y + 52 + index * 50, width, 700, 36);
	});
}

/** Draws the summary card for a period onto `canvas`, resizing it to the card's fixed size. */
export function renderShareCard(canvas: HTMLCanvasElement, period: WrappedPeriodData): void {
	canvas.width = CARD_WIDTH;
	canvas.height = CARD_HEIGHT;
	const ctx = canvas.getContext('2d');
	if (!ctx) { return; }
	const inner = CARD_WIDTH - MARGIN * 2;
	const half = inner / 2 - 24;
	ctx.textBaseline = 'alphabetic';
	drawBackdrop(ctx);

	drawLabel(ctx, localize('wrapped.summary.card.title'), MARGIN, 128);
	ctx.fillStyle = INK;
	fitText(ctx, periodName(period), MARGIN, 220, inner, 800, 84);

	const tokenGradient = ctx.createLinearGradient(MARGIN, 0, MARGIN + inner, 0);
	tokenGradient.addColorStop(0, INK);
	tokenGradient.addColorStop(1, ACCENT_C);
	ctx.fillStyle = tokenGradient;
	fitText(ctx, formatCompact(period.totals.tokens), MARGIN, 440, inner, 900, 220);
	drawLabel(ctx, localize('wrapped.scale.unit'), MARGIN, 492);

	const columnB = MARGIN + inner / 2 + 24;
	drawStat(ctx, formatNumber(period.totals.sessions), localize('wrapped.scale.sessions'), MARGIN, 640, half);
	drawStat(ctx, formatNumber(period.totals.activeDays), localize('wrapped.scale.activeDays'), columnB, 640, half);
	drawStat(ctx, formatNumber(period.streak?.days ?? 0), localize('wrapped.skyline.streak'), MARGIN, 800, half);
	if (period.habits.analyzedSessions > 0) {
		drawStat(ctx, localize(`wrapped.archetype.${period.archetype.id}.name`), localize('wrapped.archetype.kicker'), columnB, 800, half);
	}

	drawRanking(ctx, localize('wrapped.models.kicker'), rankedModels(period).map(model => model.name), MARGIN, 920, half);
	drawRanking(ctx, localize('wrapped.tools.kicker'), period.habits.tools.map(tool => tool.name), columnB, 920, half);

	drawWeeks(ctx, period.dailyTokens, 1120, 130);
	ctx.fillStyle = INK_SOFT;
	ctx.font = font(600, 26);
	ctx.fillText(localizeFormat('wrapped.summary.card.footer', localize('wrapped.intro.kicker')), MARGIN, CARD_HEIGHT - 44);
}
