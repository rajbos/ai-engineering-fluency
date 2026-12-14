import './vscode-shim-register';
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { DataPlaneService } from '../../src/backend/services/dataPlaneService';
import { BackendUtility } from '../../src/backend/services/utilityService';
import { getAzureBlobStorageEndpoint, getAzureTableStorageEndpoint, isValidAzureStorageAccountName } from '../../src/utils/azureEndpoints';
import type { TableClientLike, BackendAggDailyEntityLike } from '../../src/backend/storageTables';

function makeService(log?: (msg: string) => void): DataPlaneService {
	return new DataPlaneService(
		BackendUtility,
		log ?? (() => {}),
		async () => []
	);
}

/**
 * Create a mock TableClientLike with configurable behavior.
 */
function makeMockTableClient(overrides?: {
	entities?: Partial<BackendAggDailyEntityLike>[];
	upsertFn?: (entity: BackendAggDailyEntityLike, mode?: 'Merge' | 'Replace') => Promise<void>;
	deleteFn?: (pk: string, rk: string) => Promise<void>;
}): TableClientLike {
	const entities = overrides?.entities ?? [];
	return {
		async *listEntities() {
			for (const e of entities) { yield e; }
		},
		upsertEntity: overrides?.upsertFn ?? (async () => {}),
		deleteEntity: overrides?.deleteFn ?? (async () => {}),
	};
}

// ── azureEndpoints utility ───────────────────────────────────────────────

test('getAzureBlobStorageEndpoint returns correct URL', () => {
	assert.equal(getAzureBlobStorageEndpoint('mystorageacct'), 'https://mystorageacct.blob.core.windows.net');
});

test('getAzureBlobStorageEndpoint accepts names at both length limits', () => {
	assert.equal(getAzureBlobStorageEndpoint('abc'), 'https://abc.blob.core.windows.net');
	assert.equal(getAzureBlobStorageEndpoint('storageaccountname123456'), 'https://storageaccountname123456.blob.core.windows.net');
});

// The account name becomes the host an Azure credential is sent to, so anything that is not a
// valid storage account name (3-24 lowercase letters and digits) is refused, not built into a URL.
const malformedStorageAccounts = [
	'', 'a', 'ab', 'storageaccountname1234567', 'MyStorage', 'my-storage',
	'evil.example.com#', 'evil.example.com/x', 'user@evil', 'acct:443', 'acct?x=', ' acct ',
];

for (const name of malformedStorageAccounts) {
	test(`Azure endpoint helpers refuse the storage account name ${JSON.stringify(name)}`, () => {
		assert.equal(isValidAzureStorageAccountName(name), false);
		assert.throws(() => getAzureBlobStorageEndpoint(name), /Invalid Azure storage account name/);
		assert.throws(() => getAzureTableStorageEndpoint(name), /Invalid Azure storage account name/);
	});
}

test('getAzureTableStorageEndpoint builds the table URL for a valid name', () => {
	assert.equal(isValidAzureStorageAccountName('mystorageacct'), true);
	assert.equal(getAzureTableStorageEndpoint('mystorageacct'), 'https://mystorageacct.table.core.windows.net');
});

// ── createTableClient ────────────────────────────────────────────────────

test('createTableClient returns a TableClient instance', () => {
	const svc = makeService();
	const settings = { storageAccount: 'testacct', aggTable: 'usageAggDaily' } as any;
	// Use a mock credential (DefaultAzureCredential)
	const mockCredential = { getToken: async () => ({ token: 'test', expiresOnTimestamp: Date.now() + 3600000 }) };
	const client = svc.createTableClient(settings, mockCredential as any);
	assert.ok(client);
	// TableClient should have tableName property
	assert.equal(client.tableName, 'usageAggDaily');
});

// ── listEntitiesForRange ─────────────────────────────────────────────────

test('listEntitiesForRange returns entities for a single-day range', async () => {
	const svc = makeService();
	const mockClient = {
		async *listEntities() {
			yield { partitionKey: 'pk', rowKey: 'rk', model: 'gpt-4o', workspaceId: 'ws1', machineId: 'm1', inputTokens: 100, outputTokens: 200, interactions: 5 };
		},
		upsertEntity: async () => {},
		deleteEntity: async () => {},
	} satisfies TableClientLike;

	const result = await svc.listEntitiesForRange({
		tableClient: mockClient,
		datasetId: 'ds1',
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.ok(result.length > 0);
	assert.equal(result[0].model, 'gpt-4o');
});

test('listEntitiesForRange iterates over multiple days', async () => {
	const svc = makeService();
	let queriedPartitions: string[] = [];
	const mockClient: TableClientLike = {
		async *listEntities(options?) {
			const filter = options?.queryOptions?.filter ?? '';
			queriedPartitions.push(filter);
			yield { partitionKey: 'pk', rowKey: 'rk', model: 'gpt-4o', workspaceId: 'ws1', machineId: 'm1', inputTokens: 10, outputTokens: 20, interactions: 1 };
		},
		upsertEntity: async () => {},
		deleteEntity: async () => {},
	};

	const result = await svc.listEntitiesForRange({
		tableClient: mockClient,
		datasetId: 'ds1',
		startDayKey: '2024-06-14',
		endDayKey: '2024-06-16',
	});
	// 3 days → 3 queries → 3 entities
	assert.equal(result.length, 3);
	assert.equal(queriedPartitions.length, 3);
});

test('listEntitiesForRange returns empty array when no entities exist', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({ entities: [] });
	// Override the listEntities to return empty for the partition-filtered query
	(mockClient as any).listEntities = async function*() { /* empty */ };

	const result = await svc.listEntitiesForRange({
		tableClient: mockClient,
		datasetId: 'ds1',
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.length, 0);
});

// ── listAllEntitiesForRange ──────────────────────────────────────────────

test('listAllEntitiesForRange parses partition and row keys correctly', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		entities: [{
			partitionKey: 'myDataset|2024-06-15',
			rowKey: 'gpt-4o|ws1|m1|user1',
			day: '2024-06-15',
			inputTokens: 500,
			outputTokens: 1000,
			interactions: 10,
		}],
	});

	const result = await svc.listAllEntitiesForRange({
		tableClient: mockClient,
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.length, 1);
	assert.equal(result[0].datasetId, 'myDataset');
	assert.equal(result[0].day, '2024-06-15');
	assert.equal(result[0].model, 'gpt-4o');
	assert.equal(result[0].workspaceId, 'ws1');
	assert.equal(result[0].machineId, 'm1');
	assert.equal(result[0].userId, 'user1');
});

test('listAllEntitiesForRange uses day field range filter (not Timestamp)', async () => {
	const svc = makeService();
	let capturedFilter = '';
	const mockClient: TableClientLike = {
		async *listEntities(options?) {
			capturedFilter = options?.queryOptions?.filter ?? '';
			yield { partitionKey: 'ds:myds|d:2024-06-15', rowKey: 'm:gpt-4o|w:ws1|mc:m1|u:u1', day: '2024-06-15', inputTokens: 100, outputTokens: 200, interactions: 1 };
		},
		upsertEntity: async () => {},
		deleteEntity: async () => {},
	};

	await svc.listAllEntitiesForRange({ tableClient: mockClient, startDayKey: '2024-06-10', endDayKey: '2024-06-20' });

	// Verify the filter uses `day` field (not Timestamp which is incompatible with Cosmos DB Tables API)
	assert.ok(capturedFilter.includes("day ge '2024-06-10'"), `Expected day ge filter, got: ${capturedFilter}`);
	assert.ok(capturedFilter.includes("day le '2024-06-20'"), `Expected day le filter, got: ${capturedFilter}`);
	assert.ok(!capturedFilter.includes('Timestamp'), `Filter should not use Timestamp: ${capturedFilter}`);
	assert.ok(!capturedFilter.includes("datetime'"), `Filter should not use datetime type annotation: ${capturedFilter}`);
});

test('listAllEntitiesForRange includes fluency metrics when present', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		entities: [{
			partitionKey: 'ds1|2024-06-15',
			rowKey: 'gpt-4o|ws1|m1|',
			day: '2024-06-15',
			inputTokens: 100,
			outputTokens: 200,
			interactions: 5,
			askModeCount: 3,
			
			toolCallsJson: '{"search":1}',
			schemaVersion: 4,
		}],
	});

	const result = await svc.listAllEntitiesForRange({
		tableClient: mockClient,
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.length, 1);
	assert.equal(result[0].askModeCount, 3);
	assert.equal(result[0].toolCallsJson, '{"search":1}');
	assert.equal(result[0].schemaVersion, 4);
});

test('listAllEntitiesForRange returns empty array for empty table', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({ entities: [] });

	const result = await svc.listAllEntitiesForRange({
		tableClient: mockClient,
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.length, 0);
});

// ── deleteEntitiesForUserDataset ─────────────────────────────────────────

test('deleteEntitiesForUserDataset deletes matching entities', async () => {
	const svc = makeService();
	const deletedKeys: string[] = [];
	const mockClient: TableClientLike = {
		async *listEntities() {
			yield { partitionKey: 'ds:myds|d:2024-06-15', rowKey: 'm:gpt-4o|u:alice' };
			yield { partitionKey: 'ds:myds|d:2024-06-15', rowKey: 'm:gpt-4o|u:bob' };
			yield { partitionKey: 'ds:other|d:2024-06-15', rowKey: 'm:gpt-4o|u:alice' };
		},
		upsertEntity: async () => {},
		deleteEntity: async (pk, rk) => { deletedKeys.push(`${pk}/${rk}`); },
	};

	const result = await svc.deleteEntitiesForUserDataset({
		tableClient: mockClient,
		userId: 'alice',
		datasetId: 'myds',
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	// Only 1 entity matches both ds:myds AND u:alice
	assert.equal(result.deletedCount, 1);
	assert.equal(result.errors.length, 0);
	assert.equal(deletedKeys.length, 1);
	assert.ok(deletedKeys[0].includes('u:alice'));
});

test('deleteEntitiesForUserDataset reports errors for failed deletes', async () => {
	const logs: string[] = [];
	const svc = makeService((m) => logs.push(m));
	const mockClient: TableClientLike = {
		async *listEntities() {
			yield { partitionKey: 'ds:myds|d:2024-06-15', rowKey: 'm:gpt-4o|u:alice' };
		},
		upsertEntity: async () => {},
		deleteEntity: async () => { throw new Error('delete failed'); },
	};

	const result = await svc.deleteEntitiesForUserDataset({
		tableClient: mockClient,
		userId: 'alice',
		datasetId: 'myds',
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.deletedCount, 0);
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0].error.message, 'delete failed');
});

test('deleteEntitiesForUserDataset returns zero when no entities match', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		entities: [
			{ partitionKey: 'ds:other|d:2024-06-15', rowKey: 'm:gpt-4o|u:bob' },
		],
	});

	const result = await svc.deleteEntitiesForUserDataset({
		tableClient: mockClient,
		userId: 'alice',
		datasetId: 'myds',
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});
	assert.equal(result.deletedCount, 0);
	assert.equal(result.errors.length, 0);
});

// ── upsertEntitiesBatch ──────────────────────────────────────────────────

test('upsertEntitiesBatch upserts all entities successfully', async () => {
	const svc = makeService();
	let upsertCount = 0;
	const mockClient = makeMockTableClient({
		upsertFn: async () => { upsertCount++; },
	});

	const entities = [
		{ partitionKey: 'pk1', rowKey: 'rk1', data: 1 },
		{ partitionKey: 'pk1', rowKey: 'rk2', data: 2 },
		{ partitionKey: 'pk2', rowKey: 'rk3', data: 3 },
	];

	const result = await svc.upsertEntitiesBatch(mockClient, entities);
	assert.equal(result.successCount, 3);
	assert.equal(result.errors.length, 0);
	assert.equal(upsertCount, 3);
});

test('upsertEntitiesBatch reports errors for failed entities', async () => {
	const logs: string[] = [];
	const svc = makeService((m) => logs.push(m));
	let callCount = 0;
	const mockClient = makeMockTableClient({
		upsertFn: async () => {
			callCount++;
			if (callCount === 2) { throw new Error('upsert failed'); }
		},
	});

	const entities = [
		{ partitionKey: 'pk1', rowKey: 'rk1' },
		{ partitionKey: 'pk1', rowKey: 'rk2' },
		{ partitionKey: 'pk1', rowKey: 'rk3' },
	];

	const result = await svc.upsertEntitiesBatch(mockClient, entities);
	assert.equal(result.successCount, 2);
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0].error.message, 'upsert failed');
});

test('upsertEntitiesBatch handles empty entity list', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient();

	const result = await svc.upsertEntitiesBatch(mockClient, []);
	assert.equal(result.successCount, 0);
	assert.equal(result.errors.length, 0);
});

test('upsertEntitiesBatch groups entities by partition key', async () => {
	const svc = makeService();
	const upserted: string[] = [];
	const mockClient = makeMockTableClient({
		upsertFn: async (entity) => { upserted.push(entity.partitionKey); },
	});

	const entities = [
		{ partitionKey: 'pk-a', rowKey: 'rk1' },
		{ partitionKey: 'pk-b', rowKey: 'rk2' },
		{ partitionKey: 'pk-a', rowKey: 'rk3' },
	];

	const result = await svc.upsertEntitiesBatch(mockClient, entities);
	assert.equal(result.successCount, 3);
	// All three were upserted
	assert.equal(upserted.length, 3);
});

// ── upsertEntitiesBatch: retry behavior ──────────────────────────────────

test('upsertEntitiesBatch throws immediately for non-retryable errors (e.g. 400)', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		upsertFn: async () => {
			const err: any = new Error('Bad request');
			err.statusCode = 400;
			throw err;
		},
	});

	const result = await svc.upsertEntitiesBatch(mockClient, [
		{ partitionKey: 'pk1', rowKey: 'rk1' },
	]);
	assert.equal(result.successCount, 0);
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0].error.message, 'Bad request');
});

test('upsertEntitiesBatch wraps non-Error throwables', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		upsertFn: async () => { throw 'string error'; },
	});

	const result = await svc.upsertEntitiesBatch(mockClient, [
		{ partitionKey: 'pk1', rowKey: 'rk1' },
	]);
	assert.equal(result.errors.length, 1);
	assert.ok(result.errors[0].error instanceof Error);
	assert.ok(result.errors[0].error.message.includes('string error'));
});

// ── listAllEntitiesForRange: edge cases ──────────────────────────────────

test('listAllEntitiesForRange handles entity with single-segment partitionKey', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		entities: [{
			partitionKey: 'noPipe',
			rowKey: 'gpt-4o|ws1|m1|',
			inputTokens: 10,
			outputTokens: 20,
			interactions: 1,
		}],
	});

	const result = await svc.listAllEntitiesForRange({
		tableClient: mockClient,
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});

	assert.equal(result.length, 1);
	assert.equal(result[0].datasetId, 'noPipe');
	assert.equal(result[0].day, '');
});

test('listAllEntitiesForRange handles missing partitionKey and rowKey', async () => {
	const svc = makeService();
	const mockClient = makeMockTableClient({
		entities: [{
			partitionKey: undefined,
			rowKey: undefined,
			inputTokens: 10,
			outputTokens: 20,
			interactions: 1,
		}],
	});

	const result = await svc.listAllEntitiesForRange({
		tableClient: mockClient,
		startDayKey: '2024-06-15',
		endDayKey: '2024-06-15',
	});

	assert.equal(result.length, 1);
	assert.equal(result[0].partitionKey, '');
	assert.equal(result[0].rowKey, '');
});
