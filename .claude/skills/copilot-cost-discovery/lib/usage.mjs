/**
 * Reading exact AI Credit usage from the three places GitHub puts it:
 * agent task sessions, the `usage` artifact of GitHub Agentic Workflows, and the
 * `Copilot usage:` block in job logs. Nothing is estimated.
 */
import zlib from 'node:zlib';

const NANO = 1e9;
export const round = n => Math.round(n * 1e6) / 1e6;

/** `sweagent-capi:gpt-6.1-sol[ReasoningEffort=xhigh]` -> { model, effort } */
export function parseModel(raw) {
	const value = String(raw ?? '').replace(/^[\w-]+:(?=[a-z])/i, '');
	const match = /^([^[]*)(?:\[ReasoningEffort=([\w-]+)\])?/.exec(value);
	return { model: match?.[1] || 'unknown', effort: match?.[2] ?? null };
}

/** Usage of one agent task session, or null when GitHub reports no AI Credits for it. */
export function sessionCredits(session) {
	const usage = session?.usage;
	if (usage?.type !== 'ai_credits') return null;
	const amount = Number(usage.amount ?? usage.credits);
	return Number.isFinite(amount) ? round(amount / NANO) : null;
}

/** Sums entries that share model and effort, most expensive first. */
export function mergeModels(entries) {
	const byKey = new Map();
	for (const e of entries) {
		const key = `${e.model}|${e.effort ?? ''}`;
		const total = byKey.get(key)
			?? { model: e.model, effort: e.effort ?? null, aic: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		for (const field of ['aic', 'input', 'output', 'cacheRead', 'cacheWrite']) total[field] += e[field] ?? 0;
		byKey.set(key, total);
	}
	return [...byKey.values()].map(m => ({ ...m, aic: round(m.aic) })).sort((a, b) => b.aic - a.aic);
}

/** Entries of a gh-aw `token_usage.jsonl` (one line per model call). */
export function parseTokenUsage(text) {
	const entries = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (typeof row.ai_credits_this_response !== 'number') continue;
		entries.push({
			...parseModel(row.model),
			aic: row.ai_credits_this_response,
			input: row.input_tokens,
			output: row.output_tokens,
			cacheRead: row.cache_read_tokens,
			cacheWrite: row.cache_write_tokens,
		});
	}
	return entries;
}

/**
 * Model usage from the files of a gh-aw `usage` artifact: the agent and threat-detection jobs.
 * Falls back to the per-job summaries when the per-call files are absent. Null when neither exists.
 */
export function parseUsageArtifact(files) {
	const find = suffix => [...files].find(([name]) => name === suffix || name.endsWith(`/${suffix}`))?.[1];
	const entries = [];
	let found = false;
	for (const [calls, summary] of [
		['agent/token_usage.jsonl', 'agent_usage.json'],
		['detection/token_usage.jsonl', 'detection_usage.json'],
	]) {
		const perCall = find(calls) ? parseTokenUsage(find(calls).toString('utf8')) : [];
		if (perCall.length > 0) { entries.push(...perCall); found = true; continue; }
		if (!find(summary)) continue;
		let s;
		try { s = JSON.parse(find(summary).toString('utf8')); } catch { continue; }
		if (typeof s.ai_credits !== 'number') continue;
		found = true;
		entries.push({
			...parseModel(s.primary_model),
			aic: s.ai_credits,
			input: s.input_tokens,
			output: s.output_tokens,
			cacheRead: s.cache_read_tokens,
			cacheWrite: s.cache_write_tokens,
		});
	}
	return found ? mergeModels(entries) : null;
}

const USAGE_LINE = /([A-Za-z0-9:._-]+): (\d+) input, (\d+) output, (\d+) cache-read, (\d+) cache-write, (\d+(?:\.\d+)?) AI credits/;

/** Stages of the `Copilot usage:` block(s) in a job log, or null when there is none. */
export function parseUsageLog(log) {
	const entries = [];
	let total = null;
	let inBlock = false;
	const securityScan = /llm-scan:[^\s]+: \d+ input/.test(log);
	for (const line of log.split('\n')) {
		if (line.includes('Copilot usage:')) { inBlock = true; continue; }
		if (!inBlock) continue;
		const match = USAGE_LINE.exec(line);
		if (!match) { inBlock = false; continue; }
		const [, name, input, output, cacheRead, cacheWrite, credits] = match;
		const numbers = { aic: +credits, input: +input, output: +output, cacheRead: +cacheRead, cacheWrite: +cacheWrite };
		if (name === 'total') { total = (total ?? 0) + numbers.aic; continue; }
		// `<model>:<effort>`, or `llm-scan:<model>-<effort>` in AI security scans.
		const [head, tail] = name.split(':');
		const scan = head === 'llm-scan' ? /^(?:pqc-)?(.*)-(low|medium|high|xhigh)$/.exec(tail ?? '') : null;
		entries.push({
			// Other stages of a security scan are named after the step, not the model.
			model: scan ? scan[1] : securityScan ? 'other scan steps' : head,
			effort: scan ? scan[2] : securityScan ? null : tail ?? null,
			...numbers,
		});
	}
	return total === null ? null : { aic: round(total), models: mergeModels(entries) };
}

/**
 * Minimal ZIP reader (stored and deflate), enough for GitHub artifact downloads. `maxBytes` is for all files
 * together: a small archive can unpack to more than fits in memory.
 */
export function unzip(buf, maxBytes = 50 * 1024 * 1024) {
	let end = buf.length - 22;
	while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
	if (end < 0) throw new Error('Not a zip file');
	const count = buf.readUInt16LE(end + 10);
	let pos = buf.readUInt32LE(end + 16);
	const files = new Map();
	let left = maxBytes;
	const tooLarge = () => new Error(`The files in the zip are larger than ${maxBytes} bytes`);
	for (let i = 0; i < count; i++) {
		if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('Corrupt zip directory');
		const method = buf.readUInt16LE(pos + 10);
		const size = buf.readUInt32LE(pos + 20);
		const nameLength = buf.readUInt16LE(pos + 28);
		const extra = buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
		const local = buf.readUInt32LE(pos + 42);
		const name = buf.toString('utf8', pos + 46, pos + 46 + nameLength);
		const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
		const data = buf.subarray(start, start + size);
		if (!name.endsWith('/')) {
			let content = data;
			if (method === 8) {
				try {
					// zlib needs a limit of at least 1.
					content = zlib.inflateRawSync(data, { maxOutputLength: Math.max(left, 1) });
				} catch (error) {
					throw error.code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : error;
				}
			}
			left -= content.length;
			if (left < 0) throw tooLarge();
			files.set(name, content);
		}
		pos += 46 + nameLength + extra;
	}
	return files;
}
