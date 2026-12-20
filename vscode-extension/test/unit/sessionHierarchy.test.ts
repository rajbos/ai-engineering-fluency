import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MistralVibeDataAccess } from '../../../src/mistralvibe';
import type { SessionFileDetails } from '../../../src/types';
import { enrichVibeSessionHierarchy } from '../../../vscode-extension/src/analysis/sessionHierarchy';
import { SessionLogReader, type SessionLogReaderHost } from '../../../vscode-extension/src/services/sessionLogReader';

/**
 * Builds a temp VIBE_HOME with a legacy-layout parent session and two subsessions
 * (one legacy, one unified-store) pointing back at it via meta.json `parent_session_id`,
 * plus an unrelated root session. Returns the meta paths and a cleanup.
 */
function writeVibeHome(): {
	root: string;
	parentMeta: string;
	legacyChildMeta: string;
	unifiedChildMeta: string;
	otherRootMeta: string;
	parentId: string;
	legacyChildId: string;
	unifiedChildId: string;
	otherRootId: string;
	cleanup: () => void;
} {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-'));
	const parentId = 'aaaa1111-0000-0000-0000-000000000001';
	const legacyChildId = 'bbbb2222-0000-0000-0000-000000000002';
	const unifiedChildId = 'cccc3333-0000-0000-0000-000000000003';
	const otherRootId = 'dddd4444-0000-0000-0000-000000000004';
	const writeLegacy = (dirName: string, meta: unknown) => {
		const dir = path.join(root, 'logs', 'session', dirName);
		fs.mkdirSync(dir, { recursive: true });
		const metaPath = path.join(dir, 'meta.json');
		fs.writeFileSync(metaPath, JSON.stringify(meta));
		return metaPath;
	};
	const writeUnified = (id: string, meta: unknown) => {
		const dir = path.join(root, 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		const metaPath = path.join(dir, 'meta.json');
		fs.writeFileSync(metaPath, JSON.stringify(meta));
		return metaPath;
	};
	const parentMeta = writeLegacy('session_20260922_091515_aaaa1111', { session_id: parentId, parent_session_id: null, title: 'Parent session' });
	const legacyChildMeta = writeLegacy('session_20260922_092000_bbbb2222', { session_id: legacyChildId, parent_session_id: parentId, title: 'Legacy child' });
	const unifiedChildMeta = writeUnified(unifiedChildId, { session_id: unifiedChildId, parent_session_id: parentId, title: 'Unified child' });
	const otherRootMeta = writeLegacy('session_20260922_093000_dddd4444', { session_id: otherRootId, parent_session_id: null, title: 'Other root' });
	return {
		root, parentMeta, legacyChildMeta, unifiedChildMeta, otherRootMeta,
		parentId, legacyChildId, unifiedChildId, otherRootId,
		cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
	};
}

/** Runs fn with VIBE_HOME pointed at root; always restores the env var. */
async function withVibeHome<T>(root: string, fn: () => Promise<T>): Promise<T> {
	const prev = process.env.VIBE_HOME;
	process.env.VIBE_HOME = root;
	try {
		return await fn();
	} finally {
		if (prev === undefined) { delete process.env.VIBE_HOME; } else { process.env.VIBE_HOME = prev; }
	}
}

function detailsFor(file: string, title?: string): SessionFileDetails {
	return {
		file,
		title,
		size: 1,
		modified: '2026-09-22T09:15:15.000Z',
		interactions: 1,
		contextReferences: {
			file: 0, selection: 0, implicitSelection: 0, symbol: 0, codebase: 0, workspace: 0,
			terminal: 0, vscode: 0, terminalLastCommand: 0, terminalSelection: 0, clipboard: 0,
			changes: 0, outputPanel: 0, problemsPanel: 0, pullRequest: 0,
			byKind: {}, copilotInstructions: 0, agentsMd: 0, byPath: {},
		},
		firstInteraction: '2026-09-22T09:15:15.000Z',
		lastInteraction: '2026-09-22T09:20:00.000Z',
		editorSource: 'Mistral Vibe',
	};
}

test('enrichVibeSessionHierarchy: links subsessions to their parent in both layouts', async () => {
	const fx = writeVibeHome();
	try {
		await withVibeHome(fx.root, async () => {
			const da = new MistralVibeDataAccess();
			const files = [
				detailsFor(fx.parentMeta, 'Parent session'),
				detailsFor(fx.legacyChildMeta, 'Legacy child'),
				detailsFor(fx.unifiedChildMeta, 'Unified child'),
				detailsFor(fx.otherRootMeta, 'Other root'),
				detailsFor('/some/other/editor/session.jsonl'),
			];
			await enrichVibeSessionHierarchy(da, files);

			const parent = files[0];
			assert.equal(parent.parentInfo, undefined);
			assert.equal(parent.totalChildCount, 2);
			assert.deepEqual(parent.childInfo?.map(c => c.uuid).sort(), [fx.legacyChildId, fx.unifiedChildId].sort());
			assert.deepEqual(parent.childInfo?.map(c => c.sessionFile).sort(), [fx.legacyChildMeta, fx.unifiedChildMeta].sort());
			assert.equal(parent.childInfo?.find(c => c.uuid === fx.legacyChildId)?.name, 'Legacy child');

			for (const child of [files[1], files[2]]) {
				assert.deepEqual(child.parentInfo, { uuid: fx.parentId, name: 'Parent session', sessionFile: fx.parentMeta });
				assert.equal(child.childInfo, undefined);
			}

			// Unrelated root and non-Vibe file stay untouched.
			assert.equal(files[3].parentInfo, undefined);
			assert.equal(files[3].childInfo, undefined);
			assert.equal(files[4].parentInfo, undefined);
		});
	} finally { fx.cleanup(); }
});

test('enrichVibeSessionHierarchy: resolves a parent outside the loaded window by session id', async () => {
	const fx = writeVibeHome();
	try {
		await withVibeHome(fx.root, async () => {
			const da = new MistralVibeDataAccess();
			// Only the unified child is in the loaded window; the parent must be found on disk.
			const child = detailsFor(fx.unifiedChildMeta);
			await enrichVibeSessionHierarchy(da, [child]);
			assert.deepEqual(child.parentInfo, { uuid: fx.parentId, name: 'Parent session', sessionFile: fx.parentMeta });
		});
	} finally { fx.cleanup(); }
});



test('enrichVibeSessionHierarchy: a coordinator\'s listed children get their parent even without a back-link', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-start-'));
	const coord = 'eeee5555-0000-4000-8000-000000000001';
	const listed = 'eeee5555-0000-4000-8000-000000000002';
	const subParent = 'eeee5555-0000-4000-8000-000000000003';
	const subChild = 'eeee5555-0000-4000-8000-000000000004';
	const unloaded = 'eeee5555-0000-4000-8000-000000000005';
	const lonelyCoord = 'eeee5555-0000-4000-8000-000000000006';
	const write = (id: string, meta: Record<string, unknown>) => {
		const dir = path.join(root, 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, ...meta }));
		return path.join(dir, 'meta.json');
	};
	try {
		const coordMeta = write(coord, { title: 'Coordinator', started_session_ids: [listed, subChild, unloaded] });
		const listedMeta = write(listed, { title: 'Listed child' });
		const subParentMeta = write(subParent, { title: 'Sub-session parent' });
		// Listed by the coordinator but a sub-session of another session: its own parent link wins.
		const subChildMeta = write(subChild, { title: 'Sub-session', parent_session_id: subParent });
		const lonelyMeta = write(lonelyCoord, { title: 'Lonely coordinator', started_session_ids: [unloaded] });
		await withVibeHome(root, async () => {
			const files = [detailsFor(coordMeta, 'Coordinator'), detailsFor(listedMeta, 'Listed child'), detailsFor(subParentMeta), detailsFor(subChildMeta), detailsFor(lonelyMeta)];
			await enrichVibeSessionHierarchy(new MistralVibeDataAccess(), files);
			const [coordinator, child, , sub, lonely] = files;
			assert.deepEqual(child.parentInfo, { uuid: coord, name: 'Coordinator', sessionFile: coordMeta });
			assert.deepEqual(coordinator.childInfo?.map(c => c.uuid), [listed]);
			assert.equal(coordinator.totalChildCount, 3, 'the listed count, including children outside the window');
			assert.equal(sub.parentInfo?.uuid, subParent, 'the sub-session parent keeps precedence');
			assert.deepEqual(lonely.childInfo, [], 'a coordinator with only unloaded children still gets an entry');
			assert.equal(lonely.totalChildCount, 1);
		});
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('enrichVibeSessionHierarchy: project membership covers loaded sessions from another Vibe home (WSL)', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-home-'));
	const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-wsl-'));
	const coord = 'eeee6666-0000-4000-8000-000000000001';
	const child = 'eeee6666-0000-4000-8000-000000000002';
	const write = (id: string, meta: Record<string, unknown>) => {
		const dir = path.join(elsewhere, '.vibe', 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, ...meta }));
		return path.join(dir, 'meta.json');
	};
	try {
		const coordMeta = write(coord, { title: 'Remote coordinator' });
		const childMeta = write(child, { title: 'Remote child', started_by_session_id: coord });
		await withVibeHome(home, async () => {
			const files = [detailsFor(coordMeta, 'Remote coordinator'), detailsFor(childMeta, 'Remote child')];
			await enrichVibeSessionHierarchy(new MistralVibeDataAccess(), files);
			assert.equal(files[0].project?.role, 'coordinator');
			assert.equal(files[0].project?.projectSessionId, coord);
			assert.equal(files[1].project?.role, 'child');
		});
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(elsewhere, { recursive: true, force: true });
	}
});

test('enrichVibeSessionHierarchy: a child loaded alone gets its coordinator as parent, forward-only and in another home (WSL)', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-alone-'));
	const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hierarchy-alone-wsl-'));
	const write = (root: string, id: string, meta: Record<string, unknown>) => {
		const dir = path.join(root, 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, ...meta }));
		return path.join(dir, 'meta.json');
	};
	try {
		// Local: the coordinator lists the child; the child does not link back.
		const localCoord = 'eeee7777-0000-4000-8000-000000000001';
		const localChild = 'eeee7777-0000-4000-8000-000000000002';
		const localCoordMeta = write(home, localCoord, { title: 'Local coordinator', started_session_ids: [localChild] });
		const localChildMeta = write(home, localChild, { title: 'Local child' });
		// Another Vibe home: the same, with neither session in this machine's home.
		const remoteCoord = 'eeee7777-0000-4000-8000-000000000003';
		const remoteChild = 'eeee7777-0000-4000-8000-000000000004';
		const remoteRoot = path.join(elsewhere, '.vibe');
		const remoteCoordMeta = write(remoteRoot, remoteCoord, { title: 'Remote coordinator', started_session_ids: [remoteChild] });
		const remoteChildMeta = write(remoteRoot, remoteChild, { title: 'Remote child' });
		await withVibeHome(home, async () => {
			const files = [detailsFor(localChildMeta, 'Local child'), detailsFor(remoteChildMeta, 'Remote child')];
			await enrichVibeSessionHierarchy(new MistralVibeDataAccess(), files);
			assert.deepEqual(files[0].parentInfo, { uuid: localCoord, name: 'Local coordinator', sessionFile: localCoordMeta });
			assert.deepEqual(files[1].parentInfo, { uuid: remoteCoord, name: 'Remote coordinator', sessionFile: remoteCoordMeta });
			assert.equal(files[1].project?.role, 'child');
		});
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(elsewhere, { recursive: true, force: true });
	}
});

test('session log viewer: a started Vibe session opened before Diagnostics gets its coordinator as parent; a sub-session parent wins', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-logreader-'));
	const write = (id: string, meta: Record<string, unknown>) => {
		const dir = path.join(home, 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, ...meta }));
		return path.join(dir, 'meta.json');
	};
	try {
		const coord = 'eeee8888-0000-4000-8000-000000000001';
		const child = 'eeee8888-0000-4000-8000-000000000002';
		const coordMeta = write(coord, { title: 'Coordinator', started_session_ids: [child] });
		const childMeta = write(child, { title: 'Child' });
		await withVibeHome(home, async () => {
			const host = { mistralVibe: new MistralVibeDataAccess() } as unknown as SessionLogReaderHost;
			const reader = new SessionLogReader(host) as unknown as { withProjectMembership(d: SessionFileDetails): Promise<SessionFileDetails> };
			const opened = await reader.withProjectMembership(detailsFor(childMeta, 'Child'));
			assert.equal(opened.project?.role, 'child');
			assert.deepEqual(opened.parentInfo, { uuid: coord, name: 'Coordinator', sessionFile: coordMeta });
			const explicit = { uuid: 'other', name: 'Sub-session parent' };
			const sub = await reader.withProjectMembership({ ...detailsFor(childMeta, 'Child'), parentInfo: explicit });
			assert.deepEqual(sub.parentInfo, explicit);
		});
	} finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('session log viewer: a nested coordinator gets its starter as parent; a sub-session of another session is no project member', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-logreader-nested-'));
	const write = (id: string, meta: Record<string, unknown>) => {
		const dir = path.join(home, 'logs', 'session', 'unified', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ session_id: id, ...meta }));
		return path.join(dir, 'meta.json');
	};
	try {
		const a = 'eeee9999-0000-4000-8000-00000000000a';
		const b = 'eeee9999-0000-4000-8000-00000000000b';
		const c = 'eeee9999-0000-4000-8000-00000000000c';
		const other = 'eeee9999-0000-4000-8000-0000000000d0';
		const sub = 'eeee9999-0000-4000-8000-0000000000d1';
		const aMeta = write(a, { title: 'Top', started_session_ids: [b] });
		// B is a coordinator itself, and lists a session that is a sub-session of another one.
		const bMeta = write(b, { title: 'Middle', started_session_ids: [c, sub] });
		write(c, { title: 'Leaf' });
		const otherMeta = write(other, { title: 'Other parent' });
		const subMeta = write(sub, { title: 'Sub-session', parent_session_id: other });
		await withVibeHome(home, async () => {
			const host = { mistralVibe: new MistralVibeDataAccess() } as unknown as SessionLogReaderHost;
			const reader = new SessionLogReader(host) as unknown as { withProjectMembership(d: SessionFileDetails): Promise<SessionFileDetails> };
			const middle = await reader.withProjectMembership(detailsFor(bMeta, 'Middle'));
			assert.equal(middle.project?.role, 'coordinator');
			assert.deepEqual(middle.parentInfo, { uuid: a, name: 'Top', sessionFile: aMeta }, 'B shows the coordinator that started it');
			assert.deepEqual(middle.childInfo?.map(ch => ch.uuid), [c], 'the sub-session of another session is not listed under B');
			// Its explicit parent wins over B's start list: not a project member, so the project path leaves it
			// to the sub-session hierarchy (Diagnostics), which links it to that parent.
			const opened = await reader.withProjectMembership(detailsFor(subMeta, 'Sub-session'));
			assert.equal(opened.project, undefined);
			const loaded = [detailsFor(subMeta, 'Sub-session'), detailsFor(otherMeta, 'Other parent')];
			await enrichVibeSessionHierarchy(new MistralVibeDataAccess(), loaded);
			assert.deepEqual(loaded[0].parentInfo, { uuid: other, name: 'Other parent', sessionFile: otherMeta });
			assert.equal(loaded[0].project, undefined);
		});
	} finally { fs.rmSync(home, { recursive: true, force: true }); }
});
