/**
 * Folds the Copilot usage only GitHub's quota API sees into the month's GitHub Copilot cost.
 *
 * The quota counts every AI Credit the account spent this month: other machines, web chat, code
 * review, the cloud agent. Session logs on this machine cover part of that. The difference is added
 * to the month's Copilot figures and kept as `untrackedCopilotCostUsd`, so views can name it.
 *
 * The VS Code extension has a live reading. It also stores it in the shared data folder, where the
 * CLI and the desktop app (and through the CLI the Visual Studio, JetBrains and Copilot app views)
 * read it, next to the readings in the credit ledger. Those hosts make no network call for it.
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DAY_KEY, parseCreditLedger, type CreditSnapshot } from './creditLedger';
import { creditLedgerPath, writePrivateJsonFile } from './creditLedgerCollect';
import { releaseFileLock, tryAcquireFileLock, type LockOwner } from './fileLock';
import type { PeriodStats } from './types';

/** The latest quota reading the VS Code extension took, inside the per-user data folder. */
export const COPILOT_QUOTA_FILE = 'copilot-quota.json';
/** When the stored reading was last removed (sign-out). Writers never touch it, so none can undo a removal. */
export const COPILOT_QUOTA_REMOVED_FILE = 'copilot-quota-removed.json';

const COPILOT_GROUP = 'GitHub Copilot';
const USD_PER_CREDIT = 0.01;
/** Rounding in the reading (0.1 credit) is not untracked usage. */
const MIN_UNTRACKED_USD = 0.005;
/** Below this, what is left after a subtraction is floating-point noise, not a cost. */
const FLOAT_NOISE_USD = 1e-9;

type CopilotCosts = Pick<PeriodStats, 'estimatedCost' | 'estimatedCostCopilot' | 'billingGroupCosts' | 'untrackedCopilotCostUsd'>;

/** The period's billing-group costs without the untracked Copilot usage: what the sessions and the cloud agent account for. */
export function trackedBillingGroupCosts(period: CopilotCosts): Record<string, number> | undefined {
	const untracked = period.untrackedCopilotCostUsd ?? 0;
	if (!period.billingGroupCosts || untracked <= 0) { return period.billingGroupCosts; }
	const { [COPILOT_GROUP]: total = 0, ...others } = period.billingGroupCosts;
	const tracked = total - untracked;
	return tracked > FLOAT_NOISE_USD ? { [COPILOT_GROUP]: tracked, ...others } : others;
}

/**
 * Returns `period` with its Copilot cost raised to `apiUsedUsd`, what GitHub counted this month.
 * A lower (older) or missing API figure adds nothing. An amount added earlier is taken out first,
 * so this can run again on the same stats when a new reading arrives.
 */
export function withUntrackedCopilotCost<T extends CopilotCosts>(period: T, apiUsedUsd: number | null): T {
	const previous = period.untrackedCopilotCostUsd ?? 0;
	const tracked = (period.estimatedCostCopilot ?? 0) - previous;
	const gap = apiUsedUsd === null ? 0 : apiUsedUsd - tracked;
	const untracked = gap > MIN_UNTRACKED_USD ? gap : 0;
	if (untracked === 0 && previous === 0) { return period; }

	const { untrackedCopilotCostUsd: _previous, ...rest } = period;
	const groups = trackedBillingGroupCosts(period) ?? {};
	return {
		...rest,
		estimatedCost: (period.estimatedCost ?? 0) - previous + untracked,
		estimatedCostCopilot: tracked + untracked,
		billingGroupCosts: untracked > 0 ? { ...groups, [COPILOT_GROUP]: (groups[COPILOT_GROUP] ?? 0) + untracked } : groups,
		...(untracked > 0 ? { untrackedCopilotCostUsd: untracked } : {}),
	} as T;
}

/**
 * What the newest reading of the current month says was used, in USD; null without one. The quota
 * resets at the start of a UTC month while the stats use the local one, so in the hours where the
 * two differ there is no comparable figure.
 */
export function copilotQuotaUsedUsd(readings: readonly CreditSnapshot[], now: Date): number | null {
	const month = now.toISOString().slice(0, 7);
	const localMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
	if (month !== localMonth) { return null; }
	let newest: { reading: CreditSnapshot; at: number } | undefined;
	for (const reading of readings) {
		const at = Date.parse(reading.takenAt);
		if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 7) !== month) { continue; }
		if (reading.resetDate && Date.parse(reading.resetDate) <= now.getTime()) { continue; }
		if (!newest || at > newest.at) { newest = { reading, at }; }
	}
	return newest ? newest.reading.usedCredits * USD_PER_CREDIT : null;
}

/** Parses a stored reading; null for anything else. */
export function parseCopilotQuotaReading(text: string): CreditSnapshot | null {
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }
	if (typeof parsed !== 'object' || parsed === null) { return null; }
	const { takenAt, day, usedCredits, entitlementCredits, resetDate } = parsed as Record<string, unknown>;
	if (typeof takenAt !== 'string' || typeof day !== 'string' || !DAY_KEY.test(day)) { return null; }
	if (typeof usedCredits !== 'number' || !Number.isFinite(usedCredits) || usedCredits < 0) { return null; }
	if (typeof entitlementCredits !== 'number') { return null; }
	return { takenAt, day, usedCredits, entitlementCredits, ...(typeof resetDate === 'string' ? { resetDate } : {}) };
}

/** How long to wait for another window's write, which takes milliseconds. */
const LOCK_ATTEMPTS = 40;
const LOCK_RETRY_MS = 50;

/** Runs `fn` holding `<filePath>.lock`; `fn` is told when a live holder kept it past the wait, or it cannot be created. */
async function withFileLock(filePath: string, fn: (locked: boolean) => Promise<void>): Promise<void> {
	const lockPath = `${filePath}.lock`;
	const owner: LockOwner = { id: randomUUID(), pid: process.pid };
	await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	let result = await tryAcquireFileLock(lockPath, owner);
	for (let attempt = 1; result === 'held' && attempt < LOCK_ATTEMPTS; attempt++) {
		await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
		result = await tryAcquireFileLock(lockPath, owner);
	}
	const locked = result === 'acquired';
	try { await fn(locked); } finally { if (locked) { await releaseFileLock(lockPath, owner); } }
}

/** A removal dated further ahead than this comes from a clock that was wrong; it must not block readings until then. */
const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

/** When the stored reading was last removed, in ms; -Infinity when it never was. */
async function lastRemovalMs(dataDir: string, now: Date): Promise<number> {
	try {
		const removedAt = Date.parse(JSON.parse(await fs.promises.readFile(path.join(dataDir, COPILOT_QUOTA_REMOVED_FILE), 'utf8')).removedAt);
		return removedAt <= now.getTime() + MAX_CLOCK_AHEAD_MS ? removedAt : -Infinity;
	} catch {
		return -Infinity;
	}
}

/** Whether `reading` was taken before the last removal. */
async function isRemovedReading(dataDir: string, reading: CreditSnapshot, now: Date): Promise<boolean> {
	return Date.parse(reading.takenAt) <= await lastRemovalMs(dataDir, now);
}

async function readQuotaFile(dataDir: string): Promise<CreditSnapshot | null> {
	return parseCopilotQuotaReading(await fs.promises.readFile(path.join(dataDir, COPILOT_QUOTA_FILE), 'utf8').catch(() => ''));
}

/**
 * Removes the readings taken up to `removedAt` (sign-out). The marker goes first: a window still
 * writing an older reading sees it afterwards, and readers ignore such a reading. It has a lock of
 * its own, so it does not wait for a writer, and it only moves forward, whichever window's removal
 * finishes last. A removal goes through without the locks too.
 */
async function removeCopilotQuotaReading(dataDir: string, removedAt: Date): Promise<void> {
	const markerPath = path.join(dataDir, COPILOT_QUOTA_REMOVED_FILE);
	const filePath = path.join(dataDir, COPILOT_QUOTA_FILE);
	try {
		await withFileLock(markerPath, async () => {
			if (await lastRemovalMs(dataDir, removedAt) >= removedAt.getTime()) { return; }
			await writePrivateJsonFile(markerPath, { removedAt: removedAt.toISOString() });
		});
	} finally {
		await withFileLock(filePath, async () => {
			const stored = await readQuotaFile(dataDir);
			// A reading from after the removal belongs to the next sign-in.
			if (stored && Date.parse(stored.takenAt) > removedAt.getTime()) { return; }
			await fs.promises.rm(filePath, { force: true });
		});
	}
}

/**
 * Stores the latest reading for the hosts without a GitHub sign-in; null removes the stored one.
 * Every VS Code window writes this file, so under a lock a reading older than the stored one, or
 * than the last removal, is dropped. `at` is when this was asked for: a removal that had to wait
 * must not take a reading from after it along.
 */
export async function storeCopilotQuotaReading(dataDir: string, reading: CreditSnapshot | null, at: Date = new Date()): Promise<void> {
	if (!reading) { return removeCopilotQuotaReading(dataDir, at); }
	const filePath = path.join(dataDir, COPILOT_QUOTA_FILE);
	await withFileLock(filePath, async locked => {
		if (!locked) { throw new Error(`could not lock ${COPILOT_QUOTA_FILE}`); }
		if (await isRemovedReading(dataDir, reading, at)) { return; }
		const stored = await readQuotaFile(dataDir);
		if (stored && Date.parse(stored.takenAt) > Date.parse(reading.takenAt)) { return; }
		await writePrivateJsonFile(filePath, reading);
		// Removed while this was being written: take it back out.
		if (await isRemovedReading(dataDir, reading, at)) { await fs.promises.rm(filePath, { force: true }); }
	});
}

/** {@link copilotQuotaUsedUsd} over the stored readings: the extension's latest and the credit ledger's. */
export async function readStoredCopilotQuotaUsedUsd(dataDir: string, now: Date): Promise<number | null> {
	const read = (filePath: string): Promise<string> => fs.promises.readFile(filePath, 'utf8').catch(() => '');
	const [latest, ledger] = await Promise.all([read(path.join(dataDir, COPILOT_QUOTA_FILE)), read(creditLedgerPath(dataDir))]);
	const stored = parseCopilotQuotaReading(latest);
	const reading = stored && !(await isRemovedReading(dataDir, stored, now)) ? stored : null;
	return copilotQuotaUsedUsd([...(reading ? [reading] : []), ...(parseCreditLedger(ledger)?.snapshots ?? [])], now);
}
