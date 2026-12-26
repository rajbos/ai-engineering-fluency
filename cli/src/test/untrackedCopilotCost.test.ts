import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getDataDirPath } from '../../../src/dataDir';
import { storeCopilotQuotaReading } from '../../../src/copilotQuotaCost';
import { createDetailsPayload } from '../commands/payloads';
import { calculateDetailedStats } from '../helpers';
import { disableCache } from '../cliCache';

// HOME/USERPROFILE point at a scratch dir, so the developer's own quota readings are not used.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'untracked-copilot-'));
process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
test.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

/** The quota resets by UTC month; in the hours the local month differs there is no figure to test. */
const monthEdge = new Date().getMonth() !== new Date().getUTCMonth();

test('calculateDetailedStats adds the stored quota reading to this month only', { skip: monthEdge }, async () => {
	disableCache();
	const before = await calculateDetailedStats([]);
	assert.equal(before.month.estimatedCostCopilot, 0);
	assert.equal(before.month.untrackedCopilotCostUsd, undefined);

	const now = new Date();
	await storeCopilotQuotaReading(getDataDirPath(), { takenAt: now.toISOString(), day: now.toISOString().slice(0, 10), usedCredits: 1_234, entitlementCredits: 5_000 });
	const stats = await calculateDetailedStats([]);
	assert.equal(stats.month.untrackedCopilotCostUsd, 12.34);
	assert.equal(stats.month.billingGroupCosts?.['GitHub Copilot'], 12.34);
	for (const period of [stats.today, stats.last30Days, stats.lastMonth]) { assert.equal(period.untrackedCopilotCostUsd, undefined); }
	// The desktop app, Visual Studio and JetBrains views read this payload.
	assert.equal(createDetailsPayload(stats, null).month.untrackedCopilotCostUsd, 12.34);
});
