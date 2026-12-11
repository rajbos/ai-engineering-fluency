/** SVG progress bars for the status bar tooltip. */

/** Generates a small SVG progress bar with two fill segments sharing one color: a solid
 *  segment for locally-tracked usage, and a diagonally-hatched segment for usage the
 *  Copilot API reports but this device has no local session data for (other devices,
 *  WSL, web chat, cloud agent, review agent). Ratios are 0–1 fractions of the bar width;
 *  the remainder is left as unfilled track. */
export function buildTwoSegmentBarSvg(trackedRatio: number, gapRatio: number, fillColor: string): string {
	const W = 130, H = 12, R = 4;
	const clampedTracked = Math.max(0, Math.min(1, trackedRatio));
	const clampedGap = Math.max(0, Math.min(1 - clampedTracked, gapRatio));
	const trackedW = Math.round(clampedTracked * W);
	const gapW = Math.round(clampedGap * W);
	const pctLabel = `${Math.round((clampedTracked + clampedGap) * 100)}%`;
	const segments = gapW > 0
		? `<rect x="0" y="1" width="${trackedW}" height="${H - 2}" fill="${fillColor}"/><rect x="${trackedW}" y="1" width="${gapW}" height="${H - 2}" fill="url(#gapHatch)"/>`
		: `<rect x="0" y="1" width="${trackedW}" height="${H - 2}" fill="${fillColor}"/>`;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${W + 36}" height="${H}"><defs><pattern id="gapHatch" width="4" height="4" patternTransform="rotate(45)" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="${fillColor}"/><line x1="0" y1="0" x2="0" y2="4" stroke="#000" stroke-opacity="0.35" stroke-width="2"/></pattern><clipPath id="barClip"><rect x="0" y="1" width="${W}" height="${H - 2}" rx="${R}"/></clipPath></defs><rect x="0" y="1" width="${W}" height="${H - 2}" rx="${R}" fill="#444"/><g clip-path="url(#barClip)">${segments}</g><text x="${W + 4}" y="${H - 1}" font-family="sans-serif" font-size="9" fill="#ccc">${pctLabel}</text></svg>`;
}

/** Generates a small SVG progress bar with the given fill ratio (0–1) and color. */
export function buildBarSvg(ratio: number, fillColor: string): string {
	const W = 130, H = 12, R = 4;
	const clampedRatio = Math.min(1, Math.max(0, ratio));
	const fillW = Math.max(R * 2, Math.round(clampedRatio * W));
	const pctLabel = `${Math.round(ratio * 100)}%`;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${W + 36}" height="${H}"><rect x="0" y="1" width="${W}" height="${H - 2}" rx="${R}" fill="#444"/><rect x="0" y="1" width="${fillW}" height="${H - 2}" rx="${R}" fill="${fillColor}"/><text x="${W + 4}" y="${H - 1}" font-family="sans-serif" font-size="9" fill="#ccc">${pctLabel}</text></svg>`;
}
