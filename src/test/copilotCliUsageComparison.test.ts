import test from 'node:test';
import * as assert from 'node:assert/strict';

import {
	describeCopilotCliUsageSession,
	isPartialCopilotCliUsageRecord,
	relateCopilotCliUsageRecords,
	summarizeCopilotCliUsageComparison,
	type CopilotCliUsageComparisonSession,
} from '../copilotCliUsageComparison';

function session(overrides: Partial<CopilotCliUsageComparisonSession>): CopilotCliUsageComparisonSession {
	return {
		file: 'f', sessionId: 'a19abe35-b44e-4713-bf70-27f015393772', models: ['m'], lastActivity: null,
		storeTokens: null, otelTokens: 100, fileTokens: null, fileSource: null,
		reportedTokens: 100, reportedSource: 'otel', otelHasFusionCalls: false,
		...overrides,
	};
}

test('summarizeCopilotCliUsageComparison: an empty set is all zeroes', () => {
	assert.deepEqual(summarizeCopilotCliUsageComparison([]), {
		sessionsMatched: 0, totalReportedTokens: 0, sessionsCrossChecked: 0, sessionsAgreeing: 0, addedByOtelTokens: 0,
		reportedBySource: { store: 0, otel: 0, shutdown: 0, 'usage-records': 0 },
	});
});

test('summarizeCopilotCliUsageComparison: totals, agreement and what only the OTel export has', () => {
	const summary = summarizeCopilotCliUsageComparison([
		// Only the export has it: all 100 tokens are the export's contribution, nothing to cross-check.
		session({}),
		// All three within 5%: agrees; the export adds nothing.
		session({ storeTokens: 1000, otelTokens: 960, fileTokens: 990, fileSource: 'shutdown', reportedTokens: 1000, reportedSource: 'store' }),
		// The billing table holds 14 calls of a long session: the export fills in the rest.
		session({ storeTokens: 10, otelTokens: 480, reportedTokens: 480, reportedSource: 'otel' }),
		// Fusion session: the export has no counts, the session file does.
		session({ storeTokens: 0, otelTokens: 0, fileTokens: 300, fileSource: 'usage-records', reportedTokens: 300, reportedSource: 'usage-records', otelHasFusionCalls: true }),
	]);
	assert.equal(summary.sessionsMatched, 4);
	assert.equal(summary.totalReportedTokens, 100 + 1000 + 480 + 300);
	assert.equal(summary.sessionsCrossChecked, 3);
	assert.equal(summary.sessionsAgreeing, 1);
	assert.equal(summary.addedByOtelTokens, 100 + 0 + 470 + 0);
	assert.deepEqual(summary.reportedBySource, { store: 1, otel: 2, shutdown: 0, 'usage-records': 1 });
});

test('summarizeCopilotCliUsageComparison: agreement is measured at the 95% boundary', () => {
	const at = summarizeCopilotCliUsageComparison([session({ storeTokens: 100, otelTokens: 95, reportedTokens: 100, reportedSource: 'store' })]);
	const below = summarizeCopilotCliUsageComparison([session({ storeTokens: 1000, otelTokens: 949, reportedTokens: 1000, reportedSource: 'store' })]);
	assert.equal(at.sessionsAgreeing, 1);
	assert.equal(below.sessionsAgreeing, 0);
});

test('summarizeCopilotCliUsageComparison: tolerates malformed rows from a stale payload', () => {
	const summary = summarizeCopilotCliUsageComparison([
		session({ reportedTokens: Number.NaN, otelTokens: undefined as unknown as number, reportedSource: 'nonsense' as unknown as 'otel' }),
	]);
	assert.equal(summary.totalReportedTokens, 0);
	assert.equal(summary.addedByOtelTokens, 0);
	assert.deepEqual(summary.reportedBySource, { store: 0, otel: 0, shutdown: 0, 'usage-records': 0 });
});

test('describeCopilotCliUsageSession: says when a record is the only one, when they agree, and which ones are partial', () => {
	assert.equal(describeCopilotCliUsageSession(session({})), 'Only record of this session');
	assert.equal(describeCopilotCliUsageSession(session({ storeTokens: 100, reportedSource: 'store' })), 'Records agree');
	assert.equal(
		describeCopilotCliUsageSession(session({ storeTokens: 10, otelTokens: 480, reportedTokens: 480 })),
		'Billing table holds 2% of this session',
	);
	assert.equal(
		describeCopilotCliUsageSession(session({ storeTokens: 300, otelTokens: 0, fileTokens: 30, fileSource: 'shutdown', reportedTokens: 300, reportedSource: 'store', otelHasFusionCalls: true })),
		'OTel export holds 0% of this session (Fusion calls carry no token counts there); Session file (shutdown totals) holds 10% of this session',
	);
	assert.equal(
		describeCopilotCliUsageSession(session({ storeTokens: 0, otelTokens: 0, reportedTokens: 0, reportedSource: 'store' })),
		'Records agree',
		'nothing reported: no record is partial',
	);
});

test('isPartialCopilotCliUsageRecord: a record within 5% of the reported count is not partial', () => {
	assert.equal(isPartialCopilotCliUsageRecord(442_100_000, 443_800_000), false);
	assert.equal(isPartialCopilotCliUsageRecord(95, 100), false);
	assert.equal(isPartialCopilotCliUsageRecord(94, 100), true);
	assert.equal(isPartialCopilotCliUsageRecord(0, 100), true);
	assert.equal(isPartialCopilotCliUsageRecord(0, 0), false);
});

test('relateCopilotCliUsageRecords: the structure behind the note, for hosts that localize it', () => {
	assert.deepEqual(relateCopilotCliUsageRecords(session({})), { kind: 'only' });
	assert.deepEqual(relateCopilotCliUsageRecords(session({ storeTokens: 100, reportedSource: 'store' })), { kind: 'agree' });
	assert.deepEqual(
		relateCopilotCliUsageRecords(session({ storeTokens: 300, otelTokens: 0, fileTokens: 31, fileSource: 'usage-records', reportedTokens: 300, reportedSource: 'store', otelHasFusionCalls: true })),
		{ kind: 'partial', records: [{ source: 'otel', percent: 0, fusionGap: true }, { source: 'usage-records', percent: 10, fusionGap: false }] },
	);
	assert.deepEqual(
		relateCopilotCliUsageRecords(session({ storeTokens: 10, otelTokens: 480, reportedTokens: 480, otelHasFusionCalls: true })),
		{ kind: 'partial', records: [{ source: 'store', percent: 2, fusionGap: false }] },
		'Fusion is only the reason when the export is the partial record',
	);
});
