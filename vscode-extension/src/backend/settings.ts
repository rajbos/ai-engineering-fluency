import * as vscode from 'vscode';
import {
	MIN_LOOKBACK_DAYS,
	MAX_LOOKBACK_DAYS,
	DEFAULT_LOOKBACK_DAYS,
	DEFAULT_DATASET_ID,
	DEFAULT_AGG_TABLE,
	DEFAULT_EVENTS_TABLE,
} from './constants';
import type { BackendUserIdentityMode } from './identity';
import { parseBackendSharingProfile, type BackendSharingProfile } from './sharingProfile';
import { inferSharingProfile } from './settingsValidation';
import { readUserLevelSetting } from '../userLevelSettings';

export type BackendType = 'storageTables' | 'sharingServer';

export type BackendAuthMode = 'entraId' | 'sharedKey';

export type BackendShareConsentAt = string;

export function shouldPromptToSetSharedKey(authMode: BackendAuthMode, storageAccount: string, sharedKey: string | undefined): boolean {
	if (authMode !== 'sharedKey') {
		return false;
	}
	if (!storageAccount || !storageAccount.trim()) {
		return false;
	}
	return !(sharedKey && sharedKey.trim());
}

export interface BackendSettings {
	enabled: boolean;
	backend: BackendType;
	authMode: BackendAuthMode;
	datasetId: string;
	sharingProfile: BackendSharingProfile;
	shareWithTeam: boolean;
	shareWorkspaceMachineNames: boolean;
	shareConsentAt: BackendShareConsentAt;
	userIdentityMode: BackendUserIdentityMode;
	userId: string;
	userIdMode: 'alias' | 'custom';
	subscriptionId: string;
	resourceGroup: string;
	storageAccount: string;
	aggTable: string;
	eventsTable: string;
	lookbackDays: number;
	includeMachineBreakdown: boolean;
	// Blob upload settings
	blobUploadEnabled: boolean;
	blobContainerName: string;
	blobUploadFrequencyHours: number;
	blobCompressFiles: boolean;
	// Sharing server settings
	sharingServerEnabled: boolean;
	sharingServerEndpointUrl: string;
}

export interface BackendQueryFilters {
	lookbackDays: number;
	model?: string;
	workspaceId?: string;
	machineId?: string;
	userId?: string;
}

/**
 * The sharing profile the user explicitly set, or `undefined` when none is persisted. Uses
 * `inspect()` because `get()` returns the package.json default (`off`) for an unset value,
 * which would hide that the profile should be inferred.
 *
 * Only the user-level value counts: backend settings decide where data is sent, so a
 * repository's workspace or folder settings must not change them (see userLevelSettings.ts).
 */
export function readExplicitSharingProfile(config: vscode.WorkspaceConfiguration): BackendSharingProfile | undefined {
	const sharingProfileInspect = typeof (config as any).inspect === 'function'
		? config.inspect<string>('backend.sharingProfile')
		: undefined;
	return parseBackendSharingProfile(sharingProfileInspect?.globalValue);
}

export function getBackendSettings(): BackendSettings {
	const config = vscode.workspace.getConfiguration('aiEngineeringFluency');
	// Backend settings are user-level only: a workspace value is ignored (userLevelSettings.ts).
	const read = <T>(key: string, fallback: T): T => readUserLevelSetting(config, key, fallback);

	const userId = read<string>('backend.userId', '').trim();
	const userIdMode = read<'alias' | 'custom'>('backend.userIdMode', 'alias');
	const userIdentityMode = read<BackendUserIdentityMode>('backend.userIdentityMode', 'pseudonymous');
	const shareWithTeam = read<boolean>('backend.shareWithTeam', false);

	const parsedSharingProfile = readExplicitSharingProfile(config);
	// Default posture is minimizing: when either upload target (Azure Storage or the Team
	// Server) is enabled without an explicit profile, default to teamAnonymized (hashed IDs,
	// no user dimension, names off). Enabling the Team Server alone is an explicit opt-in to
	// uploading, so it must not infer 'off' just because the Azure toggle is unset.
	// Legacy shareWithTeam only affects the profile when an explicit userIdentityMode is set.
	const backendEnabled = read<boolean>('backend.enabled', false);
	const sharingServerEnabled = read<boolean>('backend.sharingServer.enabled', false);
	const inferredSharingProfile: BackendSharingProfile = inferSharingProfile(parsedSharingProfile, backendEnabled || sharingServerEnabled, shareWithTeam, userIdentityMode);

	return {
		enabled: read<boolean>('backend.enabled', false),
		backend: read<BackendType>('backend.backend', 'storageTables'),
		authMode: read<BackendAuthMode>('backend.authMode', 'entraId'),
		datasetId: read<string>('backend.datasetId', DEFAULT_DATASET_ID).trim() || DEFAULT_DATASET_ID,
		sharingProfile: inferredSharingProfile,
		shareWithTeam,
		shareWorkspaceMachineNames: read<boolean>('backend.shareWorkspaceMachineNames', false),
		shareConsentAt: read<string>('backend.shareConsentAt', ''),
		userIdentityMode,
		userId,
		userIdMode,
		subscriptionId: read<string>('backend.subscriptionId', ''),
		resourceGroup: read<string>('backend.resourceGroup', ''),
		storageAccount: read<string>('backend.storageAccount', ''),
		aggTable: read<string>('backend.aggTable', DEFAULT_AGG_TABLE),
		eventsTable: read<string>('backend.eventsTable', DEFAULT_EVENTS_TABLE),
		lookbackDays: Math.max(MIN_LOOKBACK_DAYS, Math.min(MAX_LOOKBACK_DAYS, read<number>('backend.lookbackDays', DEFAULT_LOOKBACK_DAYS))),
		includeMachineBreakdown: read<boolean>('backend.includeMachineBreakdown', false),
		// Blob upload settings
		blobUploadEnabled: read<boolean>('backend.blobUploadEnabled', false),
		blobContainerName: read<string>('backend.blobContainerName', 'copilot-session-logs').trim() || 'copilot-session-logs',
		blobUploadFrequencyHours: Math.max(1, read<number>('backend.blobUploadFrequencyHours', 24)),
		blobCompressFiles: read<boolean>('backend.blobCompressFiles', true),
		// Sharing server settings
		sharingServerEnabled,
		sharingServerEndpointUrl: read<string>('backend.sharingServer.endpointUrl', '').trim(),
	};
}

/** Whether the Azure Table Storage backend has all required fields filled in. */
export function isAzureBackendConfigured(settings: BackendSettings): boolean {
	return !!(settings.subscriptionId && settings.resourceGroup && settings.storageAccount && settings.aggTable);
}

/** Whether the self-hosted Team Server (sharing server) backend is enabled and has an endpoint URL. */
export function isSharingServerConfigured(settings: BackendSettings): boolean {
	return !!(settings.sharingServerEnabled && settings.sharingServerEndpointUrl);
}

/**
 * Legacy single-backend check, keyed off the `backend.backend` selector. Used only for
 * Azure Table Storage read paths (dashboard/status-bar stats queries) that inherently
 * require Azure credentials and cannot fall back to the sharing server for reads.
 */
export function isBackendConfigured(settings: BackendSettings): boolean {
	if (settings.backend === 'sharingServer') {
		return isSharingServerConfigured(settings);
	}
	return isAzureBackendConfigured(settings);
}

/**
 * Whether *either* backend is configured. Azure Storage and the Team Server are independent
 * sync targets — a user may enable one, the other, or both at the same time — so sync
 * scheduling (starting the timer, running a sync pass, backfilling) must not require both,
 * nor gate on which one happens to be selected as the "primary" `backend.backend` value.
 */
export function isAnyBackendConfigured(settings: BackendSettings): boolean {
	return isAzureBackendConfigured(settings) || isSharingServerConfigured(settings);
}

/** Which independent upload targets a sync pass may write to. */
export interface SyncTargets {
	azure: boolean;
	sharingServer: boolean;
}

/**
 * Resolves the upload targets for a sync pass. Each target has its own on/off switch:
 * Azure Storage is gated on `backend.enabled`, the Team Server on
 * `backend.sharingServer.enabled` + endpoint URL. The sharing profile applies to both,
 * so `off` disables every upload. An unset profile resolves to `teamAnonymized`
 * (see `computeBackendSharingPolicy`), which allows uploads.
 */
export function resolveSyncTargets(settings: BackendSettings): SyncTargets {
	const profileAllowsUpload = settings.sharingProfile !== 'off';
	return {
		azure: profileAllowsUpload && !!settings.enabled && isAzureBackendConfigured(settings),
		sharingServer: profileAllowsUpload && isSharingServerConfigured(settings),
	};
}
