import type { PracticeDeltaSignal, TeamPracticeDeltas } from '../teamPracticeDeltas.js';

/**
 * "Change vs previous period" card for the Team Insights practice sections (issue #3046):
 * each practice signal's team total and the viewer's own total, next to the preceding
 * window of the same length. Team aggregate and own numbers only — no peer rows, labels
 * or per-peer deltas exist in this data (see sharing-server/AGENTS.md).
 */

const SIGNALS: Array<{ key: Exclude<keyof TeamPracticeDeltas, 'previousStartDay' | 'previousEndDay'>; label: string }> = [
	{ key: 'correctionMoments', label: 'Correction moments' },
	{ key: 'skillCalls', label: 'Skill calls' },
	{ key: 'skillCandidateSessions', label: 'Skill-candidate sessions' },
	{ key: 'mcpCalls', label: 'MCP calls' },
];

const exact = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

function signalHasData(signal: PracticeDeltaSignal): boolean {
	return signal.team > 0 || signal.previousTeam > 0 || signal.own > 0 || signal.previousOwn > 0;
}

export function hasPracticeDeltaData(deltas: TeamPracticeDeltas): boolean {
	return SIGNALS.some(({ key }) => signalHasData(deltas[key]));
}

/** "+3 (+25.0%)", "−2 (−40.0%)", "+4 (new)" when the previous window was zero, "No change". */
export function formatPracticeChange(current: number, previous: number, changePercent: number | null): string {
	const diff = current - previous;
	if (diff === 0) return 'No change';
	const sign = diff > 0 ? '+' : '−';
	const percentText = changePercent === null ? 'new' : `${sign}${Math.abs(changePercent).toFixed(1)}%`;
	return `${sign}${exact(Math.abs(diff))} (${percentText})`;
}

export function renderPracticeDeltasCard(deltas: TeamPracticeDeltas, days: number): string {
	if (!hasPracticeDeltaData(deltas)) return '';
	const rows = SIGNALS.map(({ key, label }) => {
		const s = deltas[key];
		return `<tr>
  <th scope="row">${label}</th>
  <td>${exact(s.team)}</td><td>${exact(s.previousTeam)}</td><td>${formatPracticeChange(s.team, s.previousTeam, s.teamChangePercent)}</td>
  <td>${exact(s.own)}</td><td>${exact(s.previousOwn)}</td><td>${formatPracticeChange(s.own, s.previousOwn, s.ownChangePercent)}</td>
</tr>`;
	}).join('');
	return `<section class="card" aria-labelledby="team-practice-deltas">
    <div class="card-header"><h3 id="team-practice-deltas">Change vs previous ${days} days</h3></div>
    <p class="team-muted">Each practice signal this period next to the ${days} UTC days before it (${deltas.previousStartDay} to ${deltas.previousEndDay}), for the team total and for you — never per person. The current period includes today, so it may still grow. More corrections or skill calls is not by itself better or worse.</p>
    <div class="table-scroll"><table id="team-practice-deltas-table" class="sticky-first">
      <thead><tr><th scope="col">Signal</th><th scope="col">Team</th><th scope="col">Team, previous</th><th scope="col">Team change</th><th scope="col">You</th><th scope="col">You, previous</th><th scope="col">Your change</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </section>`;
}
