/**
 * Session parent/child hierarchy enrichment for the Sessions list and Log viewer.
 *
 * Three ecosystems record a parent link per session, each in its own store:
 *   - Copilot CLI: `workspace_parent_links` in ~/.copilot/data.db (via CopilotAppDataAccess), plus
 *                  Copilot app Projects: coordinator → child sessions in `persistent_project_assignments`
 *   - pi:          the `parentSession` header field / nested child paths in each session JSONL
 *   - Mistral Vibe: `parent_session_id` / `child_sessions` in each session's meta.json
 *                  (both the legacy session_* layout and the unified store; see mistralvibe.ts), plus
 *                  desktop coordinators: `started_session_ids` / `started_by_session_id` (vibeProjects.ts)
 *   - Claude Code:  side sessions a Claude desktop session started (`spawnedFrom` in the app's
 *                  session metadata; see src/claudeCodeProjects.ts)
 *
 * The enrich functions below populate `parentInfo` / `childInfo` / `totalChildCount` on
 * SessionFileDetails — the webview renders those as the ↑ Parent / ↓ Children badges.
 * The multi-agent-parent COUNTING (UsageAnalysisPeriod.multiAgentParentSessions and the
 * daily Agentic trend) lives in shared src/multiAgentSources.ts, which hosts drive through
 * one MultiAgentSource list; this module adds the host-only Copilot data.db source to it.
 * All errors are suppressed — hierarchy is an optional enrichment.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { CopilotProjectMembership, CopilotProjectRecord, SessionFileDetails, SessionRelationRef } from '../../../src/types';
import { normalizePath } from '../../../src/workspaceHelpers';
import { MistralVibeDataAccess } from '../../../src/mistralvibe';
import { compareTimestampsNewestFirst } from '../../../src/vibeProjects';
import { PiDataAccess } from '../../../src/pi';
import type { MultiAgentSource } from '../../../src/multiAgentSources';
import { extractClaudeCodeSessionId, type ClaudeCodeProjectsAccess } from '../../../src/claudeCodeProjects';
import type { CopilotAppDataAccess } from '../copilotAppData';

/**
 * The Copilot CLI multi-agent source (host-only: needs ~/.copilot/data.db via sql.js).
 * `getSessionHierarchy` only returns uuids that appear in a parent/child link, so a candidate
 * absent from the map simply has 0 children — the MultiAgentSource contract.
 */
export function createCopilotCliMultiAgentSource(
	copilotAppData: CopilotAppDataAccess,
	extractCliUuid: (sessionFile: string) => string | null,
): MultiAgentSource {
	return {
		id: 'copilot-cli',
		extractId: (f) => extractCliUuid(f),
		getChildCounts: async (ids) => {
			const hierarchy = await copilotAppData.getSessionHierarchy(ids);
			const counts = new Map<string, number>();
			for (const [uuid, node] of hierarchy) { counts.set(uuid, node.totalChildCount); }
			return counts;
		},
	};
}

/**
 * Enrich Copilot CLI sessions in `files` with parent/child hierarchy data
 * read from ~/.copilot/data.db. All other session types are left untouched.
 * Errors are suppressed — hierarchy is an optional enrichment.
 */
export async function enrichCopilotSessionHierarchy(
	copilotAppData: CopilotAppDataAccess,
	extractCliUuid: (sessionFile: string) => string | null,
	files: SessionFileDetails[],
): Promise<void> {
	// Build uuid → SessionFileDetails map for Copilot CLI sessions only.
	const uuidToDetails = new Map<string, SessionFileDetails>();
	for (const details of files) {
		const uuid = extractCliUuid(details.file);
		if (uuid) { uuidToDetails.set(uuid, details); }
	}
	if (uuidToDetails.size === 0) { return; }

	try {
		const [hierarchy, projects] = await Promise.all([
			copilotAppData.getSessionHierarchy([...uuidToDetails.keys()]),
			copilotAppData.getProjectMemberships(),
		]);
		for (const [uuid, project] of projects) {
			const details = uuidToDetails.get(uuid);
			if (details) { details.project = project; }
		}
		for (const [uuid, node] of hierarchy) {
			const details = uuidToDetails.get(uuid);
			if (!details) { continue; }
			if (node.parentUuid) {
				const ref: SessionRelationRef = {
					uuid: node.parentUuid,
					name: node.parentName ?? node.parentUuid,
					sessionFile: uuidToDetails.get(node.parentUuid)?.file,
				};
				details.parentInfo = ref;
			}
			if (node.childUuids.length > 0) {
				// node.childUuids is already newest first (data.db last activity).
				details.childInfo = node.childUuids.map(cUuid => {
					const lastActivity = node.childLastActivity?.get(cUuid) ?? uuidToDetails.get(cUuid)?.lastInteraction ?? undefined;
					return {
						uuid: cUuid,
						name: node.childNames.get(cUuid) ?? cUuid,
						sessionFile: uuidToDetails.get(cUuid)?.file,
						...(lastActivity ? { lastActivity } : {}),
					} satisfies SessionRelationRef;
				});
				details.totalChildCount = node.totalChildCount;
			}
		}
	} catch { /* hierarchy is optional — never surface errors */ }
}

/**
 * Enrich Claude Code sessions in `files` that belong to a Claude Code project (a Claude desktop
 * session that started side sessions): the project membership, the coordinator as a child's
 * parent, and a coordinator's children newest first. Other sessions are left untouched.
 * Errors are suppressed — hierarchy is an optional enrichment.
 */
export async function enrichClaudeCodeSessionHierarchy(
	access: Pick<ClaudeCodeProjectsAccess, 'get'> | undefined,
	files: SessionFileDetails[],
): Promise<void> {
	if (!access) { return; }
	const uuidToDetails = new Map<string, SessionFileDetails>();
	for (const details of files) {
		const uuid = extractClaudeCodeSessionId(details.file);
		if (uuid) { uuidToDetails.set(uuid, details); }
	}
	if (uuidToDetails.size === 0) { return; }
	try {
		const projects = await access.get();
		if (projects.memberships.size === 0) { return; }
		const records = new Map(projects.records.map(r => [r.sessionId, r] as const));
		const filesByProject = new Map<string, Promise<Map<string, string>>>();
		const filesOf = (record: CopilotProjectRecord) => {
			if (!filesByProject.has(record.sessionId)) { filesByProject.set(record.sessionId, existingFiles(record, projects.childFiles)); }
			return filesByProject.get(record.sessionId)!;
		};
		for (const [uuid, details] of uuidToDetails) {
			const project = projects.memberships.get(uuid);
			if (!project) { continue; }
			details.project = project;
			const record = records.get(project.projectSessionId);
			if (record) { applyClaudeProjectRelations(details, project.role, record, uuidToDetails, await filesOf(record)); }
		}
	} catch { /* hierarchy is optional — never surface errors */ }
}

/**
 * The derived transcript paths of a project's sessions that exist on disk: the app's metadata can
 * outlive a transcript, and a link to a missing file cannot open.
 */
async function existingFiles(record: CopilotProjectRecord, transcripts: ReadonlyMap<string, string>): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	await Promise.all([record.sessionId, ...record.children.map(c => c.sessionId)].map(async id => {
		const file = transcripts.get(id);
		if (!file) { return; }
		try {
			await fs.promises.access(file);
			found.set(id, file);
		} catch { /* transcript gone: leave the link off */ }
	}));
	return found;
}

/** A child's parent badge (the coordinator), or a coordinator's children newest first. */
function applyClaudeProjectRelations(
	details: SessionFileDetails,
	role: 'coordinator' | 'child',
	record: CopilotProjectRecord,
	uuidToDetails: ReadonlyMap<string, SessionFileDetails>,
	childFiles: ReadonlyMap<string, string>,
): void {
	if (role === 'child') {
		if (details.parentInfo) { return; }
		const parentFile = uuidToDetails.get(record.sessionId)?.file ?? childFiles.get(record.sessionId);
		details.parentInfo = { uuid: record.sessionId, name: record.name, ...(parentFile ? { sessionFile: parentFile } : {}) };
		return;
	}
	if (record.children.length === 0 || details.childInfo) { return; }
	// record.children is already newest first (the app's last activity).
	details.childInfo = record.children.map(child => {
		const file = uuidToDetails.get(child.sessionId)?.file ?? childFiles.get(child.sessionId);
		return {
			uuid: child.sessionId,
			name: child.title ?? child.sessionId,
			...(file ? { sessionFile: file } : {}),
			...(child.lastActivity ? { lastActivity: child.lastActivity } : {}),
		} satisfies SessionRelationRef;
	});
	details.totalChildCount = record.children.length;
}

/**
 * Enrich Pi sessions in `files` with parent/child hierarchy data derived from
 * the `parentSession` field in each session's JSONL header.
 * All other session types are left untouched.
 * Errors are suppressed — hierarchy is an optional enrichment.
 */
export async function enrichPiSessionHierarchy(files: SessionFileDetails[]): Promise<void> {
	const pi = new PiDataAccess();
	const piFiles = files.filter(f => pi.isPiSessionFile(f.file));
	if (piFiles.length === 0) { return; }

	// Normalise a path for platform-independent comparison.
	const norm = (p: string) => normalizePath(p);

	// Build normalised-path → SessionFileDetails map.
	const pathToDetails = new Map<string, SessionFileDetails>();
	for (const details of piFiles) {
		pathToDetails.set(norm(details.file), details);
	}

	// Discover parent links.
	// Primary: path-based detection (pi nests child sessions under {parentId}/{hash}/run-N/session.jsonl).
	// Fallback: header-based parentSession field (future pi versions may use this).
	const parentByChild = new Map<string, string>();     // normChildPath → normParentPath
	const childrenByParent = new Map<string, string[]>(); // normParentPath → normChildPaths[]
	await Promise.all(piFiles.map(async (details) => {
		try {
			const rawParent =
				pi.getParentSessionPathFromFilePath(details.file) ??
				await pi.getParentSessionPath(details.file);
			if (!rawParent) { return; }
			const normChild = norm(details.file);
			const normParent = norm(rawParent);
			parentByChild.set(normChild, normParent);
			if (!childrenByParent.has(normParent)) { childrenByParent.set(normParent, []); }
			childrenByParent.get(normParent)!.push(normChild);
		} catch { /* skip unreadable sessions */ }
	}));

	// Apply parentInfo to child sessions.
	for (const [normChild, normParent] of parentByChild) {
		const childDetails = pathToDetails.get(normChild);
		if (!childDetails) { continue; }
		const parentDetails = pathToDetails.get(normParent);
		childDetails.parentInfo = {
			uuid: normParent,
			name: parentDetails?.title ?? path.basename(path.dirname(normParent)),
			sessionFile: parentDetails?.file,
		} satisfies SessionRelationRef;
	}

	// Apply childInfo to parent sessions.
	for (const [normParent, normChildren] of childrenByParent) {
		const parentDetails = pathToDetails.get(normParent);
		if (!parentDetails) { continue; }
		parentDetails.childInfo = normChildren.map(nc => {
			const childDetails = pathToDetails.get(nc);
			return {
				uuid: nc,
				name: childDetails?.title ?? path.basename(path.dirname(nc)),
				sessionFile: childDetails?.file,
			} satisfies SessionRelationRef;
		});
		parentDetails.totalChildCount = normChildren.length;
	}
}

/**
 * Enrich Mistral Vibe sessions in `files` with parent/child hierarchy data derived from
 * each session's meta.json `parent_session_id` (written on the subsession, in both the
 * legacy session_* layout and the unified store) and the parent's own `child_sessions`
 * list (unified store only). All other session types are left untouched.
 * Errors are suppressed — hierarchy is an optional enrichment.
 */
/** Links discovered among the loaded Vibe sessions, keyed by session id. */
interface VibeLoadedLinks {
	detailsBySessionId: Map<string, SessionFileDetails>;
	childSessionIdsBySessionId: Map<string, string[]>;
	parentIdByChildId: Map<string, string>;
	childIdsByParentId: Map<string, string[]>;
	/** A coordinator's own `started_session_ids` list (forward start links). */
	startedIdsBySessionId: Map<string, string[]>;
}

/** Read every loaded Vibe session's identity and build the parent/child link maps. */
async function collectVibeLinks(mistralVibe: MistralVibeDataAccess, vibeFiles: SessionFileDetails[]): Promise<VibeLoadedLinks> {
	const links: VibeLoadedLinks = {
		detailsBySessionId: new Map(),
		childSessionIdsBySessionId: new Map(),
		parentIdByChildId: new Map(),
		childIdsByParentId: new Map(),
		startedIdsBySessionId: new Map(),
	};
	await Promise.all(vibeFiles.map(async (details) => {
		try {
			const identity = await mistralVibe.getSessionIdentity(details.file);
			if (!identity.sessionId) { return; }
			links.detailsBySessionId.set(identity.sessionId, details);
			links.childSessionIdsBySessionId.set(identity.sessionId, [...new Set([...identity.childSessionIds, ...(identity.startedSessionIds ?? [])])]);
			if (identity.startedSessionIds?.length) { links.startedIdsBySessionId.set(identity.sessionId, identity.startedSessionIds); }
			// A desktop coordinator's started sessions are its children too (started_by_session_id).
			const parentId = identity.parentSessionId ?? identity.startedBySessionId;
			if (parentId) {
				links.parentIdByChildId.set(identity.sessionId, parentId);
				const siblings = links.childIdsByParentId.get(parentId) ?? [];
				siblings.push(identity.sessionId);
				links.childIdsByParentId.set(parentId, siblings);
			}
		} catch { /* skip unreadable sessions */ }
	}));
	reconcileVibeStartLinks(links);
	return links;
}

/**
 * Add the coordinators' forward start links to the edge maps: a listed child that does not link
 * back still gets its parent, and a coordinator whose children are all outside the loaded window
 * still gets an entry (and so its child count). A sub-session's own `parent_session_id` (or a
 * back-link) already in the map wins; children already listed are not added twice.
 */
function reconcileVibeStartLinks(links: VibeLoadedLinks): void {
	for (const [coordinatorId, startedIds] of links.startedIdsBySessionId) {
		const children = links.childIdsByParentId.get(coordinatorId) ?? [];
		for (const childId of startedIds) {
			if (childId === coordinatorId || !links.detailsBySessionId.has(childId)) { continue; }
			if (!links.parentIdByChildId.has(childId)) { links.parentIdByChildId.set(childId, coordinatorId); }
			if (links.parentIdByChildId.get(childId) === coordinatorId && !children.includes(childId)) { children.push(childId); }
		}
		links.childIdsByParentId.set(coordinatorId, children);
	}
}

/**
 * Meta path + title for a parent session that falls outside the loaded window, looked up beside
 * one of its loaded children first (a coordinator in the same WSL home).
 */
async function resolveExternalVibeParent(mistralVibe: MistralVibeDataAccess, parentId: string, childFile?: string): Promise<{ metaPath: string; title?: string } | undefined> {
	try {
		const metaPath = await mistralVibe.findSessionMetaById(parentId, childFile);
		if (!metaPath) { return undefined; }
		const meta = await mistralVibe.getSessionMeta(metaPath);
		return { metaPath, title: meta.title };
	} catch { return undefined; /* unresolvable parent — badge falls back to the raw id */ }
}

export async function enrichVibeSessionHierarchy(mistralVibe: MistralVibeDataAccess, files: SessionFileDetails[]): Promise<void> {
	const vibeFiles = files.filter(f => mistralVibe.isVibeSessionFile(f.file));
	if (vibeFiles.length === 0) { return; }

	const links = await collectVibeLinks(mistralVibe, vibeFiles);
	if (links.detailsBySessionId.size === 0) { return; }
	const memberships = await vibeProjectMemberships(mistralVibe, vibeFiles.map(f => f.file));
	addProjectParentLinks(links, memberships);

	// Resolve parents outside the loaded window, so a subsession's parent badge can
	// still name and link them.
	const childFileByParentId = new Map<string, string | undefined>();
	for (const [childId, parentId] of links.parentIdByChildId) {
		if (!childFileByParentId.has(parentId)) { childFileByParentId.set(parentId, links.detailsBySessionId.get(childId)?.file); }
	}
	const externalParentById = new Map<string, { metaPath: string; title?: string }>();
	await Promise.all([...childFileByParentId].map(async ([parentId, childFile]) => {
		if (links.detailsBySessionId.has(parentId)) { return; }
		const external = await resolveExternalVibeParent(mistralVibe, parentId, childFile);
		if (external) { externalParentById.set(parentId, external); }
	}));

	applyVibeParentInfo(links, externalParentById);
	applyVibeChildInfo(links);
	for (const [id, details] of links.detailsBySessionId) {
		const project = memberships.get(id);
		if (project && !details.project) { details.project = project; }
	}
}

/** Desktop coordinator memberships of the loaded sessions (src/vibeProjects.ts); empty when unreadable. */
async function vibeProjectMemberships(mistralVibe: MistralVibeDataAccess, loadedFiles: string[]): Promise<ReadonlyMap<string, CopilotProjectMembership>> {
	try {
		// The loaded files include sessions in running WSL homes, so their links resolve here too.
		return (await mistralVibe.getProjectSources(loadedFiles)).memberships;
	} catch {
		return new Map();
	}
}

/**
 * A loaded started session whose coordinator only lists it (no back-link), or whose coordinator is
 * outside the loaded window, still gets the coordinator as its parent. A sub-session's own
 * `parent_session_id` already in the map wins.
 */
function addProjectParentLinks(links: VibeLoadedLinks, memberships: ReadonlyMap<string, CopilotProjectMembership>): void {
	for (const id of links.detailsBySessionId.keys()) {
		const project = memberships.get(id);
		if (project?.role !== 'child' || project.projectSessionId === id || links.parentIdByChildId.has(id)) { continue; }
		links.parentIdByChildId.set(id, project.projectSessionId);
		if (!links.detailsBySessionId.has(project.projectSessionId)) { continue; }
		const siblings = links.childIdsByParentId.get(project.projectSessionId) ?? [];
		if (!siblings.includes(id)) { siblings.push(id); }
		links.childIdsByParentId.set(project.projectSessionId, siblings);
	}
}

/** Set parentInfo on every loaded child (sub-)session. */
function applyVibeParentInfo(links: VibeLoadedLinks, externalParentById: Map<string, { metaPath: string; title?: string }>): void {
	for (const [childId, parentId] of links.parentIdByChildId) {
		const childDetails = links.detailsBySessionId.get(childId);
		if (!childDetails) { continue; }
		const parentDetails = links.detailsBySessionId.get(parentId);
		const external = externalParentById.get(parentId);
		childDetails.parentInfo = {
			uuid: parentId,
			name: parentDetails?.title ?? external?.title ?? parentId,
			sessionFile: parentDetails?.file ?? external?.metaPath,
		} satisfies SessionRelationRef;
	}
}

/** Set childInfo + totalChildCount on every loaded parent session. */
function applyVibeChildInfo(links: VibeLoadedLinks): void {
	for (const [parentId, childIds] of links.childIdsByParentId) {
		const parentDetails = links.detailsBySessionId.get(parentId);
		if (!parentDetails) { continue; }
		// Newest activity first: a coordinator can start many sessions over weeks.
		parentDetails.childInfo = childIds.map(cId => {
			const c = links.detailsBySessionId.get(cId);
			return {
				uuid: cId,
				name: c?.title ?? cId,
				sessionFile: c?.file,
				...(c?.lastInteraction ? { lastActivity: c.lastInteraction } : {}),
			} satisfies SessionRelationRef;
		}).sort((a, b) => compareTimestampsNewestFirst(a.lastActivity, b.lastActivity));
		// The parent's own `child_sessions` list may name children outside the loaded
		// window, so take the max of both counts.
		const listed = links.childSessionIdsBySessionId.get(parentId)?.length ?? 0;
		parentDetails.totalChildCount = Math.max(listed, childIds.length);
	}
}
