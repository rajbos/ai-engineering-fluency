/**
 * The image that chat apps and social sites show for a link to the report: `preview-base.png` has the
 * title and the legend, and the dots are the reviews in this report. No names, only dots.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { reviewTimeline, TIMELINE_ORDERS } from './rollup.mjs';

export const PREVIEW = { width: 1200, height: 630 };
/** Where the dots go, and the legend, which is wiped when there are no dots to explain. */
const PLOT = { left: 80, right: 1120, top: 276, rows: 6, pitch: 42, slot: 44 };
const LEGEND = { top: 540, height: 60 };
/** The light theme colors of the page. */
const LEVELS = { lite: [0x86, 0xb6, 0xef], balanced: [0x3a, 0x84, 0xdc], max: [0x10, 0x42, 0x81] };
const NOT_RECORDED = [0x8a, 0x8a, 0x8a];
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type, data) {
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(zlib.crc32(body), body.length + 4);
	return out;
}

/** An RGB image, 3 bytes per pixel, as PNG. */
export function encodePng({ width, height, pixels }) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const stride = width * 3;
	const raw = Buffer.alloc((stride + 1) * height);
	for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Reads 8-bit RGB and RGBA images without interlacing, which is what screenshots are. Alpha is dropped. */
export function decodePng(file) {
	if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG file');
	const parts = [];
	let header;
	for (let at = 8; at < file.length;) {
		const length = file.readUInt32BE(at);
		const type = file.toString('latin1', at + 4, at + 8);
		const data = file.subarray(at + 8, at + 8 + length);
		if (type === 'IHDR') header = data;
		if (type === 'IDAT') parts.push(data);
		at += length + 12;
	}
	const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
	const size = { 2: 3, 6: 4 }[header[9]];
	if (header[8] !== 8 || !size || header[12]) throw new Error('Only 8-bit RGB PNG files without interlacing');
	const raw = zlib.inflateSync(Buffer.concat(parts));
	const stride = width * size;
	const pixels = Buffer.alloc(width * height * 3);
	let above = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)];
		const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		for (let i = 0; i < stride; i++) {
			const [a, b, c] = [i < size ? 0 : line[i - size], above[i], i < size ? 0 : above[i - size]];
			const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
			line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
		}
		for (let x = 0; x < width; x++) line.copy(pixels, (y * width + x) * 3, x * size, x * size + 3);
		above = line;
	}
	return { width, height, pixels };
}

/** A filled circle with a smooth edge. */
function circle({ width, height, pixels }, cx, cy, radius, color) {
	for (let y = Math.max(0, Math.floor(cy - radius - 1)); y <= Math.min(height - 1, cy + radius + 1); y++) {
		for (let x = Math.max(0, Math.floor(cx - radius - 1)); x <= Math.min(width - 1, cx + radius + 1); x++) {
			const cover = Math.min(1, Math.max(0, radius + 0.5 - Math.hypot(x + 0.5 - cx, y + 0.5 - cy)));
			const at = (y * width + x) * 3;
			for (let i = 0; i < 3; i++) pixels[at + i] = Math.round(pixels[at + i] * (1 - cover) + color[i] * cover);
		}
	}
}

/** The dots to draw: the most expensive pull requests, only those with a known cost for every review. */
export function previewDots(data) {
	const fits = Math.floor((PLOT.right - PLOT.left) / PLOT.slot);
	const pulls = reviewTimeline(data.records, data)
		.filter(p => p.known === p.reviews.length && p.usd > 0 && p.reviews.length <= fits)
		.sort(TIMELINE_ORDERS.cost).slice(0, PLOT.rows);
	const max = Math.max(0, ...pulls.flatMap(p => p.reviews.map(r => r.aic)));
	return pulls.flatMap((pull, row) => pull.reviews.map((r, i) => ({
		x: PLOT.left + PLOT.slot * (i + 0.5),
		y: PLOT.top + PLOT.pitch * (row + 0.5),
		radius: Math.max(3, (PLOT.pitch / 2 - 1) * Math.sqrt(r.aic / max)),
		color: LEVELS[r.review?.level] ?? NOT_RECORDED,
	})));
}

export function previewImage(data) {
	const image = decodePng(fs.readFileSync(new URL('./preview-base.png', import.meta.url)));
	const dots = previewDots(data);
	for (const { x, y, radius, color } of dots) circle(image, x, y, radius, color);
	if (!dots.length) image.pixels.fill(255, LEGEND.top * image.width * 3, (LEGEND.top + LEGEND.height) * image.width * 3);
	return encodePng(image);
}
