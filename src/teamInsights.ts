/**
 * Team-level practice insights (issue #2799): the aggregate-only reduction of the local
 * practice signals (repeated tasks / skill candidates, correction moments, skill usage)
 * that hosts may attach to a Team Server upload entry as its `practice` field.
 *
 * Everything this module emits is a count, a capped name→count map, or a 16-hex-char task
 * hash. Prompts, example prompts, shared keywords, correction snippets, file paths and
 * timestamps are consumed here and never leave this module — the privacy argument per
 * field is in docs/specs/team-practice-insights.md and
 * docs/sharing-server/TEAM-DATA-SCOPE.md. The sharing server validates the same closed
 * shape (sharing-server/src/validation/uploadSchema.ts) and only ever aggregates the
 * counts further.
 *
 * Pure (no VS Code API, no filesystem) so the extension, the desktop app and the CLI can
 * all reuse it; see the repo rule that hosts never reimplement shared logic.
 */
import { createHash } from 'crypto';
import { detectRepeatedTasks, type RepeatedTaskInput } from './repeatedTasks';
import type { CorrectionCounts, RepeatedTaskCluster, SkillCallUsage } from './types';
import { capNamedCounts } from './teamServer/sharingServerActivity';

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * One parsed session, reduced to what the practice aggregates need. The host scopes the
 * sources it passes in: skill candidates are computed over a whole day, corrections and
 * skill calls over one (day, workspace) group (see buildTeamPracticeInsights).
 */
export interface PracticeInsightSessionSource {
	/** Stable per-session key (the session file path); used for deterministic clustering, never uploaded. */
	file: string;
	/** UTC day (YYYY-MM-DD) the session's practice signals count toward; used by the host to group sources, never uploaded as such. */
	day?: string;
	/** Workspace id the session ran in; used by the host to group sources into per-(day, workspace) payloads. */
	workspaceId?: string;
	/** ISO timestamp of the session's last interaction; clustering order only, never uploaded. */
	lastInteraction?: string | null;
	/** The session's first user prompt; clustered locally, never uploaded. */
	firstUserPrompt?: string | null;
	/** The session's correction counters (see correctionDetection.ts); absent for formats without turn detail. */
	correctionCounts?: CorrectionCounts;
	/** The session's skill invocation counts. */
	skillCalls?: SkillCallUsage;
}

// ---------------------------------------------------------------------------
// Skill candidates (repeated tasks → org-wide skill candidates)
// ---------------------------------------------------------------------------

/** Maximum number of skill candidates uploaded per day. Mirrored by the server schema. */
export const PRACTICE_MAX_SKILL_CANDIDATES = 10;

/** Length of the candidate id (hex chars). Mirrored by the server schema. */
export const SKILL_CANDIDATE_ID_LENGTH = 16;

/**
 * Stable, content-free id of a repeated-task cluster: the first
 * {@link SKILL_CANDIDATE_ID_LENGTH} hex chars of the SHA-256 over the cluster's shared
 * keyword tokens, lower-cased and sorted. Two uploaders whose sessions describe the same
 * recurring task produce the same core tokens and therefore the same id, so the server
 * can group the task team-wide; the hash is not reversible to prompt text and carries no
 * identity, machine, workspace or time information.
 */
export function hashSkillCandidateId(sharedKeywords: readonly string[]): string {
	const canonical = [...sharedKeywords].map(k => k.toLowerCase()).sort().join('\u0000');
	return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, SKILL_CANDIDATE_ID_LENGTH);
}

/** One skill-candidate row of the upload: a task hash plus how often it recurred. */
export interface SkillCandidateAggregate {
	id: string;
	sessions: number;
}

/** One local repeated-task cluster and the content-free id it is uploaded as. */
export interface IdentifiedSkillCandidateCluster {
	id: string;
	/** The local cluster, prompts included. Stays on this machine; only `id` is ever uploaded. */
	cluster: RepeatedTaskCluster;
}

/**
 * Cluster the sessions' first user prompts with the repeated-task detection and give every
 * cluster its {@link hashSkillCandidateId} id. The one clustering path both the upload
 * ({@link buildSkillCandidateAggregates}) and the client-side match against the team's
 * candidates (teamSkillCandidates.ts) go through, so the two always agree on the id.
 */
export function clusterSkillCandidates(sources: readonly PracticeInsightSessionSource[]): IdentifiedSkillCandidateCluster[] {
	const inputs: RepeatedTaskInput[] = [];
	for (const source of sources) {
		if (!source.firstUserPrompt) { continue; }
		inputs.push({
			prompt: source.firstUserPrompt,
			session: { file: source.file, lastInteraction: source.lastInteraction ?? null },
		});
	}
	return detectRepeatedTasks(inputs).map(cluster => ({ id: hashSkillCandidateId(cluster.sharedKeywords), cluster }));
}

/**
 * Cluster the sessions' first user prompts with the existing repeated-task detection and
 * reduce every cluster to `{ id, sessions }` — the representative prompt, example
 * prompts and the keywords themselves are dropped here. Clusters that hash to the same
 * id merge. Returns the top {@link PRACTICE_MAX_SKILL_CANDIDATES} by sessions.
 */
export function buildSkillCandidateAggregates(sources: readonly PracticeInsightSessionSource[]): SkillCandidateAggregate[] {
	const byId = new Map<string, number>();
	for (const { id, cluster } of clusterSkillCandidates(sources)) {
		byId.set(id, (byId.get(id) ?? 0) + cluster.sessionCount);
	}
	return [...byId.entries()]
		.map(([id, sessions]) => ({ id, sessions }))
		.sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id))
		.slice(0, PRACTICE_MAX_SKILL_CANDIDATES);
}

/** Merge candidate lists computed over different slices of one day (e.g. per workspace). */
export function mergeSkillCandidateAggregates(lists: readonly (readonly SkillCandidateAggregate[])[]): SkillCandidateAggregate[] {
	const byId = new Map<string, number>();
	for (const list of lists) {
		for (const candidate of list) {
			byId.set(candidate.id, (byId.get(candidate.id) ?? 0) + candidate.sessions);
		}
	}
	return [...byId.entries()]
		.map(([id, sessions]) => ({ id, sessions }))
		.sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id))
		.slice(0, PRACTICE_MAX_SKILL_CANDIDATES);
}

// ---------------------------------------------------------------------------
// Correction hotspots
// ---------------------------------------------------------------------------

/** Correction counters of one (day, workspace) group — counts only, no snippets or files. */
export interface PracticeCorrectionsAggregate {
	/** All detected moments: user-corrections + edit-retries + edit-self-corrections + tool-errors + agent-self-corrections. */
	moments: number;
	userCorrections: number;
	/** Sessions in the group (the denominator for the share of sessions with corrections). */
	sessions: number;
	sessionsWithCorrections: number;
}

/** Total moments in one session's counts; retried/escalated subsets are not double counted. */
function correctionMomentTotal(counts: CorrectionCounts): number {
	return counts.userCorrections + counts.editRetries + counts.editSelfCorrections
		+ counts.toolErrors + counts.agentSelfCorrections;
}

/**
 * Sum the sessions' correction counters into the upload aggregate. Every source counts as
 * a session (formats without turn detail simply contribute zero moments), so the server
 * can compute the share of sessions that needed a correction. Returns undefined when
 * there are no sessions at all.
 */
export function buildCorrectionsAggregate(sources: readonly PracticeInsightSessionSource[]): PracticeCorrectionsAggregate | undefined {
	let moments = 0;
	let userCorrections = 0;
	let sessions = 0;
	let sessionsWithCorrections = 0;
	for (const source of sources) {
		sessions++;
		const counts = source.correctionCounts;
		if (!counts) { continue; }
		const total = correctionMomentTotal(counts);
		if (total > 0) { sessionsWithCorrections++; }
		moments += total;
		userCorrections += counts.userCorrections;
	}
	if (sessions === 0) { return undefined; }
	return { moments, userCorrections, sessions, sessionsWithCorrections };
}

// ---------------------------------------------------------------------------
// Skill adoption
// ---------------------------------------------------------------------------

/**
 * Skill invocation counts of the group as a name→count map, capped exactly like
 * `activity.toolsByName` (top 50 names, 128-char names, 10M count ceiling) by the shared
 * `capNamedCounts`. Skill names are workspace/user configuration vocabulary, the same
 * label class as tool and MCP server names.
 */
export function buildSkillsByName(sources: readonly PracticeInsightSessionSource[]): Record<string, number> | undefined {
	const merged: Record<string, number> = {};
	for (const source of sources) {
		const byName = source.skillCalls?.byName;
		if (!byName) { continue; }
		for (const [name, count] of Object.entries(byName)) {
			if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
				merged[name] = (merged[name] ?? 0) + count;
			}
		}
	}
	return capNamedCounts(merged);
}

// ---------------------------------------------------------------------------
// Combined upload payload
// ---------------------------------------------------------------------------

/**
 * The `practice` object of one upload entry. `skillCandidates` is day-level (the host
 * attaches the same list to every entry of that day), `corrections` and `skillsByName`
 * are scoped to the entry's (day, workspace). The server reads one representative row per
 * group, so these are never summed across an entry's sibling rows.
 */
export interface PracticeInsightsUpload {
	skillCandidates?: SkillCandidateAggregate[];
	corrections?: PracticeCorrectionsAggregate;
	skillsByName?: Record<string, number>;
}

/**
 * Build the `practice` payload for a group of sessions. Pass day-level candidates via
 * `options.skillCandidates` (computed once per day with
 * {@link buildSkillCandidateAggregates}); `corrections` and `skillsByName` are computed
 * from the given (day, workspace) sources. Empty parts are omitted; returns undefined
 * when there is nothing to report so the field is left out of the upload entirely.
 */
export function buildTeamPracticeInsights(
	sources: readonly PracticeInsightSessionSource[],
	options: { skillCandidates?: readonly SkillCandidateAggregate[] } = {},
): PracticeInsightsUpload | undefined {
	const corrections = buildCorrectionsAggregate(sources);
	const skillsByName = buildSkillsByName(sources);
	const skillCandidates = options.skillCandidates?.length ? options.skillCandidates.slice(0, PRACTICE_MAX_SKILL_CANDIDATES) : undefined;
	const payload: PracticeInsightsUpload = {
		...(skillCandidates ? { skillCandidates } : {}),
		...(corrections ? { corrections } : {}),
		...(skillsByName ? { skillsByName } : {}),
	};
	return Object.keys(payload).length > 0 ? payload : undefined;
}

// ---------------------------------------------------------------------------
// Host-side grouping into per-(day, workspace) payloads
// ---------------------------------------------------------------------------

/** Lookup key of one (day, workspace) group, as used by buildPracticeInsightsLookup and the upload callback. */
export function practiceLookupKey(day: string, workspaceId: string): string {
	return `${day}\u0000${workspaceId}`;
}

/** Group sources by a derived key, preserving input order within each group. */
function groupByKey(
	sources: readonly PracticeInsightSessionSource[],
	keyOf: (source: PracticeInsightSessionSource) => string,
): Map<string, PracticeInsightSessionSource[]> {
	const groups = new Map<string, PracticeInsightSessionSource[]>();
	for (const source of sources) {
		const key = keyOf(source);
		const group = groups.get(key);
		if (group) { group.push(source); } else { groups.set(key, [source]); }
	}
	return groups;
}

/**
 * Group session sources into the per-(day, workspace) `practice` payloads a host attaches to
 * upload entries via `getPracticeForRollup`. Skill candidates are computed once per day over
 * that day's sessions (across workspaces, so a task repeated in several repositories clusters
 * together) and attached to every group of the day; `corrections` and `skillsByName` are
 * computed per (day, workspace). Sources without a `day`/`workspaceId` are grouped under
 * empty keys, which the server still reads once per group.
 */
export function buildPracticeInsightsLookup(
	sources: readonly PracticeInsightSessionSource[],
): Map<string, PracticeInsightsUpload> {
	const lookup = new Map<string, PracticeInsightsUpload>();
	for (const [day, daySources] of groupByKey(sources, source => source.day ?? '')) {
		const dayCandidates = buildSkillCandidateAggregates(daySources);
		for (const [workspaceId, workspaceSources] of groupByKey(daySources, source => source.workspaceId ?? '')) {
			const payload = buildTeamPracticeInsights(workspaceSources, { skillCandidates: dayCandidates });
			if (payload) { lookup.set(practiceLookupKey(day, workspaceId), payload); }
		}
	}
	return lookup;
}
