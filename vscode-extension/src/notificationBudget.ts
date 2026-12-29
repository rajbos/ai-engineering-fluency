/**
 * One shared budget for the notifications the extension shows without being asked
 * (startup banners, What's New, insight toasts, burn-rate anomalies, worktree findings,
 * newly detected editors, the onboarding Diagnostics warning).
 *
 * Each of those features already rate-limits itself, but nothing limited them as a group,
 * so on a normal day several could land together and a user on a busy week saw one every
 * day. The rules here sit on top of each feature's own:
 *
 *   - **At most one unsolicited notification per local calendar day**, across all kinds.
 *   - **Per-kind spacing** (`minDaysBetween`): e.g. the anomaly warning at most once a day,
 *     the worktree findings and the Diagnostics warning at most once a week.
 *   - **Urgent** notifications (a scheduled automation that just started failing, the
 *     first-run welcome) skip the daily budget but still use it up, so nothing else
 *     follows them that day.
 *
 * The ledger is a small JSON file in the extension's global storage folder rather than
 * `globalState`, because `globalState` is read once at activation and is not shared live
 * between open windows: a file is re-read on every claim, so two windows share one budget.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { t } from './l10n';
import { localDateKey } from './whatsNew/announcer';
import { plainNotificationText } from './utils/notificationText';

export type UnsolicitedNotificationKind =
	| 'welcome'
	| 'onboardingDiagnostics'
	| 'fluencyScoreBanner'
	| 'efficiencyTabBanner'
	| 'unknownMcpTools'
	| 'whatsNew'
	| 'insight'
	| 'anomaly'
	| 'worktreeFindings'
	| 'newEditor'
	| 'teamSkillCandidate';

export interface NotificationLedger {
	/** Local `YYYY-MM-DD` of the last unsolicited notification of any kind. */
	lastDay: string | null;
	/** Local `YYYY-MM-DD` of the last notification of each kind. */
	lastDayByKind: Partial<Record<UnsolicitedNotificationKind, string>>;
}

export interface ClaimOptions {
	/** Skip the shared once-a-day budget (still records the day, so nothing else follows). */
	urgent?: boolean;
	/** Minimum whole calendar days since this kind was last shown. Default 0 (no per-kind limit). */
	minDaysBetween?: number;
}

export const EMPTY_NOTIFICATION_LEDGER: NotificationLedger = { lastDay: null, lastDayByKind: {} };

export const NOTIFICATION_LEDGER_FILE = 'notification-budget.json';

/** Normalizes whatever was read from disk into a usable ledger. */
export function sanitizeLedger(raw: unknown): NotificationLedger {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return { ...EMPTY_NOTIFICATION_LEDGER, lastDayByKind: {} }; }
	const bag = raw as Record<string, unknown>;
	const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
	const byKind: NotificationLedger['lastDayByKind'] = {};
	if (bag.lastDayByKind && typeof bag.lastDayByKind === 'object' && !Array.isArray(bag.lastDayByKind)) {
		for (const [kind, day] of Object.entries(bag.lastDayByKind as Record<string, unknown>)) {
			if (isDay(day)) { byKind[kind as UnsolicitedNotificationKind] = day; }
		}
	}
	return { lastDay: isDay(bag.lastDay) ? bag.lastDay : null, lastDayByKind: byKind };
}

/** Whole calendar days from day key `from` to day key `to` (both `YYYY-MM-DD`). */
export function daysBetween(from: string, to: string): number {
	const toUtc = (day: string): number => {
		const [y, m, d] = day.split('-').map((part) => Number.parseInt(part, 10));
		return Date.UTC(y, m - 1, d);
	};
	return Math.round((toUtc(to) - toUtc(from)) / 86_400_000);
}

/** Whether a notification of `kind` may be shown now. Pure. */
export function canShowNotification(
	ledger: NotificationLedger,
	kind: UnsolicitedNotificationKind,
	now: Date,
	options: ClaimOptions = {},
): boolean {
	const today = localDateKey(now);
	const minDays = options.minDaysBetween ?? 0;
	const lastOfKind = ledger.lastDayByKind[kind];
	if (minDays > 0 && lastOfKind && daysBetween(lastOfKind, today) < minDays) { return false; }
	if (options.urgent) { return true; }
	return ledger.lastDay !== today;
}

/** The ledger after a notification of `kind` was shown at `now`. Pure. */
export function recordNotification(ledger: NotificationLedger, kind: UnsolicitedNotificationKind, now: Date): NotificationLedger {
	const today = localDateKey(now);
	return { lastDay: today, lastDayByKind: { ...ledger.lastDayByKind, [kind]: today } };
}

/** File-backed budget shared by every window of this VS Code edition. */
export class NotificationBudget {
	private readonly filePath: string;

	constructor(storageDir: string, private readonly warn: (message: string) => void = () => undefined) {
		this.filePath = path.join(storageDir, NOTIFICATION_LEDGER_FILE);
	}

	async read(): Promise<NotificationLedger> {
		try {
			return sanitizeLedger(JSON.parse(await fs.promises.readFile(this.filePath, 'utf8')));
		} catch {
			return { ...EMPTY_NOTIFICATION_LEDGER, lastDayByKind: {} };
		}
	}

	/** Whether `kind` may be shown now, without using up the budget. */
	async canShow(kind: UnsolicitedNotificationKind, options?: ClaimOptions, now: Date = new Date()): Promise<boolean> {
		return canShowNotification(await this.read(), kind, now, options);
	}

	/**
	 * Uses up today's budget for `kind` when it is available. Returns false (and records
	 * nothing) when it is not, so the caller keeps whatever it would have shown for later.
	 */
	async tryClaim(kind: UnsolicitedNotificationKind, options?: ClaimOptions, now: Date = new Date()): Promise<boolean> {
		const ledger = await this.read();
		if (!canShowNotification(ledger, kind, now, options)) { return false; }
		try {
			await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
			const tmp = `${this.filePath}.${process.pid}.tmp`;
			await fs.promises.writeFile(tmp, JSON.stringify(recordNotification(ledger, kind, now)), 'utf8');
			await fs.promises.rename(tmp, this.filePath);
		} catch (error) {
			// Failing to persist only means the budget may let one more through; never block the toast on it.
			this.warn(`Notification budget save failed: ${error}`);
		}
		return true;
	}
}

/**
 * Shows an unsolicited notification with a trailing "Don't show these" button that turns
 * the given boolean setting off. Returns the chosen action, or `undefined` when the user
 * dismissed it or turned the notifications off.
 */
export async function showWithTurnOff(
	severity: 'info' | 'warning',
	message: string,
	settingKey: string,
	...actions: string[]
): Promise<string | undefined> {
	const turnOff = t('notifications.dontShowThese');
	const show = severity === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
	const choice = await show(plainNotificationText(message), ...actions, turnOff);
	if (choice !== turnOff) { return choice; }
	await vscode.workspace.getConfiguration('aiEngineeringFluency').update(settingKey, false, vscode.ConfigurationTarget.Global);
	void vscode.window.showInformationMessage(plainNotificationText(t('notifications.turnedOff', `aiEngineeringFluency.${settingKey}`)));
	return undefined;
}
