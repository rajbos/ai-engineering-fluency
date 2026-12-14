/**
 * Shared utility functions for building Azure Storage endpoint URLs.
 *
 * The storage account name becomes the hostname that Azure credentials (an Entra token or
 * a shared-key signature) are sent to, so it is validated before any URL is built: Azure
 * storage account names are 3-24 lowercase letters and digits, which also rules out dots,
 * slashes, `@`, ports and anything else that could point the URL at another host.
 */

const STORAGE_ACCOUNT_NAME = /^[a-z0-9]{3,24}$/;

/** Whether `storageAccount` is a well-formed Azure storage account name. */
export function isValidAzureStorageAccountName(storageAccount: string): boolean {
	return typeof storageAccount === 'string' && STORAGE_ACCOUNT_NAME.test(storageAccount);
}

function requireStorageAccountName(storageAccount: string): string {
	if (!isValidAzureStorageAccountName(storageAccount)) {
		throw new Error('Invalid Azure storage account name: use 3-24 lowercase letters and numbers.');
	}
	return storageAccount;
}

/**
 * Returns the Azure Table Storage endpoint URL for the given storage account.
 * @param storageAccount - The Azure Storage account name (not the full URL)
 * @returns The Table Storage endpoint URL, e.g. `https://myaccount.table.core.windows.net`
 * @throws Error when the name is not a valid storage account name
 */
export function getAzureTableStorageEndpoint(storageAccount: string): string {
	return `https://${requireStorageAccountName(storageAccount)}.table.core.windows.net`;
}

/**
 * Returns the Azure Blob Storage endpoint URL for the given storage account.
 * @param storageAccount - The Azure Storage account name (not the full URL)
 * @returns The Blob Storage endpoint URL, e.g. `https://myaccount.blob.core.windows.net`
 * @throws Error when the name is not a valid storage account name
 */
export function getAzureBlobStorageEndpoint(storageAccount: string): string {
	return `https://${requireStorageAccountName(storageAccount)}.blob.core.windows.net`;
}
