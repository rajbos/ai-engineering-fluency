#!/usr/bin/env node
/** Renders the discovery JSON as one self-contained HTML page. See SKILL.md. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PREVIEW, previewDots, previewImage } from './lib/preview.mjs';
import { findings, rollups } from './lib/rollup.mjs';

const lib = name => fs.readFileSync(new URL(`./lib/${name}`, import.meta.url), 'utf8');
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** Link to this repository, as on the devex-metrics site. Artwork: github.com/tholman/github-corners (MIT). */
const GITHUB_CORNER = `<a class="github-corner" href="https://github.com/devex-metrics/copilot-hidden-costs" aria-label="View source on GitHub">
<svg viewBox="0 0 250 250" aria-hidden="true">
<path d="M0,0 L115,115 L130,115 L142,142 L250,250 L250,0 Z"/>
<path class="octo-arm" fill="currentColor" d="M128.3,109.0 C113.8,99.7 119.0,89.6 119.0,89.6 C122.0,82.7 120.5,78.6 120.5,78.6 C119.2,72.0 123.4,76.3 123.4,76.3 C127.3,80.9 125.5,87.3 125.5,87.3 C122.9,97.6 130.6,101.9 134.4,103.2"/>
<path fill="currentColor" d="M115.0,115.0 C114.9,115.1 118.7,116.5 119.8,115.4 L133.7,101.6 C136.9,99.2 139.9,98.4 142.2,98.6 C133.8,88.0 127.5,74.4 143.8,58.0 C148.5,53.4 154.0,51.2 159.7,51.0 C160.3,49.4 163.2,43.6 171.4,40.1 C171.4,40.1 176.1,42.5 178.8,56.2 C183.1,58.6 187.2,61.8 190.9,65.4 C194.5,69.0 197.7,73.2 200.1,77.6 C213.8,80.2 216.3,84.9 216.3,84.9 C212.7,93.1 206.9,96.0 205.4,96.6 C205.1,102.4 203.0,107.8 198.3,112.5 C181.9,128.9 168.3,122.5 157.7,114.1 C157.9,116.9 156.7,120.9 152.7,124.9 L141.0,136.5 C139.8,137.7 141.6,141.9 141.8,141.8 Z"/>
</svg></a>`;

/** Announces the cost per review. It does not say that older reviews have none: that is what we saw in the data. */
const REVIEW_COST_NEWS = 'https://blog.github.com/changelog/2026-11-06-copilot-code-review-api-management-and-review-overview-updates/';

/** What the report can and cannot show; kept in the page so readers never need the README. */
function explanation(data) {
	const rows = [
		['Copilot code review', 'Exact AI Credits, effort level and reviewer models per review', 'Copilot agent task API', 'No cost for reviews from before early November 2026. Needs an OAuth user token: a PAT or GitHub App shows the reviews and their Actions minutes, not their cost'],
		['Agentic workflows (gh-aw)', 'Exact AI Credits per model call, agent plus threat detection', '"usage" artifact of the run', 'Until the artifact expires'],
		['Your own AI workflows', 'Exact AI Credits per model', '"Copilot usage:" block in the job log', 'Only runs that print the block, until the log expires. Runs from before the workflow printed it stay without a cost'],
		['AI security scan', 'Exact AI Credits per model', 'Job log', 'Until the log expires'],
		['Security review on PRs, cloud agent, other agents', 'AI Credits when GitHub reports them', 'Copilot agent task API', 'Needs an OAuth user token. Some sessions have no cost in the API'],
		['Code quality', 'Runs and Actions minutes', 'Actions API', 'CodeQL based runs report no AI Credits'],
	];
	return `<details><summary>What this report can and cannot show</summary>
<h3>Where each number comes from</h3>
<div class="scroll"><table><thead><tr><th>Source</th><th>What you see</th><th>Read from</th><th>Limits</th></tr></thead>
<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
<ul>
<li><b>Nothing is estimated except the forecast.</b> The AI Credits in the total come only from runs that report them. A run that reports none counts as a run without cost data, never as $0, so the real total is the same or higher. "What is missing from these numbers" shows which sources, and why.</li>
<li><b>Not every run calls a model.</b> A workflow can stop before its AI step, for example because a check decided that no review was needed. When GitHub's list of jobs and steps shows that no step with the Copilot token or CLI ran, the run is counted apart: it has no cost to report. Otherwise it stays a run without cost data.</li>
<li><b>History depends on retention.</b> GitHub deletes logs and artifacts after the repository's retention period, 90 days by default. The first scan cannot look back further than that. Every scan keeps the costs found earlier, so history grows from the first scan on. If scans stop for longer than the retention period, that gap cannot be filled later.</li>
<li><b>Code review costs start in early November 2026.</b> GitHub has no cost for older Copilot code reviews: in the repositories this project scans, the last completed review without a cost is from October 27 and the first one with a cost is from November 5, 2026. On November 6, GitHub announced that <a href="${REVIEW_COST_NEWS}">review sessions now show the AI Credits they used</a>. Agentic workflows and your own AI workflows are not affected: their costs come from artifacts and logs.</li>
<li><b>Prices are list prices.</b> 1 AI Credit = $${escapeHtml(data.creditUsd)}. Credits included in your Copilot plan are not subtracted, so this is the value of what was used, not your invoice.</li>
<li><b>Actions minutes</b> are rounded up per job and priced for GitHub-hosted runners in private repositories. They are free in public repositories. Included minutes are not subtracted, and self-hosted runners count as zero.</li>
<li><b>Not included:</b> Copilot in the IDE, chat and the CLI on a developer's machine. GitHub does not link that use to a repository.</li>
</ul></details>`;
}

/**
 * Address of the GitHub Pages site of the repository this runs in, or null when that is not known: on
 * your own machine nothing says where the page will be hosted.
 */
export function pagesUrl(env) {
	const [owner, name] = (env.GITHUB_REPOSITORY ?? '').split('/');
	if (env.GITHUB_ACTIONS !== 'true' || !name || (env.GITHUB_SERVER_URL ?? 'https://github.com') !== 'https://github.com') return null;
	const host = `${owner.toLowerCase()}.github.io`;
	return `https://${host}/${name.toLowerCase() === host ? '' : `${name}/`}`;
}

/** `value` as the https address of a folder, or null when it is not one. */
export function pageAddress(value) {
	if (typeof value !== 'string' || !URL.canParse(value)) return null;
	const url = new URL(value);
	if (url.protocol !== 'https:' || url.username || url.password) return null;
	return `${url.origin}${url.pathname.replace(/\/[^/]*\.html$/, '/').replace(/\/*$/, '/')}`;
}

/** What a shared link shows. Only numbers and general text: no repository names or titles. */
function linkPreview(data) {
	const facts = findings(data.records, data).filter(f => !f.named).slice(0, 2).map(f => f.parts.join(''));
	const description = [...(facts.length ? facts : ['What GitHub Copilot spends on repositories outside the editor.']), 'Costs per pull request, effort level and model.'].join(' ');
	const tags = [
		['name', 'description', description],
		['property', 'og:type', 'website'],
		['property', 'og:title', 'Copilot hidden costs'],
		['property', 'og:description', description],
	];
	const page = pageAddress(data.pageUrl);
	if (page) {
		const alt = previewDots(data).length ? 'One dot per Copilot code review, a row per pull request. Bigger dots cost more, darker ones had a higher effort level.' : 'Copilot hidden costs';
		tags.push(['property', 'og:url', page], ['property', 'og:image', `${page}preview.png`], ['property', 'og:image:width', PREVIEW.width], ['property', 'og:image:height', PREVIEW.height], ['property', 'og:image:alt', alt]);
	}
	tags.push(['name', 'twitter:card', page ? 'summary_large_image' : 'summary']);
	return tags.map(([key, name, content]) => `<meta ${key}="${name}" content="${escapeHtml(content)}">`).join('\n');
}

export function renderHtml(data) {
	// `<` is escaped so a pull request title cannot close the script element.
	const json = JSON.stringify(data).replace(/</g, '\\u003c');
	const script = `${lib('rollup.mjs').replace(/^export /gm, '')}\n${lib('page.js')}`;
	const warnings = data.repos.flatMap(r => r.warnings.map(w => `<li><b>${escapeHtml(r.name)}</b>: ${escapeHtml(w)}</li>`));
	const minute = iso => iso.slice(0, 16).replace('T', ' ');
	const time = minute(data.generatedAt);
	const read = data.repos.map(r => r.sessionsRead?.at).filter(Boolean).sort()[0];
	const reviews = read ? `<p class="sub">Review costs were read until ${escapeHtml(minute(read))} UTC. Newer reviews may show without a cost.</p>` : '';
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<link rel="icon" href="data:,">
<title>Copilot hidden costs</title>
${linkPreview(data)}
<script>/* Before the first paint, so a chosen theme does not flash. */
try { const theme = localStorage.getItem('copilot-hidden-costs-theme'); if (theme) document.documentElement.dataset.theme = theme; } catch { /* storage is blocked */ }</script>
<style>
${lib('page.css')}</style>
</head>
<body>
${GITHUB_CORNER}
<main>
<header>
<div><h1>Copilot hidden costs</h1>
<p class="sub">What GitHub Copilot spends on your repositories outside the editor. Updated <time>${escapeHtml(time)} UTC</time>.${warnings.length ? ' <a href="#warnings">Some data could not be read</a>.' : ''}</p></div>
<div id="title-tools"><a href="https://github.com/rajbos">Made with ❤️ by rajbos</a></div>
</header>
<div id="app"><noscript>This report needs JavaScript. The raw data is linked below.</noscript></div>
${warnings.length ? `<div class="note" id="warnings"><b>Some data could not be read</b><ul>${warnings.join('')}</ul></div>` : ''}
${explanation(data)}
${reviews}
<p class="sub">Raw data: <a href="cost-data.json">records</a>, <a href="rollups.json">totals</a>.</p>
</main>
<script type="application/json" id="data">${json}</script>
<script type="module">
${script}</script>
</body>
</html>
`;
}

export function main(argv) {
	const { values } = parseArgs({ args: argv, options: { in: { type: 'string' }, out: { type: 'string' }, url: { type: 'string' } } });
	const out = values.out ?? 'site';
	const data = JSON.parse(fs.readFileSync(values.in ?? 'data/cost-data.json', 'utf8'));
	if (data.schemaVersion !== 1) throw new Error(`Unsupported schemaVersion ${data.schemaVersion}`);
	if (values.url && !pageAddress(values.url)) throw new Error('--url must be an https address');
	// Kept in the data: publish-reviews.mjs renders the same page from a machine that does not know it.
	const page = values.url ?? pagesUrl(process.env) ?? data.pageUrl;
	if (page) data.pageUrl = pageAddress(page);
	fs.mkdirSync(out, { recursive: true });
	fs.writeFileSync(path.join(out, 'index.html'), renderHtml(data));
	fs.writeFileSync(path.join(out, 'cost-data.json'), `${JSON.stringify(data, null, 1)}\n`);
	fs.writeFileSync(path.join(out, 'rollups.json'), `${JSON.stringify(rollups(data), null, 1)}\n`);
	fs.writeFileSync(path.join(out, 'preview.png'), previewImage(data));
	fs.writeFileSync(path.join(out, '.nojekyll'), '');
	process.stderr.write(`Wrote ${path.join(out, 'index.html')}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2));
}
