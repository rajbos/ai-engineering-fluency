import type { CustomizationFileEntry } from '../../src/types';

/** Customization files change rarely, while a refresh that needs them runs every few minutes. */
export const CUSTOMIZATION_SCAN_TTL_MS = 15 * 60_000;

/**
 * Remembers each workspace's customization files between refreshes. Finding them walks the workspace's folders,
 * and over hundreds of workspaces that took most of every background refresh.
 *
 * Entries belong to a cache generation, so whatever bumps it (clearing the cache, the Usage Analysis view's
 * Refresh button) also makes the next analysis look at the disk again.
 */
export class CustomizationScanCache {
	private readonly scans = new Map<string, { files: CustomizationFileEntry[]; at: number }>();
	private generation: number | undefined;

	constructor(private readonly now: () => number = Date.now, private readonly ttlMs = CUSTOMIZATION_SCAN_TTL_MS) {}

	get(workspace: string, generation: number): CustomizationFileEntry[] | undefined {
		const scan = generation === this.generation ? this.scans.get(workspace) : undefined;
		return scan && this.now() - scan.at < this.ttlMs ? scan.files : undefined;
	}

	set(workspace: string, generation: number, files: CustomizationFileEntry[]): void {
		if (generation !== this.generation) {
			this.scans.clear();
			this.generation = generation;
		}
		this.scans.set(workspace, { files, at: this.now() });
	}
}
