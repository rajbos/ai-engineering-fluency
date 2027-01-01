/** What the host posts to the Environments tab. Apart from the service, so the webview does not import host code. */
import type { SyncedUsageReport } from '../../src/usageSyncReport';

/** What the Environments tab shows: how to set it up, or the usage. */
export type SyncedUsageTab = 'setup' | 'usage';

/** Why the usage of other environments is not current. */
export type SyncedUsageProblem = 'invalid-repository' | 'signed-out' | 'no-access' | 'failed';

/** What the Environments tab renders. */
export interface SyncedUsageView {
	/** The chosen repository, as owner/name. */
	repository?: string;
	/** GitHub is being asked; a newer view follows. */
	refreshing?: true;
	/** This machine's sessions are still being read, so its numbers can go up. */
	scanning?: true;
	/** ISO time of the last successful check with GitHub. */
	checkedAt?: string;
	/** Absent until GitHub was reached once. `sessions` has only the ones that ran elsewhere. */
	report?: Pick<SyncedUsageReport, 'since' | 'total' | 'environments' | 'sessions'> & Partial<Pick<SyncedUsageReport, 'repositories' | 'tasks' | 'tools'>>;
	problem?: SyncedUsageProblem;
	/** What went wrong, for `failed`. */
	detail?: string;
	/** How many uploaded files this version cannot read. */
	unreadable?: number;
	/** The copy for offline use could not be written. */
	saveFailed?: true;
	/** Whether this extension uploads this machine's usage, with session titles, and why the last upload failed. */
	upload?: { enabled: boolean; titles: boolean; error?: string };
	/** Whether the usage of other environments counts in the status bar, Details and Chart, and why the last change was not saved. */
	totals?: { included: boolean; error?: string };
}
