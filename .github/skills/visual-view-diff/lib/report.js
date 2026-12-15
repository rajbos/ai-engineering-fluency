'use strict';

/**
 * Renders the comparison result as Markdown.
 *
 * The output is written to a file and nothing more. It is shaped so that a
 * separate step (a PR comment, a job summary, a CI artifact index) can use it
 * as-is, but this skill never publishes it — deciding what changed visually and
 * telling somebody about it are separate concerns, and only the first one
 * belongs here.
 *
 * Image links are left as bare file names relative to the diff directory,
 * because whoever publishes the report knows where the files ended up (an
 * artifact URL, an uploaded asset) and this code does not.
 */

const fs = require('fs');
const path = require('path');

function formatPercent(value) {
	if (value === 0) { return '0%'; }
	if (value < 0.01) { return '<0.01%'; }
	return `${value.toFixed(2)}%`;
}

/**
 * A percentage alone is misleading for a small change on a tall screenshot — a
 * restyled badge is a real change that rounds to "<0.01%" — so the raw pixel
 * count is always shown alongside it.
 */
function formatChange(comparison) {
	return `${formatPercent(comparison.changedPercent)} (${comparison.changedPixels.toLocaleString('en-US')} px)`;
}

/** At most this many individual failed renders are recorded; the per-side counts stay exact. */
const MAX_RECORDED_FAILURES = 50;

/** The `results` of a side's render-report.json, or null when it was not written or is unreadable. */
function readRenderResults(dir) {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'render-report.json'), 'utf8'));
		return Array.isArray(parsed.results) ? parsed.results : null;
	} catch {
		return null;
	}
}

/**
 * Failure text comes from the PR's own render (selectors, registry ids), and the job
 * summary is published Markdown. Everything Markdown or HTML would act on, link syntax
 * and bare URLs included, is dropped; this mirrors safeText in visual-diff-comment.js.
 */
function safeLine(text, limit) {
	return String(text ?? '')
		.replace(/:\/\//g, ': ')
		.replace(/\bwww\./gi, 'www ')
		.replace(/[<>|`\\[\]()@#*_~!]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, limit);
}

function oneLine(text, limit) {
	return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

/**
 * Builds the `renderFailures` record for report.json: how many renders failed on
 * each side and, for the first few, which view/state/theme and why. `sides` is
 * `[{ side: 'baseline' | 'current', dir, error? }]`; `error` is the render
 * process's own failure message, kept for a side that died without any failed
 * render in its render-report.json. Returns null when nothing failed.
 */
function collectRenderFailures(sides) {
	const record = { failures: [] };
	let any = false;
	for (const { side, dir, error } of sides) {
		const results = readRenderResults(dir) || [];
		const failed = results.filter((r) => r && r.status === 'error');
		record[side] = { failed: failed.length, total: results.length };
		if (error && failed.length === 0) { record[side].error = oneLine(error, 300); }
		if (failed.length > 0 || error) { any = true; }
		for (const r of failed) {
			if (record.failures.length >= MAX_RECORDED_FAILURES) { break; }
			record.failures.push({
				side,
				view: String(r.view),
				state: r.state ? String(r.state) : null,
				theme: String(r.theme),
				reason: oneLine(r.error, 300),
			});
		}
	}
	return any ? record : null;
}

/**
 * A report with no comparisons that only carries `renderFailures`. The webview
 * diff writes it when its renders failed, because the comparison never ran and
 * the badge and desktop steps merge their sections into whatever report exists;
 * without it they would write a report that looks complete.
 */
function renderFailureReport(renderFailures, generatedAt = new Date().toISOString()) {
	return {
		generatedAt,
		summary: { changed: 0, unchanged: 0, added: 0, removed: 0 },
		comparisons: [],
		renderFailures,
	};
}

/** Markdown warning for the job summary when the webview renders failed; [] when they did not. */
function renderFailureLines(renderFailures) {
	if (!renderFailures) { return []; }
	const count = (side) => (renderFailures[side] && renderFailures[side].failed) || 0;
	const total = count('baseline') + count('current');
	const lines = ['> [!WARNING]'];
	if (total > 0) {
		lines.push(`> The webview screenshots could not be compared: ${total} render(s) failed (${count('baseline')} baseline, ${count('current')} current), so they are missing from this report.`);
	} else {
		lines.push('> The webview screenshots could not be compared: the render did not finish, so they are missing from this report.');
	}
	if (renderFailures.error) {
		lines.push(`> The visual diff stopped: ${safeLine(renderFailures.error, 200)}`);
	}
	for (const side of ['baseline', 'current']) {
		if (renderFailures[side] && renderFailures[side].error) {
			lines.push(`> The ${side} render stopped: ${safeLine(renderFailures[side].error, 200)}`);
		}
	}
	for (const f of (renderFailures.failures || []).slice(0, 10)) {
		const target = safeLine(`${f.view}${f.state ? `--${f.state}` : ''} (${f.theme}, ${f.side})`, 120);
		lines.push(`> - \`${target}\`: ${safeLine(f.reason, 160)}`);
	}
	lines.push('');
	return lines;
}

function renderMarkdownReport(report) {
	const { summary, comparisons, threshold } = report;
	const lines = [];

	lines.push('## Visual view changes', '');
	lines.push(...renderFailureLines(report.renderFailures));

	if (summary.changed === 0 && summary.added === 0 && summary.removed === 0 && report.renderFailures) {
		lines.push(summary.unchanged > 0
			? `The ${summary.unchanged} screenshots that could be compared are pixel-identical to the baseline; this is not a clean result for the webviews.`
			: 'No screenshots could be compared.', '');
		return lines.join('\n');
	}

	if (summary.changed === 0 && summary.added === 0 && summary.removed === 0) {
		lines.push(`No visual changes: all ${summary.unchanged} view screenshots are pixel-identical to the baseline.`, '');
		lines.push(`<sub>Compared at a per-channel threshold of ${threshold}.</sub>`, '');
		return lines.join('\n');
	}

	const parts = [];
	if (summary.changed) { parts.push(`**${summary.changed} changed**`); }
	if (summary.added) { parts.push(`${summary.added} added`); }
	if (summary.removed) { parts.push(`${summary.removed} removed`); }
	if (summary.unchanged) { parts.push(`${summary.unchanged} unchanged`); }
	lines.push(parts.join(' · '), '');

	lines.push('| View | State | Theme | Status | Pixels changed | Size |');
	lines.push('| --- | --- | --- | --- | --- | --- |');
	for (const c of comparisons) {
		const status = {
			changed: '🎨 changed',
			unchanged: '⚪ unchanged',
			added: '🆕 added',
			removed: '🗑️ removed',
		}[c.status];
		const pixels = c.status === 'changed' ? formatChange(c) : '—';
		const size = c.resized ? `${c.baselineSize} → ${c.currentSize}` : (c.currentSize || '—');
		lines.push(`| \`${c.view}\` | ${c.state || 'initial'} | ${c.theme} | ${status} | ${pixels} | ${size} |`);
	}
	lines.push('');

	const changed = comparisons.filter((c) => c.status === 'changed');
	if (changed.length > 0) {
		lines.push('### Changed views', '');
		for (const c of changed) {
			lines.push(`<details><summary><code>${c.view}</code>${c.state ? ` (${c.state})` : ''} — ${c.theme} (${formatChange(c)} changed)</summary>`, '');
			lines.push(`| Before | After | Diff |`);
			lines.push(`| --- | --- | --- |`);
			// Baseline and current screenshots share a file name and are told apart
			// by their directory, so the directory has to stay in the link.
			lines.push(`| baseline/${c.baseline} | current/${c.current} | diff/${c.diff} |`);
			lines.push('', '</details>', '');
		}
	}

	lines.push(
		`<sub>Rendered headlessly from committed fixtures at a per-channel threshold of ${threshold}. ` +
		'Screenshots show the real webview bundles, not a mock-up.</sub>',
		'',
	);
	return lines.join('\n');
}

/**
 * Merges one surface's comparisons into the report the webview diff wrote, so
 * several surfaces (webviews, badge screens, desktop panels) share one report,
 * artifact and PR comment. Every existing entry whose view starts with `prefix`
 * is replaced by `section`'s comparisons; everything else is kept. `existing`
 * may be null when no earlier report was written. Every other key of `existing`
 * (notably `renderFailures`, see renderFailureReport) is carried over, so a
 * surface merged after a failed webview render does not hide that failure.
 */
function mergeReportSection(existing, section, prefix) {
	const keep = (existing?.comparisons || []).filter((c) => !String(c.view).startsWith(prefix));
	const comparisons = [...keep, ...section.comparisons];
	const count = (status) => comparisons.filter((c) => c.status === status).length;
	return {
		...(existing || {}),
		generatedAt: section.generatedAt,
		threshold: existing?.threshold ?? section.threshold,
		summary: { changed: count('changed'), unchanged: count('unchanged'), added: count('added'), removed: count('removed') },
		comparisons,
	};
}

module.exports = {
	renderMarkdownReport, mergeReportSection, collectRenderFailures, renderFailureReport, MAX_RECORDED_FAILURES,
};
