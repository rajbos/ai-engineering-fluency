/**
 * Reads the AI Credit gap ledger the CLI's `credit-ledger` command writes to
 * `~/.ai-engineering-fluency/credit-ledger.json`, for the Billing tab. The extension only reads
 * it: the quota readings in it cannot be fetched again, so the CLI is its one writer.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDataDirPath } from '../../src/dataDir';
import { CREDIT_LEDGER_FILE, buildCreditLedgerView, parseCreditLedger, type CreditLedgerView } from '../../src/creditLedger';
import { toLocalDayKey } from '../../src/utils/dayKeys';

/** Days of the ledger the Billing tab shows. */
export const CREDIT_LEDGER_VIEW_DAYS = 14;

/** The Billing tab's view of the stored ledger; null when there is none or it cannot be read. */
export async function readCreditLedgerView(homeDir: string = os.homedir(), now: Date = new Date()): Promise<CreditLedgerView | null> {
	let text: string;
	try {
		text = await fs.promises.readFile(path.join(getDataDirPath(homeDir), CREDIT_LEDGER_FILE), 'utf8');
	} catch {
		return null;
	}
	const ledger = parseCreditLedger(text);
	return ledger ? buildCreditLedgerView(ledger, toLocalDayKey(now), CREDIT_LEDGER_VIEW_DAYS) : null;
}

/**
 * The last ledger view read, for the panel's synchronous payload build. `current()` returns it at
 * once and, when it is older than `maxAgeMs`, reads the file again in the background; when what
 * it reads differs, `onChange` asks the panel to re-render. Undefined until the first read ends,
 * which the Billing tab treats as "not offered" rather than "no ledger".
 */
export class CreditLedgerViewCache {
	private value: CreditLedgerView | null | undefined;
	private loading = false;
	private readAt = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly onChange: () => void,
		private readonly read: () => Promise<CreditLedgerView | null> = () => readCreditLedgerView(),
		private readonly maxAgeMs = 60_000,
		private readonly clock: () => number = Date.now,
	) {}

	current(): CreditLedgerView | null | undefined {
		if (!this.loading && this.clock() - this.readAt >= this.maxAgeMs) { void this.reload(); }
		return this.value;
	}

	private async reload(): Promise<void> {
		this.loading = true;
		try {
			const next = await this.read();
			this.readAt = this.clock();
			const changed = JSON.stringify(next) !== JSON.stringify(this.value);
			this.value = next;
			if (changed) { this.onChange(); }
		} catch {
			this.readAt = this.clock(); // retried after maxAgeMs, not on every render
		} finally {
			this.loading = false;
		}
	}
}
