/**
 * Token accounting shared by the OpenCode-family adapters (OpenCode and Kilo Code).
 *
 * Verified against real session stores: an assistant message's `tokens.total` is the
 * total of THAT API call (input + output + reasoning + cache.read + cache.write), not a
 * running session total, and `tokens.input` excludes cache reads and writes. It only
 * looks cumulative because the re-sent context grows. Per-message figures are summed.
 *
 * Contract (see `ModelUsage` in types.ts): `inputTokens` includes cache reads and
 * cache writes, so `cachedReadTokens <= inputTokens`, matching the Claude adapters.
 */

export interface OpenCodeFamilyTokenFields {
	total?: unknown;
	input?: unknown;
	output?: unknown;
	reasoning?: unknown;
	cache?: { read?: unknown; write?: unknown };
}

export interface OpenCodeFamilyMessageTokens {
	/** Input including cache reads and cache writes. */
	input: number;
	/** Output plus reasoning. */
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
}

function num(value: unknown): number {
	const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Normalises one assistant message's `tokens` object to the shared contract. */
export function getOpenCodeFamilyMessageTokens(tokens: OpenCodeFamilyTokenFields | undefined | null): OpenCodeFamilyMessageTokens {
	const output = num(tokens?.output);
	const reasoning = num(tokens?.reasoning);
	const cacheRead = num(tokens?.cache?.read);
	const cacheWrite = num(tokens?.cache?.write);
	const fromComponents = num(tokens?.input) + cacheRead + cacheWrite;
	// A message that only reports `total` still yields its input; never below the cache parts.
	const fromTotal = Math.max(0, num(tokens?.total) - output - reasoning);
	return { input: Math.max(fromComponents, fromTotal), output, reasoning, cacheRead, cacheWrite };
}
