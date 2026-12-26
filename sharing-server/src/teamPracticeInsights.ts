import {
	getFluencyScoresForUsers,
	getTeamPracticeRows,
	type AdminPracticeRow,
	type TeamPracticeRow,
	type UploadActivity,
	type UploadPractice,
} from './db.js';
import { MAX_PRACTICE_SKILL_CANDIDATES, PRACTICE_SKILL_CANDIDATE_ID_LENGTH } from './config.js';

/**
 * Identity-free team practice insights (issue #2799): the aggregate-only rollup of the
 * per-entry `practice` uploads plus the team fluency distribution, with the viewer's own
 * numbers alongside. Counts and work-context labels only — never prompt text, snippets,
 * per-peer rows or per-member scores. See sharing-server/AGENTS.md and
 * docs/specs/team-practice-insights.md.
 */

/** One skill candidate (repeated task) across the team: hash, sessions and uploader count. */
export interface SkillCandidateSlice {
	id: string;
	sessions: number;
	uploaders: number;
	ownSessions: number;
}

export interface PracticeCorrectionsTotals {
	moments: number;
	userCorrections: number;
	sessions: number;
	sessionsWithCorrections: number;
}

/** Correction hotspot for one repository label (team aggregate plus the viewer's own). */
export interface CorrectionRepositorySlice {
	label: string;
	moments: number;
	userCorrections: number;
	sessions: number;
	sessionsWithCorrections: number;
	/** 100 × sessionsWithCorrections / sessions — the share of the repository's sessions that needed a correction. */
	sharePercent: number;
	uploaders: number;
	ownMoments: number;
	ownSessionsWithCorrections: number;
	ownSessions: number;
}

export interface PracticeNamedSlice {
	name: string;
	calls: number;
	activeUsers: number;
	ownCalls: number;
}

/** MCP server adoption: how many of the period's active uploaders called each server. */
export interface McpAdoptionSlice {
	name: string;
	calls: number;
	uploaders: number;
	/** 100 × uploaders / active uploaders in the period. */
	adoptionPercent: number;
	ownCalls: number;
}

export interface FluencyStageCount {
	stage: number;
	members: number;
}

export interface FluencyCategoryDistribution {
	category: string;
	stages: FluencyStageCount[];
}

/** Team fluency distribution: members per stage, overall and per category — histograms only. */
export interface TeamPracticeFluency {
	/** Active uploaders in the period whose stored fluency score parsed to a valid stage. */
	scoredMembers: number;
	selfOverallStage: number | null;
	overall: FluencyStageCount[];
	categories: FluencyCategoryDistribution[];
}

/** One day of a practice trend: the team aggregate and the viewer's own value. */
export interface PracticeTrendPoint {
	day: string;
	team: number;
	own: number;
}

/**
 * Per-day correction moments for one repository label (issue #3047): the team aggregate
 * plus the viewer's own value — never a per-peer series. One entry per repository in
 * `corrections.byRepository`, same order, so the drill-down is bounded by that cap.
 */
export interface RepositoryCorrectionTrend {
	label: string;
	points: PracticeTrendPoint[];
}

export interface TeamPracticeInsights {
	skillCandidates: SkillCandidateSlice[];
	corrections: {
		team: PracticeCorrectionsTotals & { uploaders: number };
		self: PracticeCorrectionsTotals;
		byRepository: CorrectionRepositorySlice[];
		/** Zero-filled daily correction moments for each repository in `byRepository`. */
		trendsByRepository: RepositoryCorrectionTrend[];
	};
	skills: PracticeNamedSlice[];
	mcpAdoption: McpAdoptionSlice[];
	fluency: TeamPracticeFluency;
	/**
	 * Per-day series (one zero-filled point per day of the period) for the practice signals:
	 * correction moments, skill calls and MCP calls — team aggregate plus the viewer's own,
	 * never a per-peer series (see sharing-server/AGENTS.md).
	 */
	trends: {
		corrections: PracticeTrendPoint[];
		skillCalls: PracticeTrendPoint[];
		mcpCalls: PracticeTrendPoint[];
	};
}

const NAMED_SLICE_CAP = 15;
const REPOSITORY_CAP = 20;
/** Rows uploaded without a readable workspace name fold into one fixed bucket; hashed IDs are never shown. */
const UNNAMED_REPOSITORY_LABEL = 'Unnamed workspaces';
const FLUENCY_STAGES = [1, 2, 3, 4];
/** Defense in depth: the upload schema already enforces this; the pure form re-checks it. */
const SKILL_CANDIDATE_ID_PATTERN = new RegExp(`^[0-9a-f]{${PRACTICE_SKILL_CANDIDATE_ID_LENGTH}}$`);
/** Mirrors the /api/fluency-score payload cap in routes/api.ts. */
const MAX_FLUENCY_CATEGORIES = 100;
const MAX_FLUENCY_CATEGORY_NAME_LENGTH = 128;

function parseJson(json: string | null): unknown {
	if (!json) return undefined;
	try {
		return JSON.parse(json);
	} catch {
		return undefined;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asPractice(value: unknown): UploadPractice | undefined {
	const record = asRecord(value);
	return record ? record as unknown as UploadPractice : undefined;
}

function asActivity(value: unknown): UploadActivity | undefined {
	const record = asRecord(value);
	return record ? record as unknown as UploadActivity : undefined;
}

function nonNegativeInt(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

interface CandidateAccumulator { sessions: number; ownSessions: number; users: Set<number> }
interface NamedAccumulator { calls: number; ownCalls: number; users: Set<number> }
interface CorrectionsAccumulator extends PracticeCorrectionsTotals { users: Set<number> }

interface RepositoryAccumulator extends CorrectionRepositorySlice { users: Set<number> }

function emptyCorrections(): CorrectionsAccumulator {
	return { moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0, users: new Set() };
}

function addCorrections(target: PracticeCorrectionsTotals, source: UploadPractice['corrections']): void {
	target.moments += nonNegativeInt(source?.moments);
	target.userCorrections += nonNegativeInt(source?.userCorrections);
	target.sessions += nonNegativeInt(source?.sessions);
	target.sessionsWithCorrections += nonNegativeInt(source?.sessionsWithCorrections);
}

/**
 * Build the team practice insights for `[startDay, endDay]` (inclusive UTC dates) as seen
 * by `viewerId`. `days` is the ordered list of dates in the period; `activeUserIds` are
 * the users with positive tokens or interactions in it (they scope the fluency
 * distribution and the MCP adoption denominator).
 */
export function computeTeamPracticeInsights(
	viewerId: number,
	startDay: string,
	endDay: string,
	days: string[],
	activeUserIds: readonly number[],
): TeamPracticeInsights {
	return computeTeamPracticeInsightsFromRows(
		getTeamPracticeRows(startDay, endDay),
		getFluencyScoresForUsers(activeUserIds),
		viewerId,
		days,
		activeUserIds,
	);
}

/** Pure form of {@link computeTeamPracticeInsights}; the rows and score blobs are injected for tests. */
export function computeTeamPracticeInsightsFromRows(
	rows: TeamPracticeRow[],
	fluencyScores: Array<{ id: number; fluency_score_json: string | null }>,
	viewerId: number,
	days: readonly string[],
	activeUserIds: readonly number[],
): TeamPracticeInsights {
	const daySet = new Set(days);
	const activeSet = new Set(activeUserIds);
	const activeUserCount = activeUserIds.length;

	// Uploads replace a machine's (dataset, day) wholesale, so every row of a group carries the
	// same payload; keep the last (highest id) row per group as the representative. The machine
	// is part of the group because each one reports only its own sessions; it is never projected.
	const workspaceGroups = new Map<string, { row: TeamPracticeRow; practice: UploadPractice }>();
	const dayGroups = new Map<string, { row: TeamPracticeRow; practice: UploadPractice }>();
	const mcpServers = new Map<string, NamedAccumulator>();
	// Per-day trend accumulators, zero-filled for every day of the period.
	const newTrendMap = (): Map<string, { team: number; own: number }> => new Map(days.map(day => [day, { team: 0, own: 0 }]));
	const correctionsTrend = newTrendMap();
	const skillCallsTrend = newTrendMap();
	const mcpCallsTrend = newTrendMap();

	for (const row of rows) {
		if (!daySet.has(row.day)) continue;
		const isSelf = row.user_id === viewerId;
		const practice = asPractice(parseJson(row.practice_json));
		if (practice && (practice.corrections || practice.skillsByName)) {
			workspaceGroups.set(`${row.user_id}\u0000${row.dataset_id}\u0000${row.machine_id}\u0000${row.day}\u0000${row.workspace_id}`, { row, practice });
		}
		if (practice?.skillCandidates?.length) {
			dayGroups.set(`${row.user_id}\u0000${row.dataset_id}\u0000${row.machine_id}\u0000${row.day}`, { row, practice });
		}
		// MCP call counters are additive across an entry's sibling rows (same as the
		// activity breakdowns), so they are read from every row, not just representatives.
		const activity = asActivity(parseJson(row.activity_json));
		if (activity?.mcpByServer) {
			const point = mcpCallsTrend.get(row.day);
			for (const [name, calls] of Object.entries(activity.mcpByServer)) {
				const count = nonNegativeInt(calls);
				if (!name || count <= 0) continue;
				const entry = mcpServers.get(name) ?? { calls: 0, ownCalls: 0, users: new Set<number>() };
				entry.calls += count;
				entry.users.add(row.user_id);
				if (isSelf) entry.ownCalls += count;
				mcpServers.set(name, entry);
				if (point) {
					point.team += count;
					if (isSelf) point.own += count;
				}
			}
		}
	}

	const candidates = new Map<string, CandidateAccumulator>();
	const teamCorrections = emptyCorrections();
	const selfCorrections: PracticeCorrectionsTotals = { moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0 };
	const byRepository = new Map<string, RepositoryAccumulator>();
	const repositoryTrends = new Map<string, Map<string, { team: number; own: number }>>();
	const skills = new Map<string, NamedAccumulator>();

	for (const { row, practice } of dayGroups.values()) {
		const isSelf = row.user_id === viewerId;
		for (const candidate of practice.skillCandidates ?? []) {
			if (typeof candidate?.id !== 'string' || !SKILL_CANDIDATE_ID_PATTERN.test(candidate.id)) continue;
			if (!Number.isFinite(candidate?.sessions)) continue;
			const sessions = nonNegativeInt(candidate.sessions);
			if (sessions <= 0) continue;
			const entry = candidates.get(candidate.id) ?? { sessions: 0, ownSessions: 0, users: new Set<number>() };
			entry.sessions += sessions;
			entry.users.add(row.user_id);
			if (isSelf) entry.ownSessions += sessions;
			candidates.set(candidate.id, entry);
		}
	}

	for (const { row, practice } of workspaceGroups.values()) {
		const isSelf = row.user_id === viewerId;
		if (practice.corrections) {
			addCorrections(teamCorrections, practice.corrections);
			teamCorrections.users.add(row.user_id);
			if (isSelf) addCorrections(selfCorrections, practice.corrections);
			const trend = correctionsTrend.get(row.day);
			if (trend) {
				trend.team += nonNegativeInt(practice.corrections.moments);
				if (isSelf) trend.own += nonNegativeInt(practice.corrections.moments);
			}
			const label = (row.workspace_name ?? '').trim() || UNNAMED_REPOSITORY_LABEL;
			let repo = byRepository.get(label);
			if (!repo) {
				repo = { label, moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0, sharePercent: 0, uploaders: 0, ownMoments: 0, ownSessionsWithCorrections: 0, ownSessions: 0, users: new Set() };
				byRepository.set(label, repo);
			}
			addRepositoryTrendPoint(repositoryTrends, label, row.day, nonNegativeInt(practice.corrections.moments), isSelf, days);
			const c = practice.corrections;
			repo.moments += nonNegativeInt(c.moments);
			repo.userCorrections += nonNegativeInt(c.userCorrections);
			repo.sessions += nonNegativeInt(c.sessions);
			repo.sessionsWithCorrections += nonNegativeInt(c.sessionsWithCorrections);
			repo.users.add(row.user_id);
			if (isSelf) {
				repo.ownMoments += nonNegativeInt(c.moments);
				repo.ownSessionsWithCorrections += nonNegativeInt(c.sessionsWithCorrections);
				repo.ownSessions += nonNegativeInt(c.sessions);
			}
		}
		if (practice.skillsByName) {
			let dayCalls = 0;
			for (const [name, calls] of Object.entries(practice.skillsByName)) {
				const count = nonNegativeInt(calls);
				if (!name || count <= 0) continue;
				dayCalls += count;
				const entry = skills.get(name) ?? { calls: 0, ownCalls: 0, users: new Set<number>() };
				entry.calls += count;
				entry.users.add(row.user_id);
				if (isSelf) entry.ownCalls += count;
				skills.set(name, entry);
			}
			const trend = skillCallsTrend.get(row.day);
			if (trend && dayCalls > 0) {
				trend.team += dayCalls;
				if (isSelf) trend.own += dayCalls;
			}
		}
	}

	const skillCandidates: SkillCandidateSlice[] = [...candidates.entries()]
		.map(([id, entry]) => ({ id, sessions: entry.sessions, uploaders: entry.users.size, ownSessions: entry.ownSessions }))
		.sort((a, b) => b.sessions - a.sessions || a.id.localeCompare(b.id))
		.slice(0, MAX_PRACTICE_SKILL_CANDIDATES);

	const finishNamed = (map: Map<string, NamedAccumulator>): PracticeNamedSlice[] => [...map.entries()]
		.map(([name, entry]) => ({ name, calls: entry.calls, activeUsers: entry.users.size, ownCalls: entry.ownCalls }))
		.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
		.slice(0, NAMED_SLICE_CAP);

	const mcpAdoption: McpAdoptionSlice[] = [...mcpServers.entries()]
		.map(([name, entry]) => ({
			name,
			calls: entry.calls,
			uploaders: entry.users.size,
			adoptionPercent: activeUserCount ? entry.users.size / activeUserCount * 100 : 0,
			ownCalls: entry.ownCalls,
		}))
		.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
		.slice(0, NAMED_SLICE_CAP);

	const repositories: CorrectionRepositorySlice[] = [...byRepository.values()]
		.map(({ users, ...repo }) => ({
			...repo,
			uploaders: users.size,
			sharePercent: repo.sessions ? repo.sessionsWithCorrections / repo.sessions * 100 : 0,
		}))
		.sort((a, b) => b.moments - a.moments || a.label.localeCompare(b.label))
		.slice(0, REPOSITORY_CAP);

	return {
		skillCandidates,
		corrections: {
			team: {
				moments: teamCorrections.moments,
				userCorrections: teamCorrections.userCorrections,
				sessions: teamCorrections.sessions,
				sessionsWithCorrections: teamCorrections.sessionsWithCorrections,
				uploaders: teamCorrections.users.size,
			},
			self: selfCorrections,
			byRepository: repositories,
			trendsByRepository: repositories.map(({ label }) => ({
				label,
				points: finishTrend(repositoryTrends.get(label) ?? new Map(days.map(day => [day, { team: 0, own: 0 }]))),
			})),
		},
		skills: finishNamed(skills),
		mcpAdoption,
		fluency: buildFluencyDistribution(fluencyScores, activeSet, viewerId),
		trends: {
			corrections: finishTrend(correctionsTrend),
			skillCalls: finishTrend(skillCallsTrend),
			mcpCalls: finishTrend(mcpCallsTrend),
		},
	};
}

/** Add one representative row's correction moments to its repository's zero-filled daily series. */
function addRepositoryTrendPoint(
	trends: Map<string, Map<string, { team: number; own: number }>>,
	label: string,
	day: string,
	moments: number,
	isSelf: boolean,
	days: readonly string[],
): void {
	let series = trends.get(label);
	if (!series) {
		series = new Map(days.map(d => [d, { team: 0, own: 0 }]));
		trends.set(label, series);
	}
	const point = series.get(day);
	if (!point) return;
	point.team += moments;
	if (isSelf) point.own += moments;
}

/** Zero-filled daily series in period order: team aggregate plus the viewer's own value. */
function finishTrend(map: Map<string, { team: number; own: number }>): PracticeTrendPoint[] {
	return [...map.entries()].map(([day, point]) => ({ day, team: point.team, own: point.own }));
}

function buildFluencyDistribution(
	fluencyScores: Array<{ id: number; fluency_score_json: string | null }>,
	activeSet: ReadonlySet<number>,
	viewerId: number,
): TeamPracticeFluency {
	const overall = new Map<number, number>();
	const categories = new Map<string, Map<number, number>>();
	let scoredMembers = 0;
	let selfOverallStage: number | null = null;
	for (const row of fluencyScores) {
		if (!activeSet.has(row.id)) continue;
		const parsed = asRecord(parseJson(row.fluency_score_json));
		if (!parsed) continue;
		const overallStage = parsed.overallStage;
		if (!Number.isInteger(overallStage) || (overallStage as number) < 1 || (overallStage as number) > 4) continue;
		scoredMembers++;
		overall.set(overallStage as number, (overall.get(overallStage as number) ?? 0) + 1);
		if (row.id === viewerId) selfOverallStage = overallStage as number;
		const cats = parsed.categories;
		if (!Array.isArray(cats)) continue;
		for (const cat of cats.slice(0, MAX_FLUENCY_CATEGORIES)) {
			const record = asRecord(cat);
			if (!record) continue;
			const name = record.category;
			const stage = record.stage;
			if (typeof name !== 'string' || name.length === 0 || name.length > MAX_FLUENCY_CATEGORY_NAME_LENGTH) continue;
			if (!Number.isInteger(stage) || (stage as number) < 1 || (stage as number) > 4) continue;
			let stages = categories.get(name);
			if (!stages) { stages = new Map(); categories.set(name, stages); }
			stages.set(stage as number, (stages.get(stage as number) ?? 0) + 1);
		}
	}
	const stageCounts = (map: Map<number, number>): FluencyStageCount[] =>
		FLUENCY_STAGES.map(stage => ({ stage, members: map.get(stage) ?? 0 }));
	return {
		scoredMembers,
		selfOverallStage,
		overall: stageCounts(overall),
		categories: [...categories.entries()]
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([category, stages]) => ({ category, stages: stageCounts(stages) })),
	};
}

// ---------------------------------------------------------------------------
// Admin-only named view
// ---------------------------------------------------------------------------

/** Per-login practice aggregates for the admin dashboard. Admin-only surface (see /admin). */
export interface AdminPracticeUser {
	login: string;
	/** Sum of sessions across the user's distinct skill-candidate hashes. */
	skillCandidateSessions: number;
	/** Number of distinct skill-candidate hashes the user uploaded. */
	skillCandidates: number;
	corrections: PracticeCorrectionsTotals;
	/** Most-used skills by this user, by calls. */
	topSkills: Array<{ name: string; calls: number }>;
}

const ADMIN_TOP_SKILLS = 5;

/**
 * Admin-only: roll the practice rows up per GitHub login. Same dedup as the member view —
 * one representative row per (user, dataset, machine, day, workspace), and
 * the day-level skill candidates once per (user, dataset, machine, day) — then sum per login.
 * Pure; exported for tests. Never reachable from member surfaces.
 */
export function computeAdminPracticeInsights(rows: AdminPracticeRow[]): AdminPracticeUser[] {
	const groups = new Map<string, { row: AdminPracticeRow; practice: UploadPractice }>();
	for (const row of rows) {
		const practice = asPractice(parseJson(row.practice_json));
		if (!practice) continue;
		groups.set(`${row.user_id}\u0000${row.dataset_id}\u0000${row.machine_id}\u0000${row.day}\u0000${row.workspace_id}`, { row, practice });
	}
	const users = new Map<string, AdminPracticeUser & { candidateIds: Set<string>; skills: Map<string, number> }>();
	const candidateDays = new Set<string>();
	for (const { row, practice } of groups.values()) {
		let user = users.get(row.github_login);
		if (!user) {
			user = {
				login: row.github_login,
				skillCandidateSessions: 0,
				skillCandidates: 0,
				corrections: { moments: 0, userCorrections: 0, sessions: 0, sessionsWithCorrections: 0 },
				topSkills: [],
				candidateIds: new Set<string>(),
				skills: new Map<string, number>(),
			};
			users.set(row.github_login, user);
		}
		// Every workspace of a day repeats the same candidate list, so read it from the first one.
		const candidateDay = `${row.user_id}\u0000${row.dataset_id}\u0000${row.machine_id}\u0000${row.day}`;
		const dayCandidates = candidateDays.has(candidateDay) ? [] : practice.skillCandidates ?? [];
		if (dayCandidates.length > 0) { candidateDays.add(candidateDay); }
		for (const candidate of dayCandidates) {
			if (typeof candidate?.id !== 'string' || !SKILL_CANDIDATE_ID_PATTERN.test(candidate.id)) continue;
			const sessions = nonNegativeInt(candidate.sessions);
			if (sessions <= 0) continue;
			user.skillCandidateSessions += sessions;
			user.candidateIds.add(candidate.id);
		}
		if (practice.corrections) addCorrections(user.corrections, practice.corrections);
		for (const [name, calls] of Object.entries(practice.skillsByName ?? {})) {
			const count = nonNegativeInt(calls);
			if (!name || count <= 0) continue;
			user.skills.set(name, (user.skills.get(name) ?? 0) + count);
		}
	}
	return [...users.values()]
		.map(({ candidateIds, skills, ...user }) => ({
			...user,
			skillCandidates: candidateIds.size,
			topSkills: [...skills.entries()]
				.map(([name, calls]) => ({ name, calls }))
				.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
				.slice(0, ADMIN_TOP_SKILLS),
		}))
		.sort((a, b) => b.skillCandidateSessions - a.skillCandidateSessions || b.corrections.moments - a.corrections.moments || a.login.localeCompare(b.login));
}
