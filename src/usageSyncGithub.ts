/**
 * The GitHub calls of the private-repository usage sync: check that the repository is private,
 * read a file, write a file. Uses the contents API, so no git clone is needed.
 *
 * The host is fixed. A configurable one would let a hostile environment variable or project
 * setting send the user's token elsewhere. `fetchFn` is injected so tests never reach the network.
 */
const API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 10_000;
/** How often a write is tried when other environments keep moving the branch. */
const MAX_WRITE_ATTEMPTS = 4;

export interface UsageSyncGithubDeps {
	token: string;
	fetchFn?: typeof fetch;
	timeoutMs?: number;
	sleepFn?: (ms: number) => Promise<void>;
}

const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;

/** `owner/name`, or undefined when it is anything else (including `.` and `..`, which would change the URL). */
export function parseSyncRepository(value: unknown): string | undefined {
	if (typeof value !== 'string') { return undefined; }
	const trimmed = value.trim();
	const name = trimmed.split('/')[1];
	return REPOSITORY.test(trimmed) && name !== '.' && name !== '..' ? trimmed : undefined;
}

class HttpError extends Error {
	constructor(message: string, readonly status: number) { super(message); }
}

async function call(deps: UsageSyncGithubDeps, method: 'GET' | 'PUT', path: string, body?: unknown): Promise<unknown> {
	let response: Response;
	try {
		response = await (deps.fetchFn ?? fetch)(`${API_BASE}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${deps.token}`,
				// The object form also returns the sha of files over 1 MB, without their content.
				Accept: 'application/vnd.github.object+json',
				'X-GitHub-Api-Version': '2022-11-28',
				'User-Agent': 'ai-engineering-fluency-sync',
				...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
	} catch (error) {
		// Never the raw message: it can quote a malformed Authorization header.
		throw new Error(`could not reach api.github.com (${error instanceof Error ? error.name : 'unknown error'})`);
	}
	// Status only. The response body is not repeated, as it is not ours to trust or print.
	if (!response.ok) { throw new HttpError(`GitHub answered HTTP ${response.status}`, response.status); }
	try {
		return await response.json();
	} catch {
		throw new Error('GitHub sent an unreadable answer');
	}
}

/** Throws unless the repository exists, is private to its members, and can be written. */
export async function assertPrivateRepository(deps: UsageSyncGithubDeps, repository: string): Promise<void> {
	let info: { private?: unknown; visibility?: unknown; archived?: unknown; permissions?: { push?: unknown } } | null;
	try {
		info = await call(deps, 'GET', `/repos/${repository}`) as typeof info;
	} catch (error) {
		if (error instanceof HttpError && error.status === 404) {
			throw new Error(`${repository} was not found, or the credential has no access to it`);
		}
		if (error instanceof HttpError && error.status === 401) { throw new Error('GitHub did not accept the credential'); }
		throw error;
	}
	// `internal` repositories also report private: true, but a whole enterprise can read them.
	if (info?.private !== true || (info.visibility !== undefined && info.visibility !== 'private')) {
		throw new Error(`${repository} is not a private repository; nothing was uploaded`);
	}
	if (info.archived === true) { throw new Error(`${repository} is archived`); }
	if (info.permissions?.push === false) { throw new Error(`the credential cannot write to ${repository}`); }
}

/** The user's own private repositories that can be synced to, the last used first; at most 100. */
export async function listPrivateRepositories(deps: UsageSyncGithubDeps): Promise<string[]> {
	const answer = await call(deps, 'GET', '/user/repos?visibility=private&affiliation=owner&sort=pushed&per_page=100');
	if (!Array.isArray(answer)) { throw new Error('GitHub sent an unreadable answer'); }
	return (answer as Array<{ full_name?: unknown; private?: unknown; visibility?: unknown; archived?: unknown } | null>).flatMap(item => {
		const name = parseSyncRepository(item?.full_name);
		return name && item?.private === true && (item.visibility ?? 'private') === 'private' && item.archived !== true ? [name] : [];
	});
}

/** The names of the files in a folder; none when the folder does not exist. */
export async function listRepositoryFiles(deps: UsageSyncGithubDeps, repository: string, folder: string): Promise<string[]> {
	let entry: { entries?: unknown } | null;
	try {
		entry = await call(deps, 'GET', `/repos/${repository}/contents/${folder}`) as typeof entry;
	} catch (error) {
		if (error instanceof HttpError && error.status === 404) { return []; }
		throw error;
	}
	if (!Array.isArray(entry?.entries)) { throw new Error(`${folder} is not a folder in ${repository}`); }
	return (entry.entries as Array<{ name?: unknown; type?: unknown } | null>)
		.flatMap(item => (item?.type === 'file' && typeof item.name === 'string' ? [item.name] : []));
}

/** The path and content hash of every file, from one request. None for a repository without a commit. */
export async function listRepositoryTree(deps: UsageSyncGithubDeps, repository: string): Promise<Array<{ path: string; sha: string }>> {
	let answer: { tree?: unknown; truncated?: unknown } | null;
	try {
		answer = await call(deps, 'GET', `/repos/${repository}/git/trees/HEAD?recursive=1`) as typeof answer;
	} catch (error) {
		if (error instanceof HttpError && error.status === 409) { return []; }
		if (error instanceof HttpError && error.status === 404) { throw new Error(`${repository} was not found, or the credential has no access to it`); }
		if (error instanceof HttpError && error.status === 401) { throw new Error('GitHub did not accept the credential'); }
		throw error;
	}
	// A partial list would look like files that were deleted.
	if (!Array.isArray(answer?.tree) || answer.truncated === true) { throw new Error(`the files of ${repository} could not be listed`); }
	return (answer.tree as Array<{ path?: unknown; type?: unknown; sha?: unknown } | null>).flatMap(item =>
		(item?.type === 'blob' && typeof item.path === 'string' && typeof item.sha === 'string' && SHA.test(item.sha) ? [{ path: item.path, sha: item.sha }] : []));
}

/** The text of a file by its content hash, as listRepositoryTree() gives it. */
export async function readRepositoryBlob(deps: UsageSyncGithubDeps, repository: string, sha: string): Promise<string> {
	const blob = await call(deps, 'GET', `/repos/${repository}/git/blobs/${sha}`) as { content?: unknown; encoding?: unknown } | null;
	if (blob?.encoding !== 'base64' || typeof blob.content !== 'string') { throw new Error('a file could not be read'); }
	return decode(blob.content);
}

const SHA = /^[0-9a-f]{40,64}$/;

interface StoredFile { text: string; sha: string }

async function readFile(deps: UsageSyncGithubDeps, repository: string, filePath: string): Promise<StoredFile | undefined> {
	let entry: { type?: unknown; sha?: unknown; content?: unknown; encoding?: unknown } | null;
	try {
		entry = await call(deps, 'GET', `/repos/${repository}/contents/${filePath}`) as typeof entry;
	} catch (error) {
		// Also the answer for a repository without any commit yet.
		if (error instanceof HttpError && error.status === 404) { return undefined; }
		throw error;
	}
	if (entry?.type !== 'file' || typeof entry.sha !== 'string' || !SHA.test(entry.sha)) {
		throw new Error(`${filePath} is not a file in ${repository}`);
	}
	if (entry.encoding === 'base64' && typeof entry.content === 'string') { return { text: decode(entry.content), sha: entry.sha }; }
	return { text: await readRepositoryBlob(deps, repository, entry.sha), sha: entry.sha };
}

function decode(base64: string): string {
	return Buffer.from(base64, 'base64').toString('utf8');
}

/** Write one file. Returns false when it was changed since it was read, so the caller can read it again. */
async function writeFile(deps: UsageSyncGithubDeps, repository: string, filePath: string, message: string, text: string, sha: string | undefined): Promise<boolean> {
	try {
		await call(deps, 'PUT', `/repos/${repository}/contents/${filePath}`, {
			message,
			content: Buffer.from(text, 'utf8').toString('base64'),
			...(sha ? { sha } : {}),
		});
		return true;
	} catch (error) {
		const status = error instanceof HttpError ? error.status : undefined;
		// 409: the branch moved. 422: the file was created since it was read.
		if (status === 409 || status === 422) { return false; }
		if (status === 403 || status === 404) {
			throw new Error(`the credential cannot write to ${repository} (a fine-grained token needs Contents: Read and write)`);
		}
		throw error;
	}
}

/**
 * Read a file, let `update` build its new text from the stored one, and write it. `update` returns
 * undefined to leave the file alone. When another environment wrote to the branch in between, the
 * file is read again, so no other write is ever overwritten. Returns whether a commit was made.
 */
export async function updateRepositoryFile(
	deps: UsageSyncGithubDeps,
	repository: string,
	filePath: string,
	message: string,
	update: (stored: string | undefined) => string | undefined,
): Promise<boolean> {
	for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
		const stored = await readFile(deps, repository, filePath);
		const next = update(stored?.text);
		if (next === undefined) { return false; }
		if (await writeFile(deps, repository, filePath, message, next, stored?.sha)) { return true; }
		await (deps.sleepFn ?? sleep)(attempt * 200 + Math.random() * 300);
	}
	throw new Error(`${filePath} kept changing in ${repository}; the next sync tries again`);
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}
