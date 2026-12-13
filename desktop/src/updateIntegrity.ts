// Update-integrity settings for the auto-updater (DK-04 in docs/SECURITY-TESTING.md).
// Kept free of Electron imports so the unit tests can exercise it directly.

/** The only place installed apps may read their update feed from. */
export const UPDATE_FEED_URL = 'https://github.com/rajbos/ai-engineering-fluency/releases/download/desktop-latest/';

/** The subset of electron-updater's AppUpdater that hardenUpdater sets. */
export interface HardenableUpdater {
    allowDowngrade: boolean;
    allowPrerelease: boolean;
}

/**
 * Pins the settings that decide which builds the updater accepts, instead of relying
 * on electron-updater's defaults. A downgrade would let a feed that was rolled back
 * (or replaced) push an older build with known bugs, and prereleases are never
 * published to the desktop feed. Note that assigning `autoUpdater.channel` silently
 * turns allowDowngrade back on, so the updater must never set a channel.
 */
export function hardenUpdater(updater: HardenableUpdater): void {
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
}

interface PublishConfig {
    provider?: unknown;
    url?: unknown;
}

/**
 * Returns what is wrong with electron-builder's `build.publish` config for the update
 * feed, or an empty list. The config is baked into the installed app as app-update.yml,
 * so it decides where every future update comes from.
 */
export function publishConfigProblems(publish: unknown): string[] {
    if (Array.isArray(publish)) { return ['build.publish must be a single feed, not a list']; }
    if (publish === null || typeof publish !== 'object') { return ['build.publish is missing']; }
    const config = publish as PublishConfig;
    const problems: string[] = [];
    if (config.provider !== 'generic') {
        problems.push(`build.publish.provider must be "generic" (got ${JSON.stringify(config.provider)})`);
    }
    if (config.url !== UPDATE_FEED_URL) {
        problems.push(`build.publish.url must be ${UPDATE_FEED_URL} (got ${JSON.stringify(config.url)})`);
    }
    return problems;
}
