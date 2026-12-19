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

export interface UnknownToolNotificationStep {
    openCount: number;
    shouldShow: boolean;
}

/**
 * Advance the launch counter and decide whether this launch may show the
 * notification. Dismissal is recorded by the host only after Electron accepts
 * the notification, so an unsupported/failed notification can be retried.
 */
export function advanceUnknownToolNotification(
    progress: UnknownToolNotificationProgress,
    version: string,
    unknownToolCount: number,
): UnknownToolNotificationStep {
    if (progress.dismissedVersion === version) {
        return { openCount: progress.openCount, shouldShow: false };
    }
    const openCount = progress.openCount + 1;
    return {
        openCount,
        shouldShow: openCount >= UNKNOWN_TOOL_NOTIFICATION_MIN_OPEN_COUNT && unknownToolCount > 0,
    };
}

/** Singular/plural report wording for the desktop notification. */
export function unknownToolNotificationMessage(count: number): string {
    return `Found ${count} tool${count === 1 ? '' : 's'} without friendly names. Help improve the app by reporting them.`;
}
