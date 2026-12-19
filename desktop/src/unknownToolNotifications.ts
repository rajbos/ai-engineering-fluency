/**
 * Desktop unknown-tool notification policy, kept free of Electron so it can be
 * tested under plain Node. The VS Code extension uses the same eight-launch
 * warm-up and version-based dismissal behavior.
 */
export const UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT = 8;
export const UNKNOWN_TOOLS_SECTION_ANCHOR = 'unknown-mcp-tools-section';

export interface UnknownToolNotificationProgress {
    openCount: number;
    dismissedVersion?: string;
}

/** Count one app launch, independently of whether its usage walk succeeds. */
export function countUnknownToolNotificationLaunch(
    progress: UnknownToolNotificationProgress,
    version: string,
): UnknownToolNotificationProgress {
    if (progress.dismissedVersion === version) { return progress; }
    return { ...progress, openCount: progress.openCount + 1 };
}

/** Check the already-counted launch without incrementing it again on a retry. */
export function shouldShowUnknownToolNotification(
    progress: UnknownToolNotificationProgress,
    version: string,
    unknownToolCount: number,
): boolean {
    return progress.dismissedVersion !== version
        && progress.openCount >= UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT
        && unknownToolCount > 0;
}

/** Windows can emit close for a timeout while the toast remains in Action Center. */
export function shouldRetainNotificationOnClose(reason: unknown): boolean {
    return reason === 'timedOut';
}

/** Singular/plural report wording for the desktop notification. */
export function unknownToolNotificationMessage(count: number): string {
    return `Found ${count} tool${count === 1 ? '' : 's'} without friendly names. Help improve the app by reporting them.`;
}
