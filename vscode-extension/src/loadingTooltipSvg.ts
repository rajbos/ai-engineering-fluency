/** The animated SVG shown in the status bar tooltip while sessions are being loaded. */

// eslint-disable-next-line max-lines-per-function, complexity, sonarjs/cognitive-complexity
export function generateLoadingSvg(
	step: 'discovering' | 'parsing' | 'computing',
	editors: { icon: string; name: string }[],
	percentage?: number,
	prevPercentage?: number
): string {
	const W = 440, P = 12;
	const CARD  = '#24273a', FG  = '#cdd6f4';
	const MUT  = '#9399b2', ACC   = '#89b4fa', OK  = '#a6e3a1';
	const BRD  = '#313244';
	const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
	const esc  = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

	const doneUntil  = step === 'discovering' ? 0 : step === 'parsing' ? 1 : 2;
	const activeStep = step === 'discovering' ? 0 : step === 'parsing' ? 1 : 2;
	const STEPS = [
		'Discovering session files',
		'Parsing session logs', 'Computing statistics', 'Ready!',
	];
	const pct     = step === 'computing' ? 96 : (percentage ?? 0);
	const pctTxt  = step === 'computing' ? '96%' : (percentage !== undefined && percentage > 0 ? `${percentage}%` : '–');
	const subtitle =
		step === 'discovering' ? 'Discovering session files...' :
		step === 'parsing'     ? 'Parsing session files...'     :
		                         'Computing statistics...';
	const pills   = editors.slice(0, 6);

	// Layout — always reserve pills row so height never changes between phases
	const BY    = P + 13;
	const TY    = BY + 20;
	const SBY   = TY + 16;
	const PRY   = SBY + 16;
	const PRH   = 5;
	const PIL_Y = PRY + PRH + 8;
	const SBX_Y = PIL_Y + 34;  // 28px pills height + 6px gap, always reserved
	const SBX_H = P + STEPS.length * 22 + 8;
	const H     = SBX_Y + SBX_H + P;
	const PW    = W - P * 2;

	const o: string[] = [];
	o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
	o.push(`<defs>
  <linearGradient id="pg" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0%" stop-color="${ACC}"/>
    <stop offset="100%" stop-color="${OK}"/>
  </linearGradient>
  <clipPath id="pclip"><rect x="${P}" y="${PRY}" width="${PW}" height="${PRH}" rx="2.5"/></clipPath>
</defs>`);

	// Badge
	o.push(`<text x="${P}" y="${BY}" font-family="${FONT}" font-size="10" font-weight="700" letter-spacing="1.5" fill="${ACC}">🤖 ANALYZING YOUR AI ACTIVITY</text>`);

	// Title + large pct display
	o.push(`<text x="${P}" y="${TY}" font-family="${FONT}" font-size="17" font-weight="700" fill="${FG}">Building Activity Index</text>`);
	o.push(`<text x="${W - P}" y="${TY}" text-anchor="end" font-family="${FONT}" font-size="26" font-weight="800" fill="${FG}">${esc(pctTxt)}</text>`);

	// Subtitle
	o.push(`<text x="${P}" y="${SBY}" font-family="${FONT}" font-size="11" fill="${MUT}">${esc(subtitle)}</text>`);

	// Progress track
	o.push(`<rect x="${P}" y="${PRY}" width="${PW}" height="${PRH}" rx="2.5" fill="${BRD}"/>`);

	// Progress fill — shimmer (indeterminate) during discovering/early parsing, animated fill when progress is known
	if (step !== 'computing' && pct === 0) {
		const sw = Math.round(PW * 0.25);
		o.push(`<rect y="${PRY}" width="${sw}" height="${PRH}" rx="2.5" fill="url(#pg)" clip-path="url(#pclip)">
  <animate attributeName="x" from="${P - Math.round(PW * 0.35)}" to="${P + Math.round(PW * 1.1)}" dur="1.8s" repeatCount="indefinite" calcMode="ease-in-out"/>
</rect>`);
	} else {
		const fw = Math.max(8, Math.round((pct / 100) * PW));
		const prevFw = Math.max(8, Math.round(((prevPercentage ?? 0) / 100) * PW));
		if (prevFw < fw) {
			// Animate from previous width to current width so the bar grows smoothly
			o.push(`<rect x="${P}" y="${PRY}" height="${PRH}" rx="2.5" fill="url(#pg)" width="${prevFw}">
  <animate attributeName="width" from="${prevFw}" to="${fw}" dur="0.5s" fill="freeze" calcMode="spline" keySplines="0.25 0.46 0.45 0.94" keyTimes="0;1"/>
</rect>`);
		} else {
			o.push(`<rect x="${P}" y="${PRY}" width="${fw}" height="${PRH}" rx="2.5" fill="url(#pg)"/>`);
		}
	}

	// Editor pills
	if (pills.length > 0) {
		let px = P;
		for (const ed of pills) {
			const rawLbl = `${ed.icon} ${ed.name}`;
			const pw2    = Math.min(Math.max([...rawLbl].length * 7 + 16, 64), 130);
			if (px + pw2 > W - P) { break; }
			o.push(`<rect x="${px}" y="${PIL_Y}" width="${pw2}" height="22" rx="11" fill="${CARD}" stroke="${BRD}"/>`);
			o.push(`<text x="${px + pw2 / 2}" y="${PIL_Y + 15}" text-anchor="middle" font-family="${FONT}" font-size="10.5" fill="${FG}">${esc(rawLbl)}</text>`);
			px += Math.round(pw2) + 6;
		}
	}

	// Steps box
	o.push(`<rect x="${P}" y="${SBX_Y}" width="${PW}" height="${SBX_H}" rx="8" fill="${CARD}" stroke="${BRD}"/>`);

	const ICX = P + P + 4;
	const LBX = ICX + 18;
	let sy = SBX_Y + P + 8;
	for (let i = 0; i < STEPS.length; i++) {
		const done   = i < doneUntil;
		const active = i === activeStep;
		const col    = done ? OK : active ? ACC : MUT;
		const wt     = active ? '600' : '400';
		const lbl    = STEPS[i];

		if (done) {
			o.push(`<text x="${ICX}" y="${sy}" text-anchor="middle" font-family="monospace" font-size="13" fill="${OK}">✓</text>`);
		} else if (active) {
			// Spinning ↻ via SMIL animateTransform around the glyph centre
			const cy = sy - 4;
			o.push(`<text x="${ICX}" y="${sy}" text-anchor="middle" font-family="monospace" font-size="13" fill="${ACC}">↻<animateTransform attributeName="transform" type="rotate" values="0 ${ICX} ${cy};360 ${ICX} ${cy}" dur="0.75s" repeatCount="indefinite" additive="sum"/></text>`);
		} else {
			o.push(`<text x="${ICX}" y="${sy}" text-anchor="middle" font-size="13" fill="${MUT}">○</text>`);
		}
		o.push(`<text x="${LBX}" y="${sy}" font-family="${FONT}" font-size="12" font-weight="${wt}" fill="${col}">${esc(lbl)}</text>`);
		sy += 22;
	}

	o.push('</svg>');
	return o.join('');
}
