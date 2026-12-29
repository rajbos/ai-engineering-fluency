/**
 * Which environment this is in the private usage repository (docs/specs/private-repo-sync.md).
 * Only decides: the caller reads the files.
 */
import { syncEnvironmentId, type UsageSyncEnvironment } from './usageSync';
import type { SyncedUsageCopy } from './usageSyncReport';

export const SYNC_ENVIRONMENT_ENV = 'AI_ENGINEERING_FLUENCY_SYNC_ENVIRONMENT';

/** In the data directory: the random ID of this installation, and what the last `sync` did. */
export const INSTALLATION_ID_FILE = 'usage-sync-id';
export const SYNC_STATE_FILE = 'usage-sync.json';

/** Docker and Podman put one of these in every container. */
export const CONTAINER_MARKER_FILES = ['/.dockerenv', '/run/.containerenv'] as const;

const INSTALLATION_ID = /^[0-9a-f]{32}$/;

/** The ID in the installation ID file, or undefined when the file is damaged. */
export function parseInstallationId(text: string): string | undefined {
	const id = text.trim();
	return INSTALLATION_ID.test(id) ? id : undefined;
}

export interface SyncEnvironmentFacts {
	env: NodeJS.ProcessEnv;
	hostname: string;
	/** Whether one of {@link CONTAINER_MARKER_FILES} exists. */
	hasContainerMarker: () => boolean;
	/** The random ID of this installation; only asked for when the name alone is not unique. */
	installationId: () => string;
}

function environmentType({ env, hasContainerMarker }: SyncEnvironmentFacts): string {
	if (env.CODESPACES === 'true') { return 'codespace'; }
	if (env.GITHUB_ACTIONS === 'true' || env.CI === 'true') { return 'ci'; }
	if (env.REMOTE_CONTAINERS === 'true' || env.DEVCONTAINER === 'true') { return 'devcontainer'; }
	if (env.KUBERNETES_SERVICE_HOST || env.container || hasContainerMarker()) { return 'container'; }
	return env.WSL_DISTRO_NAME ? 'wsl' : 'local';
}

/**
 * Where this is running: a name the user chose, else the codespace's or the host's. A chosen name
 * is the whole identity, so a rebuilt container continues under it. Hostnames are not unique (WSL
 * has the one of Windows), so there the type and the installation count too.
 */
export function describeSyncEnvironment(facts: SyncEnvironmentFacts): UsageSyncEnvironment {
	const { env, hostname, installationId } = facts;
	const type = environmentType(facts);
	const unique = env[SYNC_ENVIRONMENT_ENV]?.trim() || (type === 'codespace' && env.CODESPACE_NAME?.trim());
	if (unique) { return { id: syncEnvironmentId(unique), name: unique, type }; }
	const name = hostname || type;
	return { id: syncEnvironmentId(name, `${type}\n${installationId()}`), name, type };
}

/** {@link describeSyncEnvironment} for callers that read files without blocking. The ID is only asked for when it is needed. */
export async function detectSyncEnvironment({ env, hostname, exists, installationId }: {
	env: NodeJS.ProcessEnv;
	hostname: string;
	exists: (file: string) => Promise<boolean>;
	installationId: () => Promise<string>;
}): Promise<UsageSyncEnvironment> {
	const markers = await Promise.all(CONTAINER_MARKER_FILES.map(exists));
	let needsId = false;
	const describe = (id: string): UsageSyncEnvironment => describeSyncEnvironment({ env, hostname, hasContainerMarker: () => markers.includes(true), installationId: () => { needsId = true; return id; } });
	const environment = describe('');
	return needsId ? describe(await installationId()) : environment;
}

/** The environment the last `sync` to this repository used, from its state file. */
export function lastSyncedEnvironmentId(stateJson: string | undefined, repository: string): string | undefined {
	if (!stateJson) { return undefined; }
	try {
		const state = JSON.parse(stateJson) as { repository?: unknown; environmentId?: unknown } | null;
		return state?.repository === repository && typeof state.environmentId === 'string' ? state.environmentId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * This machine as the repository knows it. VS Code can miss a variable the terminal has, such as a
 * chosen environment name; `detected` is then not in the repository, and the environment of the
 * last sync from here is used. Without this the machine would be listed twice, once as another one.
 */
export function matchThisMachine(copy: SyncedUsageCopy, detected: UsageSyncEnvironment, lastSyncedId: string | undefined): UsageSyncEnvironment {
	const stored = Object.values(copy.files).map(({ file }) => file.environment);
	if (stored.some(({ id }) => id === detected.id)) { return detected; }
	return stored.find(({ id }) => id === lastSyncedId) ?? detected;
}
