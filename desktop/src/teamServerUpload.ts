/**
 * Pure upload-payload composition for the desktop Team Server sync.
 *
 * Kept free of Electron imports so the payload wiring is unit-testable under plain
 * `node --test` (desktop/src/test/). Everything that decides *what* is uploaded is
 * shared: this module only picks the options and calls the shared entry builder in
 * `src/teamServer/teamServerEntries.ts`, exactly like the VS Code extension's
 * SyncService, so both hosts send identical entries — including the aggregate-only
 * `practice` rollup of issue #2799 (counts and content-free task hashes, never
 * prompt text).
 */

import type { ComputedDailyRollups } from '../../src/teamServer/dailyRollupBuilder';
import { buildTeamServerEntries, practiceGetForRollup } from '../../src/teamServer/teamServerEntries';
import { computeBackendSharingPolicy } from '../../src/teamServer/sharingProfile';
import type { SharingServerEntry } from '../../src/teamServer/sharingServerUploadService';
import type { ModelPricing } from '../../src/types';
import type { StoredSettingsFile } from './teamServerSettings';

/**
 * Build the `/api/upload` entries for one desktop sync from a completed rollup scan.
 *
 * `scan.practiceSources` (collected by DailyRollupBuilder while scanning the local
 * sessions) are grouped per (day, workspace) into the aggregate-only `practice`
 * object via the shared `practiceGetForRollup()` helper; when the scan found no
 * sources the callback is undefined and entries upload without the field.
 */
export function buildDesktopUploadEntries(
	scan: Pick<ComputedDailyRollups, 'rollups' | 'workspaceNamesById' | 'machineNamesById' | 'practiceSources'>,
	settings: Pick<StoredSettingsFile, 'datasetId' | 'sharingProfile' | 'shareWorkspaceMachineNames'>,
	clientVersion: string,
	pricing: Record<string, ModelPricing>,
): SharingServerEntry[] {
	const sharingPolicy = computeBackendSharingPolicy({
		enabled: true,
		profile: settings.sharingProfile,
		shareWorkspaceMachineNames: settings.shareWorkspaceMachineNames,
	});
	return buildTeamServerEntries(scan.rollups, {
		datasetId: settings.datasetId,
		sharingPolicy,
		workspaceNamesById: scan.workspaceNamesById,
		machineNamesById: scan.machineNamesById,
		pricing,
		clientVersion,
		getDefaultEditor: () => 'Unknown',
		// Aggregate-only practice insights (issue #2799), grouped per (day, workspace) from the
		// sources the rollup scan collected; counts and task hashes only, never prompt text.
		getPracticeForRollup: practiceGetForRollup(scan.practiceSources),
	});
}
