import { Hono, type Context } from 'hono';
import { clientIp } from '../auth.js';
import {
	PUBLIC_CACHE_MAX_AGE_SECONDS, PUBLIC_GLOBAL_RATE_MAX, PUBLIC_IP_RATE_MAX, PUBLIC_RATE_WINDOW_MS, AUTH_MAP_MAX_ENTRIES, wrappedSharingEnabled,
} from '../config.js';
import { RequestThrottle } from '../requestThrottle.js';
import { htmlSecurityHeaders, cspNonce } from '../securityHeaders.js';
import { WRAPPED_FLUENCY_CATEGORIES, type WrappedSharePayload, type WrappedShareRanked } from '../validation/wrappedShareSchema.js';
import { SHARE_ID_RE, getPublicWrappedShare, getWrappedShareImage, type PublicShare } from '../wrappedShares.js';

/**
 * The anonymous Wrapped pages: `GET /w/:id` (a short animated story) and `GET /w/:id/card.png`
 * (the summary image, also the link preview).
 *
 * These are the only routes that serve member data without signing in, so they are kept narrow:
 * - off unless the operator sets `WRAPPED_SHARING_ENABLED=true`, and then they answer only for
 *   shares a signed-in member explicitly published;
 * - they render the validated public projection (validation/wrappedShareSchema.ts) and nothing
 *   else: no owner, login, avatar or upload data is read on this path;
 * - every request passes a per-address and a shared rate limit before any lookup, ids are
 *   shape-checked before the database is touched, and responses are cacheable so a proxy or
 *   CDN in front of the server can absorb repeat views.
 */
export const wrappedSharePublic = new Hono();

/** Exported so tests can reset the windows between cases. */
export const publicThrottle = new RequestThrottle({
	perClientMax: PUBLIC_IP_RATE_MAX,
	globalMax: PUBLIC_GLOBAL_RATE_MAX,
	windowMs: PUBLIC_RATE_WINDOW_MS,
	maxClients: AUTH_MAP_MAX_ENTRIES,
});

const NOT_FOUND = 'Not found';

/**
 * A 404 says nothing cacheable: without this header a CDN may keep it heuristically, and a share
 * published (or sharing enabled) afterwards would stay hidden behind the stored 404.
 */
function notFound(c: Context): Response {
	c.header('Cache-Control', 'no-store');
	return c.text(NOT_FOUND, 404);
}

wrappedSharePublic.use('*', async (c, next) => {
	// A disabled server answers exactly like an unknown link.
	if (!wrappedSharingEnabled()) { return notFound(c); }
	const verdict = publicThrottle.check(clientIp(c));
	if (!verdict.allowed) {
		c.header('Retry-After', String(verdict.retryAfterSeconds));
		c.header('Cache-Control', 'no-store');
		return verdict.reason === 'client' ? c.text('Too many requests', 429) : c.text('Busy, try again shortly', 503);
	}
	await next();
});
wrappedSharePublic.use('*', htmlSecurityHeaders());

const ARCHETYPE_NAMES: Record<NonNullable<WrappedSharePayload['archetype']>, string> = {
	delegator: 'The Delegator',
	terminalNative: 'The Terminal Native',
	toolsmith: 'The Toolsmith',
	contextCurator: 'The Context Curator',
	conversationalist: 'The Conversationalist',
	pairProgrammer: 'The Pair Programmer',
};
const CHRONOTYPE_NAMES: Record<NonNullable<WrappedSharePayload['chronotype']>, string> = {
	earlyBird: 'Early bird',
	daytime: 'Daylight builder',
	evening: 'Evening shipper',
	nightOwl: 'Night owl',
};
const CATEGORY_NAMES: Record<typeof WRAPPED_FLUENCY_CATEGORIES[number], string> = {
	promptEngineering: 'Prompt engineering',
	contextEngineering: 'Context engineering',
	agentic: 'Agentic',
	toolUsage: 'Tool usage',
	customization: 'Customization',
	workflowIntegration: 'Workflow integration',
};

function escapeHtml(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function compact(value: number): string {
	const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
	for (const [size, suffix] of units) {
		if (value >= size) { return `${(value / size).toFixed(value >= size * 100 ? 0 : 1)}${suffix}`; }
	}
	return String(Math.round(value));
}

const whole = (value: number): string => Math.round(value).toLocaleString('en-US');

function periodTitle(period: WrappedSharePayload['period']): string {
	if (period.id === 'year') { return `${period.year}, wrapped`; }
	return period.id === 'last90' ? 'The last 90 days, wrapped' : 'The last 30 days, wrapped';
}

function hourLabel(hour: number): string {
	return `${hour % 12 === 0 ? 12 : hour % 12} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** Milliseconds each kind of card stays up when the story plays itself: more content, more time. */
const CARD_MS = { cover: 7000, stats: 9000, ranking: 11000, style: 8000, fluency: 14000, poster: 9000 } as const;

/** Children of a card rise in one after another; `--i` is the position in that order. */
function rise(index: number, html: string, tag = 'p', className = ''): string {
	return `<${tag} class="rise${className ? ` ${className}` : ''}" style="--i:${index}">${html}</${tag}>`;
}

function ranking(title: string, items: readonly WrappedShareRanked[]): string {
	const top = items[0]?.share ?? 0;
	const rows = items.map((item, index) => {
		const width = top > 0 ? Math.max(6, Math.round((item.share / top) * 100)) : 0;
		return `<li class="rise" style="--i:${index + 2}"><span class="rank-name">${escapeHtml(item.name)}</span>`
			+ `<span class="rank-value">${Math.round(item.share * 100)}%</span>`
			+ `<span class="bar"><span class="bar-fill" style="width:${width}%"></span></span></li>`;
	}).join('');
	return `<section class="card" data-ms="${CARD_MS.ranking}">${rise(0, escapeHtml(title), 'p', 'kicker')}${rise(1, escapeHtml(items[0].name), 'h2')}<ol class="rank">${rows}</ol></section>`;
}

const RADAR_SIZE = 300;
const RADAR_RADIUS = 96;

function radarPoint(axis: number, stage: number): string {
	const angle = -Math.PI / 2 + (axis * Math.PI * 2) / WRAPPED_FLUENCY_CATEGORIES.length;
	const distance = (stage / 4) * RADAR_RADIUS;
	return `${(RADAR_SIZE / 2 + Math.cos(angle) * distance).toFixed(1)},${(RADAR_SIZE / 2 + Math.sin(angle) * distance).toFixed(1)}`;
}

const radarPolygon = (stages: readonly number[]): string => stages.map((stage, axis) => radarPoint(axis, stage)).join(' ');

function fluencyCard(fluency: NonNullable<WrappedSharePayload['fluency']>): string {
	const first = fluency.quarters[0];
	const last = fluency.quarters[fluency.quarters.length - 1];
	const rings = [1, 2, 3, 4].map(stage => `<polygon class="ring" points="${radarPolygon(WRAPPED_FLUENCY_CATEGORIES.map(() => stage))}"></polygon>`).join('');
	const labels = WRAPPED_FLUENCY_CATEGORIES.map((category, axis) => {
		const [x, y] = radarPoint(axis, 4.8).split(',').map(Number);
		const anchor = Math.abs(x - RADAR_SIZE / 2) < 1 ? 'middle' : x > RADAR_SIZE / 2 ? 'start' : 'end';
		return `<text class="axis-label${fluency.growth?.category === category ? ' grew' : ''}" x="${x}" y="${y + 4}" text-anchor="${anchor}">${escapeHtml(CATEGORY_NAMES[category])}</text>`;
	}).join('');
	const ghost = fluency.quarters.length > 1 ? `<polygon class="ghost" points="${radarPolygon(first.stages)}"></polygon>` : '';
	const frames = escapeHtml(JSON.stringify(fluency.quarters.map(quarter => quarter.stages)));
	const headline = fluency.growth
		? `Biggest growth: ${CATEGORY_NAMES[fluency.growth.category]}`
		: `Fluency: Stage ${last.overall}`;
	const detail = fluency.growth
		? `From Stage ${fluency.growth.from} to Stage ${fluency.growth.to} between Q${first.quarter} and Q${last.quarter}.`
		: fluency.quarters.length > 1 ? `Holding steady from Q${first.quarter} to Q${last.quarter}.` : `At the end of Q${last.quarter}.`;
	const chips = fluency.quarters.map((quarter, index) => `<li class="chip${index === fluency.quarters.length - 1 ? ' is-active' : ''}">Q${quarter.quarter} · Stage ${quarter.overall}</li>`).join('');
	return `<section class="card" data-radar data-ms="${CARD_MS.fluency}">${rise(0, 'Fluency over time', 'p', 'kicker')}${rise(1, escapeHtml(headline), 'h2')}${rise(2, escapeHtml(detail))}`
		+ `<svg class="radar rise" style="--i:3" viewBox="-80 -6 ${RADAR_SIZE + 160} ${RADAR_SIZE + 12}" role="img" aria-label="Fluency stage per category, quarter by quarter">`
		+ `${rings}${labels}${ghost}<polygon class="shape" data-frames="${frames}" points="${radarPolygon(last.stages)}"></polygon></svg>`
		+ `<ol class="chips rise" style="--i:4">${chips}</ol></section>`;
}

function weeksSvg(weeks: readonly number[]): string {
	if (weeks.length === 0) { return ''; }
	const max = Math.max(1, ...weeks);
	const slot = 600 / weeks.length;
	const bars = weeks.map((tokens, index) => {
		const height = Math.max(2, Math.sqrt(tokens / max) * 90);
		return `<rect x="${(index * slot).toFixed(1)}" y="${(100 - height).toFixed(1)}" width="${Math.max(1, slot * 0.72).toFixed(1)}" height="${height.toFixed(1)}" rx="1.5"></rect>`;
	}).join('');
	return `<svg class="weeks rise" style="--i:4" viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label="Tokens per week">${bars}</svg>`;
}

function cards(id: string, share: PublicShare): string[] {
	const { payload } = share;
	const { totals } = payload;
	const list = [
		`<section class="card" data-ms="${CARD_MS.cover}">${rise(0, 'AI Engineering Fluency', 'p', 'kicker')}${rise(1, escapeHtml(periodTitle(payload.period)), 'h1')}`
			+ `${rise(2, escapeHtml(compact(totals.tokens)), 'p', 'mega')}${rise(3, 'tokens moved with AI')}${weeksSvg(payload.weeklyTokens)}</section>`,
		`<section class="card" data-ms="${CARD_MS.stats}">${rise(0, 'The scale of it', 'p', 'kicker')}<div class="stats">`
			+ `${rise(1, `<b>${whole(totals.sessions)}</b><span>sessions</span>`, 'div', 'stat')}`
			+ `${rise(2, `<b>${whole(totals.interactions)}</b><span>prompts</span>`, 'div', 'stat')}`
			+ `${rise(3, `<b>${whole(totals.activeDays)}</b><span>active days</span>`, 'div', 'stat')}`
			+ `${rise(4, `<b>${whole(totals.streakDays)}</b><span>day streak, the longest</span>`, 'div', 'stat')}</div></section>`,
	];
	if (payload.models.length > 0) { list.push(ranking('Top models', payload.models)); }
	if (payload.tools.length > 0) { list.push(ranking('Top tools', payload.tools)); }
	if (payload.archetype || payload.chronotype) {
		const rhythm = payload.chronotype
			? `${CHRONOTYPE_NAMES[payload.chronotype]}${payload.peakHour >= 0 ? `, busiest around ${hourLabel(payload.peakHour)}` : ''}`
			: '';
		list.push(`<section class="card" data-ms="${CARD_MS.style}">${rise(0, 'Style', 'p', 'kicker')}`
			+ (payload.archetype ? rise(1, escapeHtml(ARCHETYPE_NAMES[payload.archetype]), 'h2', 'accent') : '')
			+ (rhythm ? rise(2, escapeHtml(rhythm)) : '') + `</section>`);
	}
	if (payload.fluency) { list.push(fluencyCard(payload.fluency)); }
	if (share.hasImage) {
		list.push(`<section class="card" data-ms="${CARD_MS.poster}">${rise(0, "That's a wrap", 'p', 'kicker')}`
			+ `<img class="poster rise" style="--i:1" src="/w/${id}/card.png" alt="Summary card for ${escapeHtml(periodTitle(payload.period))}" width="1080" height="1350" loading="lazy">`
			+ `${rise(2, 'Made with AI Engineering Fluency, from local session logs.', 'p', 'fine')}</section>`);
	}
	return list;
}

const STYLE = `
:root{color-scheme:dark;--ink:#f6f5ff;--soft:#b8b6d6;--faint:rgb(255 255 255 / 16%);--a:#8b6bff;--b:#00e0a4}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:radial-gradient(120% 90% at 15% 10%,#2a1e63 0%,transparent 60%),radial-gradient(110% 90% at 90% 90%,#063f4a 0%,transparent 60%),#0a0a17}
.deck{max-width:760px;margin:0 auto;padding:56px 24px 96px}
.card{margin:0 0 72px}
.kicker{margin:0 0 14px;color:var(--b);font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}
h1,h2{margin:0 0 12px;font-size:clamp(34px,7vw,60px);line-height:1.05;letter-spacing:-.02em}
.accent{background:linear-gradient(90deg,var(--a),var(--b));-webkit-background-clip:text;background-clip:text;color:transparent;padding-block:.08em .22em;margin-block:-.08em -.22em}
p{margin:0 0 10px;color:var(--soft);font-size:18px}
.mega{margin:8px 0 0;color:var(--ink);font-size:clamp(84px,22vw,190px);font-weight:900;line-height:.95;letter-spacing:-.04em}
.fine{font-size:13px}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px}
.stat b{display:block;font-size:clamp(40px,9vw,72px);line-height:1}
.stat span{color:var(--soft);font-size:15px}
.rank{margin:22px 0 0;padding:0;list-style:none}
.rank li{display:grid;grid-template-columns:1fr auto;gap:4px 12px;margin:0 0 16px;font-size:20px;font-weight:600}
.rank-value{color:var(--soft)}
.bar{grid-column:1 / -1;height:8px;border-radius:99px;background:var(--faint);overflow:hidden}
.bar-fill{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,var(--a),var(--b));transform-origin:left}
.weeks{display:block;width:100%;height:110px;margin-top:26px;fill:var(--a)}
.radar{display:block;width:100%;max-width:520px;margin:10px auto 0;overflow:visible}
.ring{fill:none;stroke:var(--faint)}
.ghost{fill:none;stroke:var(--soft);stroke-dasharray:5 5}
.shape{fill:rgb(0 224 164 / 28%);stroke:var(--b);stroke-width:3;stroke-linejoin:round}
.axis-label{fill:var(--soft);font-size:12px;font-weight:600}
.axis-label.grew{fill:var(--b)}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0 0;padding:0;list-style:none}
.chip{padding:6px 12px;border:1px solid var(--faint);border-radius:99px;font-size:14px;font-weight:600}
.chip.is-active{border-color:var(--b)}
.poster{display:block;width:auto;max-width:100%;height:auto;max-height:64vh;border-radius:18px;box-shadow:0 24px 60px rgb(0 0 0 / 55%)}
.controls{display:none}
html.play body{overflow:hidden;touch-action:pan-y;overscroll-behavior-x:none}
html.play .deck{position:relative;height:100vh;max-width:820px;padding:0 28px}
html.play .card{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;margin:0;padding:72px 28px;opacity:0;visibility:hidden;transition:opacity .35s ease,visibility 0s linear .35s}
html.play .card.is-active{opacity:1;visibility:visible;transition:opacity .35s ease}
html.play .card .rise{opacity:0}
html.play .card.is-active .rise{animation:rise .8s cubic-bezier(.22,1,.36,1) both;animation-delay:calc(var(--i) * 90ms + 120ms)}
html.play .card.is-active .bar-fill{animation:grow 1s cubic-bezier(.22,1,.36,1) both;animation-delay:calc(var(--i,0) * 90ms + 420ms)}
html.play .controls{position:fixed;z-index:2;left:0;right:0;top:0;display:flex;gap:6px;padding:4px 16px}
.dot{flex:1;box-sizing:content-box;height:4px;padding:0;border:0;border-block:10px solid transparent;border-radius:99px;background:var(--faint) padding-box;cursor:pointer;overflow:hidden}
.dot::after{content:"";display:block;height:100%;background:var(--ink);transform:scaleX(0);transform-origin:left}
.dot.is-done::after{transform:scaleX(1)}
.dot.is-current::after{animation:fill var(--slide-ms,6000ms) linear forwards}
html.paused .dot.is-current::after{animation-play-state:paused}
.dot:focus-visible,.pause:focus-visible{outline:2px solid var(--ink);outline-offset:3px}
.pause{position:fixed;z-index:2;right:16px;bottom:16px;padding:8px 14px;border:1px solid var(--faint);border-radius:99px;background:rgb(255 255 255 / 8%);color:var(--ink);font:inherit;font-size:13px;cursor:pointer}
html:not(.play) .pause{display:none}
@keyframes rise{from{opacity:0;transform:translateY(24px);filter:blur(8px)}to{opacity:1;transform:none;filter:none}}
@keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes fill{to{transform:scaleX(1)}}
`;

/** Plays the cards as a story. Without it (no script, reduced motion) the cards stay a plain scrolling page. */
const SCRIPT = `(() => {
	if (matchMedia('(prefers-reduced-motion: reduce)').matches) { return; }
	const cards = Array.from(document.querySelectorAll('.card'));
	const dots = Array.from(document.querySelectorAll('.dot'));
	const pause = document.querySelector('.pause');
	if (cards.length < 2) { return; }
	const DEFAULT_MS = 8000;
	const root = document.documentElement;
	const slideMs = (card) => Number(card.dataset.ms) || DEFAULT_MS;
	root.classList.add('play');
	let index = 0, timer = 0, remaining = DEFAULT_MS, startedAt = 0, paused = false, frame = 0;
	const points = (stages) => stages.map((stage, axis) => {
		const angle = -Math.PI / 2 + axis * Math.PI * 2 / stages.length;
		const distance = stage / 4 * ${RADAR_RADIUS};
		return (${RADAR_SIZE / 2} + Math.cos(angle) * distance).toFixed(1) + ',' + (${RADAR_SIZE / 2} + Math.sin(angle) * distance).toFixed(1);
	}).join(' ');
	const playRadar = (card) => {
		cancelAnimationFrame(frame);
		const shape = card.querySelector('.shape');
		if (!shape) { return; }
		let frames = [];
		try { frames = JSON.parse(shape.getAttribute('data-frames') || '[]'); } catch { return; }
		if (frames.length < 2) { return; }
		const chips = Array.from(card.querySelectorAll('.chip'));
		const duration = 1300 * (frames.length - 1), begin = performance.now() + 900;
		const step = (now) => {
			const position = Math.min(1, Math.max(0, (now - begin) / duration)) * (frames.length - 1);
			const from = Math.min(frames.length - 1, Math.floor(position)), to = Math.min(frames.length - 1, from + 1);
			shape.setAttribute('points', points(frames[from].map((stage, axis) => stage + (frames[to][axis] - stage) * (position - from))));
			chips.forEach((chip, at) => chip.classList.toggle('is-active', at === Math.round(position)));
			if (position < frames.length - 1) { frame = requestAnimationFrame(step); }
		};
		frame = requestAnimationFrame(step);
	};
	const schedule = () => {
		clearTimeout(timer);
		if (paused || index >= cards.length - 1) { return; }
		startedAt = performance.now();
		timer = setTimeout(() => show(index + 1), remaining);
	};
	const show = (next) => {
		index = Math.max(0, Math.min(cards.length - 1, next));
		cards.forEach((card, at) => card.classList.toggle('is-active', at === index));
		dots.forEach((dot, at) => { dot.classList.toggle('is-done', at < index); dot.classList.toggle('is-current', at === index); dot.setAttribute('aria-current', at === index ? 'step' : 'false'); });
		playRadar(cards[index]);
		remaining = slideMs(cards[index]);
		root.style.setProperty('--slide-ms', remaining + 'ms');
		schedule();
	};
	dots.forEach((dot, at) => dot.addEventListener('click', () => show(at)));
	pause.addEventListener('click', () => {
		paused = !paused;
		if (paused) { remaining = Math.max(0, remaining - (performance.now() - startedAt)); clearTimeout(timer); }
		root.classList.toggle('paused', paused);
		pause.textContent = paused ? 'Play' : 'Pause';
		schedule();
	});
	const keys = {
		ArrowRight: () => show(index + 1), PageDown: () => show(index + 1), MediaTrackNext: () => show(index + 1),
		ArrowLeft: () => show(index - 1), PageUp: () => show(index - 1), MediaTrackPrevious: () => show(index - 1),
		Home: () => show(0), End: () => show(cards.length - 1), MediaPlayPause: () => pause.click(),
	};
	document.addEventListener('keydown', (event) => {
		const action = event.key === ' ' && event.target.tagName !== 'BUTTON' ? () => pause.click() : keys[event.key];
		if (!action) { return; }
		event.preventDefault();
		action();
	});
	let touch = null;
	document.addEventListener('touchstart', (event) => {
		touch = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY, at: Date.now() } : null;
	}, { passive: true });
	document.addEventListener('touchcancel', () => { touch = null; }, { passive: true });
	document.addEventListener('touchend', (event) => {
		const end = event.changedTouches[0];
		if (!touch || !end) { return; }
		const dx = end.clientX - touch.x, dy = end.clientY - touch.y, quick = Date.now() - touch.at <= 800;
		touch = null;
		if (quick && Math.abs(dx) >= 48 && Math.abs(dx) >= Math.abs(dy) * 1.5) { show(index + (dx < 0 ? 1 : -1)); }
	}, { passive: true });
	show(0);
})();`;

const BASE_URL = (): string => (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

/** The full page for one published share. */
export function renderWrappedSharePage(id: string, share: PublicShare, nonce: string): string {
	const { payload } = share;
	const title = `${periodTitle(payload.period)}: ${compact(payload.totals.tokens)} tokens with AI`;
	const description = [
		`${whole(payload.totals.sessions)} sessions on ${whole(payload.totals.activeDays)} active days.`,
		payload.models[0] ? `Top model: ${payload.models[0].name}.` : '',
		payload.archetype ? `Style: ${ARCHETYPE_NAMES[payload.archetype]}.` : '',
	].filter(Boolean).join(' ');
	const list = cards(id, share);
	const dots = list.map((_, index) => `<button type="button" class="dot" aria-label="Card ${index + 1} of ${list.length}"></button>`).join('');
	const image = share.hasImage
		? `<meta property="og:image" content="${BASE_URL()}/w/${id}/card.png"><meta property="og:image:type" content="image/png"><meta name="twitter:card" content="summary_large_image">`
		: '<meta name="twitter:card" content="summary">';
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${BASE_URL()}/w/${id}">
${image}
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<nav class="controls" aria-label="Cards">${dots}</nav>
<main class="deck" id="wrapped-deck">${list.join('')}</main>
<button type="button" class="pause">Pause</button>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}

/** Answers 304 when the client already holds this version; otherwise sets the caching headers. */
function notModified(c: Context, share: PublicShare, variant: string): boolean {
	const etag = `"${variant}-${Buffer.from(share.updatedAt).toString('base64url')}"`;
	c.header('ETag', etag);
	c.header('Cache-Control', `public, max-age=${PUBLIC_CACHE_MAX_AGE_SECONDS}`);
	return c.req.header('If-None-Match') === etag;
}

function lookup(c: Context): { id: string; share: PublicShare } | null {
	const id = c.req.param('id') ?? '';
	// Shape check first: a scan of made-up ids never reaches the database.
	if (!SHARE_ID_RE.test(id)) { return null; }
	const share = getPublicWrappedShare(id);
	return share ? { id, share } : null;
}

wrappedSharePublic.get('/:id', (c) => {
	const found = lookup(c);
	if (!found) { return notFound(c); }
	if (notModified(c, found.share, 'page')) { return c.body(null, 304); }
	return c.html(renderWrappedSharePage(found.id, found.share, cspNonce(c)));
});

wrappedSharePublic.get('/:id/card.png', (c) => {
	const found = lookup(c);
	if (!found?.share.hasImage) { return notFound(c); }
	if (notModified(c, found.share, 'card')) { return c.body(null, 304); }
	const image = getWrappedShareImage(found.id);
	if (!image) { return notFound(c); }
	return c.body(new Uint8Array(image), 200, { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' });
});
