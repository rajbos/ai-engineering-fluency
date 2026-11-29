/**
 * Brand colour + simplified glyph per model vendor, as returned by
 * `getModelBillingProvider()` / `getBillingGroup()`.
 *
 * Editor-neutral and dependency-free so webviews can render a vendor badge
 * (white glyph on a brand-coloured circle). Glyphs are simplified marks drawn on
 * a 16x16 grid, not the official logo artwork.
 */

export interface VendorBrand {
	/** Primary brand colour (hex) used for the badge, chart bubbles and usage bars. */
	color: string;
	/** Inner SVG markup for a 16x16 viewBox, drawn in `currentColor`. */
	glyph: string;
}

const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"';
const letter = (char: string): string =>
	`<text x="8" y="12" text-anchor="middle" font-size="11" font-weight="700" font-family="sans-serif" fill="currentColor">${char}</text>`;

export const VENDOR_BRANDS: Record<string, VendorBrand> = {
	// Radial burst reminiscent of the Claude mark.
	'Anthropic': { color: '#D97757', glyph: `<g ${STROKE}><path d="M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4"/></g>` },
	// Hexagonal ring reminiscent of the OpenAI knot.
	'OpenAI': { color: '#10A37F', glyph: `<g ${STROKE}><path d="M8 2l5.2 3v6L8 14l-5.2-3V5z"/><path d="M8 5.5l2.6 1.5v3L8 11.5 5.4 10V7z"/></g>` },
	// Goggles with two eyes.
	'GitHub Copilot': { color: '#8957E5', glyph: `<rect x="2" y="5" width="12" height="7" rx="3" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6 7.5v2M10 7.5v2" ${STROKE}/>` },
	'Google': { color: '#4285F4', glyph: letter('G') },
	'Mistral AI': { color: '#FA520F', glyph: letter('M') },
	'xAI': { color: '#6E7681', glyph: `<g ${STROKE}><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></g>` },
	'Alibaba': { color: '#FF6A00', glyph: letter('A') },
	// Four-square Microsoft mark.
	'Microsoft': { color: '#0078D4', glyph: '<path fill="currentColor" d="M2.5 2.5h5v5h-5zM8.5 2.5h5v5h-5zM2.5 8.5h5v5h-5zM8.5 8.5h5v5h-5z"/>' },
	'Z.ai': { color: '#3B6CF6', glyph: letter('Z') },
	'Other': { color: '#6E7681', glyph: letter('?') },
};

/** Stable fallback hues for vendors without an entry (e.g. user-named custom endpoints). */
const FALLBACK_COLORS = ['#B8860B', '#2E8B8B', '#A0522D', '#6A5ACD', '#2F8F4E', '#C2185B'];

function hashIndex(key: string, size: number): number {
	let hash = 0;
	for (let i = 0; i < key.length; i++) { hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0; }
	return Math.abs(hash) % size;
}

/** Brand for a vendor; unknown vendors get a stable colour and their initial. */
export function getVendorBrand(vendor: string): VendorBrand {
	const known = VENDOR_BRANDS[vendor];
	if (known) { return known; }
	const initial = (vendor.trim()[0] ?? '?').toUpperCase().replace(/[^A-Z0-9?]/g, '?');
	return { color: FALLBACK_COLORS[hashIndex(vendor, FALLBACK_COLORS.length)], glyph: letter(initial) };
}

/** Inline SVG badge: white glyph on a brand-coloured circle. `size` is in px. */
export function renderVendorBadgeSvg(vendor: string, size = 16): string {
	const { color, glyph } = getVendorBrand(vendor);
	return `<svg class="vendor-badge" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="8" fill="${color}"/><g transform="translate(2.6 2.6) scale(0.675)" style="color:#fff">${glyph}</g></svg>`;
}
