/**
 * Client-side "promote a team skill candidate to a skill" (issue #3048).
 *
 * The Team Server lists org-wide skill candidates only as content-free hashes with session
 * and uploader counts (see teamInsights.ts and docs/specs/team-practice-insights.md): it
 * never sees prompt text, so it cannot say what a candidate is. The client can. This module
 * re-clusters the user's own local sessions with the exact path the upload uses
 * ({@link clusterSkillCandidates}), and matches the resulting ids against the team's top
 * candidates from the existing authenticated `/api/team-insights` projection. A match is a
 * task the user repeats that several teammates also repeat: worth turning into a skill.
 *
 * Nothing new is uploaded: the match happens locally and the prompts in a match never leave
 * this machine. Pure (no VS Code API, no network), so every host can reuse it.
 */
import { clusterSkillCandidates, SKILL_CANDIDATE_ID_LENGTH, type PracticeInsightSessionSource } from './teamInsights';
import { MAX_EXAMPLE_PROMPTS } from './repeatedTasks';
import type { RepeatedTaskCluster } from './types';

/** One row of `practice.skillCandidates` in the `/api/team-insights` response. */
export interface TeamSkillCandidate {
	id: string;
	/** Sessions across the team (the viewer's included) in the selected period. */
	sessions: number;
	/** Distinct uploaders who hit this candidate, the viewer included when `ownSessions > 0`. */
	uploaders: number;
	/** The viewer's own sessions of this candidate. */
	ownSessions: number;
}

/** A local repeated task that matches a team skill candidate. */
export interface TeamSkillCandidateMatch {
	id: string;
	/** Other uploaders (not the viewer) who also hit this candidate. */
	teammates: number;
	/** Team-wide sessions of the candidate. */
	teamSessions: number;
	/** The user's own local cluster, merged across days: prompts are local only. */
	cluster: RepeatedTaskCluster;
}

/** "Several teammates": the fewest other uploaders a candidate needs before it is worth a prompt. */
export const MIN_TEAMMATES_FOR_SKILL_PROMPT = 2;

const CANDIDATE_ID_PATTERN = new RegExp(`^[0-9a-f]{${SKILL_CANDIDATE_ID_LENGTH}}$`);

function nonNegativeInteger(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** One validated candidate row, or undefined when the row is malformed. */
function parseTeamSkillCandidate(row: unknown): TeamSkillCandidate | undefined {
	if (!row || typeof row !== 'object') { return undefined; }
	const { id, sessions, uploaders, ownSessions } = row as Record<string, unknown>;
	if (typeof id !== 'string' || !CANDIDATE_ID_PATTERN.test(id)) { return undefined; }
	const parsedSessions = nonNegativeInteger(sessions);
	const parsedUploaders = nonNegativeInteger(uploaders);
	if (parsedSessions === undefined || parsedUploaders === undefined) { return undefined; }
	return { id, sessions: parsedSessions, uploaders: parsedUploaders, ownSessions: nonNegativeInteger(ownSessions) ?? 0 };
}

/**
 * Read `practice.skillCandidates` out of a `/api/team-insights` response body. Defensive:
 * an older server without practice insights, or a malformed row, yields no candidates
 * rather than an error.
 */
export function parseTeamSkillCandidates(body: unknown): TeamSkillCandidate[] {
	const practice = (body as { practice?: { skillCandidates?: unknown } } | null | undefined)?.practice;
	const rows = practice && typeof practice === 'object' ? practice.skillCandidates : undefined;
	if (!Array.isArray(rows)) { return []; }
	return rows.map(parseTeamSkillCandidate).filter((c): c is TeamSkillCandidate => c !== undefined);
}

/** Combine one task's day-level clusters into one: all sessions, the newest prompt, distinct examples. */
function mergeClusters(clusters: readonly RepeatedTaskCluster[]): RepeatedTaskCluster {
	const sessions = clusters.flatMap(c => c.sessions)
		.sort((a, b) => (b.lastInteraction ?? '').localeCompare(a.lastInteraction ?? ''));
	const newest = clusters.find(c => c.sessions.includes(sessions[0])) ?? clusters[0];
	const examples: string[] = [];
	for (const prompt of clusters.flatMap(c => [c.representativePrompt, ...(c.examplePrompts ?? [])])) {
		if (prompt !== newest.representativePrompt && !examples.includes(prompt)) { examples.push(prompt); }
	}
	return {
		...newest,
		sessionCount: clusters.reduce((total, c) => total + c.sessionCount, 0),
		repositories: [...new Set(clusters.flatMap(c => c.repositories))].sort(),
		sessions,
		examplePrompts: examples.slice(0, MAX_EXAMPLE_PROMPTS),
	};
}

/** Other uploaders (not the viewer) who hit a candidate. */
function teammatesOf(candidate: TeamSkillCandidate): number {
	return candidate.uploaders - (candidate.ownSessions > 0 ? 1 : 0);
}

/** Push `value` onto the list at `key`, creating the list on first use. */
function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) { list.push(value); } else { map.set(key, [value]); }
}

/** The local day-level clusters whose id is one of `ids`, grouped by id. */
function localClustersById(sources: readonly PracticeInsightSessionSource[], ids: ReadonlySet<string>): Map<string, RepeatedTaskCluster[]> {
	const byDay = new Map<string, PracticeInsightSessionSource[]>();
	for (const source of sources) { pushTo(byDay, source.day ?? '', source); }
	const local = new Map<string, RepeatedTaskCluster[]>();
	for (const daySources of byDay.values()) {
		for (const { id, cluster } of clusterSkillCandidates(daySources)) {
			if (ids.has(id)) { pushTo(local, id, cluster); }
		}
	}
	return local;
}

/**
 * Match the user's local repeated tasks against the team's skill candidates.
 *
 * Clusters per UTC day, exactly as the upload does (buildPracticeInsightsLookup), so a local
 * cluster carries the id the server aggregated it under. Returns the candidates at least
 * `minTeammates` other uploaders also hit, most teammates first, then most local sessions.
 */
export function matchTeamSkillCandidates(
	sources: readonly PracticeInsightSessionSource[],
	teamCandidates: readonly TeamSkillCandidate[],
	minTeammates: number = MIN_TEAMMATES_FOR_SKILL_PROMPT,
): TeamSkillCandidateMatch[] {
	const team = new Map(teamCandidates.filter(c => teammatesOf(c) >= minTeammates).map(c => [c.id, c]));
	if (team.size === 0) { return []; }
	return [...localClustersById(sources, new Set(team.keys())).entries()]
		.map(([id, clusters]) => ({
			id,
			teammates: teammatesOf(team.get(id)!),
			teamSessions: team.get(id)!.sessions,
			cluster: mergeClusters(clusters),
		}))
		.sort((a, b) => b.teammates - a.teammates || b.cluster.sessionCount - a.cluster.sessionCount || a.id.localeCompare(b.id));
}

/** The match to prompt about: the best one the user has not dismissed, if any. */
export function pickTeamSkillCandidateToPrompt(
	matches: readonly TeamSkillCandidateMatch[],
	dismissedIds: ReadonlySet<string> | readonly string[],
): TeamSkillCandidateMatch | undefined {
	const dismissed = dismissedIds instanceof Set ? dismissedIds : new Set(dismissedIds as readonly string[]);
	return matches.find(match => !dismissed.has(match.id));
}
