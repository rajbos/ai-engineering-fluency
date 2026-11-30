import type { TeamInsights } from '../teamInsights.js';
import { escapeHtml } from './teamBreakdownPage.js';

/**
 * Member-facing HTML for the practice-insights sections on Team Insights (issue #2799):
 * skill candidates, correction hotspots per repository, skill and MCP adoption, and the
 * team fluency distribution.
 *
 * Every label rendered here is a work-context label (a repository folder name, a skill or
 * MCP server name) or a 16-hex-char task hash — the same label classes the data separation
 * contract already allows as team aggregates, each next to the viewer's own numbers. No
 * peer rows, per-member scores, prompt text or snippets exist in this data; see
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
		|| practice.fluency.scoredMembers > 0;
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
  </section>`;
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

/** Practice-insights cards to place inside the Team Insights page (empty string when there is nothing to show). */
export function renderTeamPractice(data: TeamInsights): string {
	if (!hasPracticeData(data)) {
		return `<section class="card" aria-labelledby="team-practice">
    <div class="card-header"><h3 id="team-practice">Practice insights</h3></div>
    <p class="team-muted">No practice insights were uploaded in this period yet. Skill candidates, correction hotspots, skill and MCP adoption and the fluency distribution appear here once teammates run a client version that sends them — all as team aggregates, never per person.</p>
  </section>`;
	}
	return [
		skillCandidatesCard(data),
		correctionsCard(data),
		skillsCard(data),
		mcpAdoptionCard(data),
		fluencyCard(data),
	].filter(Boolean).join('\n');
}
