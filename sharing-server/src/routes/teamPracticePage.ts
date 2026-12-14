import type { TeamInsights } from '../teamInsights.js';
import { escapeHtml } from './teamBreakdownPage.js';
import { renderPracticeDeltasCard, hasPracticeDeltaData } from './teamPracticeDeltasCard.js';

/**
 * Member-facing HTML for the practice-insights sections on Team Insights (issue #2799):
 * skill candidates, correction hotspots per repository, skill and MCP adoption, the team
 * fluency distribution, and per-day practice trends.
 *
 * Every label rendered here is a work-context label (a repository folder name, a skill or
 * MCP server name) or a 16-hex-char task hash — the same label classes the data separation
 * contract already allows as team aggregates, each next to the viewer's own numbers. Charts
 * only ever receive the team aggregate and the viewer's own series, never a per-peer series.
 * No peer rows, per-member scores, prompt text or snippets exist in this data; see
 * sharing-server/AGENTS.md and docs/specs/team-practice-insights.md.
 */

const exact = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const percent = (n: number): string => `${n.toFixed(1)}%`;

function hasPracticeData(data: TeamInsights): boolean {
	const { practice } = data;
	return practice.skillCandidates.length > 0
		|| practice.corrections.team.uploaders > 0
		|| practice.skills.length > 0
		|| practice.mcpAdoption.length > 0
		|| practice.fluency.scoredMembers > 0
		|| hasTrendData(practice.trends)
		|| hasPracticeDeltaData(practice.deltas);
}

function hasTrendData(trends: TeamInsights['practice']['trends']): boolean {
	return trends.corrections.some(p => p.team > 0 || p.own > 0)
		|| trends.skillCalls.some(p => p.team > 0 || p.own > 0)
		|| trends.mcpCalls.some(p => p.team > 0 || p.own > 0);
}

function skillCandidatesCard(data: TeamInsights): string {
	const { skillCandidates } = data.practice;
	if (!skillCandidates.length) return '';
	const rows = skillCandidates.map(candidate => `<tr${candidate.ownSessions > 0 ? ' class="team-own-label"' : ''}>
  <th scope="row"><code>${escapeHtml(candidate.id)}</code></th>
  <td>${exact(candidate.sessions)}</td><td>${candidate.uploaders}</td><td>${exact(candidate.ownSessions)}</td>
</tr>`).join('');
	return `<section class="card" aria-labelledby="team-practice-candidates">
    <div class="card-header"><h3 id="team-practice-candidates">Skill candidates</h3></div>
    <p class="team-muted">Recurring tasks the team keeps prompting for by hand, identified by a content-free hash of the task — never the prompts themselves. A task several teammates repeat is a candidate for an org-wide skill or prompt file.</p>
    <div class="table-scroll"><table id="team-practice-candidates-table" class="sticky-first">
      <thead><tr><th scope="col">Candidate</th><th scope="col">Team sessions</th><th scope="col">Uploaders</th><th scope="col">Your sessions</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`;
}

function correctionsCard(data: TeamInsights): string {
	const { corrections } = data.practice;
	if (!corrections.team.uploaders) return '';
	const team = corrections.team;
	const rows = corrections.byRepository.map(repo => `<tr${repo.ownMoments > 0 ? ' class="team-own-label"' : ''}>
  <th scope="row">${escapeHtml(repo.label)}</th>
  <td>${exact(repo.moments)}</td><td>${exact(repo.sessionsWithCorrections)}</td><td>${percent(repo.sharePercent)}</td>
  <td>${repo.uploaders}</td><td>${exact(repo.ownMoments)}</td>
</tr>`).join('');
	return `<section class="card" aria-labelledby="team-practice-corrections">
    <div class="card-header"><h3 id="team-practice-corrections">Correction hotspots</h3></div>
    <p class="team-muted">Where the team had to correct the agent, per repository: total correction moments, sessions that needed one, and that share of the repository's sessions. Counts only — no snippets, files or prompts are uploaded. Team totals: ${exact(team.moments)} moments in ${exact(team.sessionsWithCorrections)} of ${exact(team.sessions)} sessions from ${team.uploaders} uploaders (you: ${exact(corrections.self.moments)} in ${exact(corrections.self.sessionsWithCorrections)} of ${exact(corrections.self.sessions)}).</p>
    <div class="table-scroll"><table id="team-practice-corrections-table" class="sticky-first">
      <thead><tr><th scope="col">Repository</th><th scope="col">Moments</th><th scope="col">Sessions with corrections</th><th scope="col">Share of sessions</th><th scope="col">Uploaders</th><th scope="col">Your moments</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${repositoryTrendDrillDown(data)}
  </section>`;
}

/**
 * Per-repository drill-down (issue #3047): pick one of the repositories in the table above
 * to chart its daily correction moments — the team total next to your own. Hidden until
 * the chart script runs, so without JavaScript or Chart.js no dead control is shown.
 */
function repositoryTrendDrillDown(data: TeamInsights): string {
	const trends = data.practice.corrections.trendsByRepository;
	if (!trends.length) return '';
	const options = trends.map((trend, index) => `<option value="${index}">${escapeHtml(trend.label)}</option>`).join('');
	return `<div id="team-practice-repo-trend" hidden>
      <h4><label for="team-practice-repo-select">Daily trend for repository</label></h4>
      <select id="team-practice-repo-select">${options}</select>
      <div class="chart-wrap"><canvas id="team-practice-repo-chart" role="img" aria-label="Daily correction moments in the selected repository, team total and your own. Period totals are in the table above."></canvas></div>
    </div>`;
}

function skillsCard(data: TeamInsights): string {
	const { skills } = data.practice;
	if (!skills.length) return '';
	const rows = skills.map(skill => `<tr${skill.ownCalls > 0 ? ' class="team-own-label"' : ''}>
  <th scope="row">${escapeHtml(skill.name)}</th>
  <td>${exact(skill.calls)}</td><td>${skill.activeUsers}</td><td>${exact(skill.ownCalls)}</td>
</tr>`).join('');
	return `<section class="card" aria-labelledby="team-practice-skills">
    <div class="card-header"><h3 id="team-practice-skills">Skill adoption</h3></div>
    <p class="team-muted">Which agent skills the team actually invokes, by skill name, with how many uploaders use each. Skill names are team configuration, like MCP server names; no skill content is uploaded.</p>
    <div class="chart-wrap"><canvas id="team-practice-skills-chart" role="img" aria-label="Share of active uploaders using each skill. Exact values are in the table below."></canvas></div>
    <div class="table-scroll"><table id="team-practice-skills-table" class="sticky-first">
      <thead><tr><th scope="col">Skill</th><th scope="col">Team calls</th><th scope="col">Uploaders</th><th scope="col">Your calls</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`;
}

function mcpAdoptionCard(data: TeamInsights): string {
	const { mcpAdoption } = data.practice;
	if (!mcpAdoption.length) return '';
	const rows = mcpAdoption.map(server => `<tr${server.ownCalls > 0 ? ' class="team-own-label"' : ''}>
  <th scope="row">${escapeHtml(server.name)}</th>
  <td>${exact(server.calls)}</td><td>${server.uploaders}</td><td>${percent(server.adoptionPercent)}</td><td>${exact(server.ownCalls)}</td>
</tr>`).join('');
	return `<section class="card" aria-labelledby="team-practice-mcp">
    <div class="card-header"><h3 id="team-practice-mcp">MCP server adoption</h3></div>
    <p class="team-muted">Which MCP servers the team calls, and the share of active uploaders using each. A widely configured but rarely called server is a candidate to disable; see the local tool-curation view for the prompt-bloat estimate.</p>
    <div class="chart-wrap"><canvas id="team-practice-mcp-chart" role="img" aria-label="Share of active uploaders calling each MCP server. Exact values are in the table below."></canvas></div>
    <div class="table-scroll"><table id="team-practice-mcp-table" class="sticky-first">
      <thead><tr><th scope="col">MCP server</th><th scope="col">Team calls</th><th scope="col">Uploaders</th><th scope="col">Adoption</th><th scope="col">Your calls</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`;
}

const STAGE_LABELS: Record<number, string> = { 1: 'Stage 1', 2: 'Stage 2', 3: 'Stage 3', 4: 'Stage 4' };

function fluencyCard(data: TeamInsights): string {
	const { fluency } = data.practice;
	const { summary } = data;
	if (!fluency.scoredMembers) return '';
	const overallRows = fluency.overall.map(({ stage, members }) => `<tr${fluency.selfOverallStage === stage ? ' class="team-own-label"' : ''}>
  <th scope="row">${STAGE_LABELS[stage]}${fluency.selfOverallStage === stage ? ' <span class="pill">You</span>' : ''}</th>
  <td>${members}</td><td>${summary.activeUsers ? percent(members / summary.activeUsers * 100) : '0.0%'}</td>
</tr>`).join('');
	const categoryRows = fluency.categories.map(category => `<tr>
  <th scope="row">${escapeHtml(category.category)}</th>
  ${category.stages.map(({ stage, members }) => `<td>${members}</td>`).join('')}
</tr>`).join('');
	return `<section class="card" aria-labelledby="team-practice-fluency">
    <div class="card-header"><h3 id="team-practice-fluency">Team fluency distribution</h3></div>
    <p class="team-muted">How ${fluency.scoredMembers} active uploader${fluency.scoredMembers === 1 ? '' : 's'} distribute across the fluency stages, overall and per category — aggregate counts only, never anyone's individual score. ${fluency.selfOverallStage === null ? 'Your own score is not uploaded yet.' : `Your overall stage is ${STAGE_LABELS[fluency.selfOverallStage]}.`}</p>
    <h4>Overall stage</h4>
    <div class="table-scroll"><table id="team-practice-fluency-overall-table" class="sticky-first">
      <thead><tr><th scope="col">Stage</th><th scope="col">Members</th><th scope="col">Share of active uploaders</th></tr></thead>
      <tbody>${overallRows}</tbody>
    </table></div>
    ${fluency.categories.length ? `<h4>Per category</h4>
    <div class="table-scroll"><table id="team-practice-fluency-table" class="sticky-first">
      <thead><tr><th scope="col">Category</th>${fluency.overall.map(({ stage }) => `<th scope="col">${STAGE_LABELS[stage]}</th>`).join('')}</tr></thead>
      <tbody>${categoryRows}</tbody>
    </table></div>` : ''}
  </section>`;
}

const TREND_MODES: Record<string, { label: string; unit: string }> = {
	corrections: { label: 'Corrections', unit: 'moments' },
	skillCalls: { label: 'Skill calls', unit: 'calls' },
	mcpCalls: { label: 'MCP calls', unit: 'calls' },
};

function trendsCard(data: TeamInsights): string {
	if (!hasTrendData(data.practice.trends)) return '';
	return `<section class="card" aria-labelledby="team-practice-trends">
    <div class="card-header"><h3 id="team-practice-trends">Practice trends</h3>
      <div class="tabs" aria-label="Practice trend signal">
        ${Object.entries(TREND_MODES).map(([mode, { label }], index) =>
			`<button type="button" class="tab${index === 0 ? ' active' : ''}" data-practice-trend="${mode}" aria-pressed="${index === 0}">${label}</button>`).join('')}
      </div>
    </div>
    <p class="team-muted">Daily team totals for each practice signal next to your own series — no individual peer series. Exact values are in the tables above.</p>
    <div class="chart-wrap"><canvas id="team-practice-trends-chart" role="img" aria-label="Daily practice signal, team total and your own."></canvas></div>
    <p id="team-practice-chart-unavailable" class="team-muted" hidden>The chart is unavailable. All values remain available in the tables above.</p>
  </section>`;
}

export interface TeamPracticeHtml {
	/** Cards to place inside the Team Insights page. */
	sections: string;
	/** Chart code; expects `Chart` to be loaded already and tolerates its absence. */
	script: string;
}

/** Practice-insights cards and chart code for the Team Insights page. */
export function renderTeamPractice(data: TeamInsights): TeamPracticeHtml {
	const sections = !hasPracticeData(data)
		? `<section class="card" aria-labelledby="team-practice">
    <div class="card-header"><h3 id="team-practice">Practice insights</h3></div>
    <p class="team-muted">No practice insights were uploaded in this period yet. Skill candidates, correction hotspots, skill and MCP adoption, fluency distribution and practice trends appear here once teammates run a client version that sends them — all as team aggregates, never per person.</p>
  </section>`
		: [
			renderPracticeDeltasCard(data.practice.deltas, data.days),
			trendsCard(data),
			skillCandidatesCard(data),
			correctionsCard(data),
			skillsCard(data),
			mcpAdoptionCard(data),
			fluencyCard(data),
		].filter(Boolean).join('\n');

	// Only numeric aggregate series and server-generated ISO dates reach chart code.
	const activeUsers = data.summary.activeUsers;
	const chartData = JSON.stringify({
		trends: data.practice.trends,
		// Numbers only, indexed like the repository <select>; labels stay in escaped HTML.
		repositoryTrends: data.practice.corrections.trendsByRepository.map(trend => ({
			team: trend.points.map(p => p.team),
			own: trend.points.map(p => p.own),
		})),
		adoption: {
			mcp: data.practice.mcpAdoption.slice(0, 8).map(s => ({ name: s.name, value: s.adoptionPercent })),
			skills: data.practice.skills.slice(0, 8).map(s => ({ name: s.name, value: activeUsers ? s.activeUsers / activeUsers * 100 : 0 })),
		},
	}).replace(/</g, '\\u003c');
	const script = `
(function () {
  var data = ${chartData};
  var buttons = document.querySelectorAll('[data-practice-trend]');
  if (typeof Chart === 'undefined') {
    var unavailable = document.getElementById('team-practice-chart-unavailable');
    if (unavailable) unavailable.hidden = false;
    var trendsCanvas = document.getElementById('team-practice-trends-chart');
    if (trendsCanvas) trendsCanvas.hidden = true;
    buttons.forEach(function(button) { button.disabled = true; });
    return;
  }
  var style = getComputedStyle(document.querySelector('.team-page'));
  var accent = style.getPropertyValue('--team-accent').trim();
  var own = style.getPropertyValue('--team-own').trim();
  var muted = style.getPropertyValue('--team-muted').trim();
  var grid = style.getPropertyValue('--team-grid').trim();
  var narrow = window.matchMedia('(max-width: 720px)').matches;
  var modes = ${JSON.stringify(Object.fromEntries(Object.entries(TREND_MODES).map(([k, v]) => [k, v.unit]))).replace(/</g, '\\u003c')};
  var chart = null;
  var trendsCanvas = document.getElementById('team-practice-trends-chart');
  if (trendsCanvas && data.trends.corrections.length) {
    function trendDatasets(mode) {
      var points = data.trends[mode];
      return [
        { label: 'Team total', data: points.map(function(p) { return p.team; }), borderColor: accent, backgroundColor: accent, borderWidth: 2, pointRadius: 2 },
        { label: 'You', data: points.map(function(p) { return p.own; }), borderColor: own, backgroundColor: own, borderWidth: 2, pointRadius: 2 }
      ];
    }
    chart = new Chart(trendsCanvas, {
      type: 'line',
      data: { labels: data.trends.corrections.map(function(p) { return p.day; }), datasets: trendDatasets('corrections') },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { ticks: { color: muted, maxTicksLimit: narrow ? 6 : 12 }, grid: { color: grid } },
          y: { beginAtZero: true, ticks: { color: muted }, grid: { color: grid }, title: { display: !narrow, text: 'Count', color: muted } }
        },
        plugins: {
          legend: { position: 'bottom', labels: { color: muted } },
          tooltip: { callbacks: { label: function(context) { return context.dataset.label + ': ' + context.parsed.y.toLocaleString('en-US'); } } }
        }
      }
    });
    buttons.forEach(function(button) {
      button.addEventListener('click', function() {
        var mode = button.getAttribute('data-practice-trend');
        buttons.forEach(function(item) {
          item.classList.toggle('active', item === button);
          item.setAttribute('aria-pressed', String(item === button));
        });
        chart.data.datasets = trendDatasets(mode);
        chart.options.scales.y.title.text = modes[mode] || 'Count';
        chart.update();
      });
    });
  }
  var repoTrend = document.getElementById('team-practice-repo-trend');
  var repoSelect = document.getElementById('team-practice-repo-select');
  var repoCanvas = document.getElementById('team-practice-repo-chart');
  if (repoTrend && repoSelect && repoCanvas && data.repositoryTrends.length) {
    repoTrend.hidden = false;
    function repoDatasets(index) {
      var series = data.repositoryTrends[index] || data.repositoryTrends[0];
      return [
        { label: 'Team total', data: series.team, borderColor: accent, backgroundColor: accent, borderWidth: 2, pointRadius: 2 },
        { label: 'You', data: series.own, borderColor: own, backgroundColor: own, borderWidth: 2, pointRadius: 2 }
      ];
    }
    var repoChart = new Chart(repoCanvas, {
      type: 'line',
      data: { labels: data.trends.corrections.map(function(p) { return p.day; }), datasets: repoDatasets(0) },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { ticks: { color: muted, maxTicksLimit: narrow ? 6 : 12 }, grid: { color: grid } },
          y: { beginAtZero: true, ticks: { color: muted, precision: 0 }, grid: { color: grid }, title: { display: !narrow, text: 'moments', color: muted } }
        },
        plugins: {
          legend: { position: 'bottom', labels: { color: muted } },
          tooltip: { callbacks: { label: function(context) { return context.dataset.label + ': ' + context.parsed.y.toLocaleString('en-US'); } } }
        }
      }
    });
    repoSelect.addEventListener('change', function() {
      repoChart.data.datasets = repoDatasets(Number(repoSelect.value));
      repoChart.update();
    });
  }
  function adoptionChart(id, entries) {
    var canvas = document.getElementById(id);
    if (!canvas || !entries.length) return;
    new Chart(canvas, {
      type: 'bar',
      data: { labels: entries.map(function(e) { return e.name; }), datasets: [{ label: 'Share of active uploaders (%)', data: entries.map(function(e) { return e.value; }), backgroundColor: accent + 'bb', borderColor: accent, borderWidth: 1, borderRadius: 2 }] },
      options: {
        indexAxis: 'y', responsive: true, maintainAspectRatio: false,
        scales: {
          x: { beginAtZero: true, max: 100, ticks: { color: muted, callback: function(v) { return v + '%'; } }, grid: { color: grid } },
          y: { ticks: { color: muted }, grid: { color: grid } }
        },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function(context) { return context.parsed.x.toFixed(1) + '% of active uploaders'; } } }
        }
      }
    });
  }
  adoptionChart('team-practice-mcp-chart', data.adoption.mcp);
  adoptionChart('team-practice-skills-chart', data.adoption.skills);
})();`;
	return { sections, script };
}
