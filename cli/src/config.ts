/**
 * The CLI's own config file: ~/.ai-engineering-fluency/cli-config.json (issue #2804). An existing
 * ~/.copilot-token-tracker/cli-config.json is copied over on first use (cli/src/dataDir.ts).
 *
 * Holds the settings that have no command-line flag of their own — today the per-user
 * budget (monthly token and/or cost limit plus alert thresholds), consumed by `usage`,
 * `segment` and the `budget` command through the shared src/budgets.ts, and the weekly
 * digest webhook block (`digest`), mirroring the extension settings
 * `aiEngineeringFluency.digest.*`. Managed with `ai-engineering-fluency budget set|clear`;
 * hand-editing works too, the file is plain JSON and unknown/extra keys are preserved on save.
 *
 * Resolved on use (not at import) so tests can point the home directory at a temp folder.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { BudgetConfig } from '../../src/budgets';
import { getSettingsDir } from './dataDir';
import { writeFileAtomic } from './cliCache';
import { mkdirPrivateSync } from './privateFsSync';

/**
 * Weekly digest webhook config (issue #2804 §4) — the `digest` block of cli-config.json,
 * sharing one schema with the extension settings `aiEngineeringFluency.digest.*` and the
 * server-side DIGEST_WEBHOOK_URL on the sharing server. A digest carries aggregate numbers
 * only — tokens, cost, top models, fluency stage delta, budget status — never prompt content.
 */
export interface DigestConfig {
	/** Outgoing webhook URL (Slack/Teams incoming webhook or generic JSON POST). Empty/unset = off. */
	webhookUrl?: string;
	/** Day of week to send, 0 (Sunday) to 6 (Saturday); default 1 (Monday), UTC. */
	dayOfWeek?: number;
	/** Include burn-rate anomalies in the digest (default true). */
	includeAnomalies?: boolean;
	/** Period key of the last sent digest — the at-most-once-per-period state. */
	lastSentPeriod?: string;
}

export interface CliConfig {
	version: 1;
	budget?: BudgetConfig;
	digest?: DigestConfig;
	/** Preserved so hand-edits and future keys survive a `budget set`. */
	[extra: string]: unknown;
}

export const CLI_CONFIG_VERSION = 1;

/** Resolved on use (not at load) so tests can point the home directory at a temp folder. */
function configDir(): string { return getSettingsDir(); }
export function getConfigPath(): string { return path.join(configDir(), 'cli-config.json'); }

/** Reads the config file. Missing or corrupt files yield an empty config — never throws. */
export function loadCliConfig(configPath: string = getConfigPath()): CliConfig {
	try {
		if (!fs.existsSync(configPath)) { return { version: CLI_CONFIG_VERSION }; }
		const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { version: CLI_CONFIG_VERSION };
		}
		const config: CliConfig = { ...parsed, version: CLI_CONFIG_VERSION };
		if (config.budget !== undefined && (typeof config.budget !== 'object' || config.budget === null || Array.isArray(config.budget))) {
			delete config.budget;
		}
		if (config.digest !== undefined) {
			const digest = sanitizeDigestConfig(config.digest);
			if (digest) {
				config.digest = digest;
			} else {
				delete config.digest;
			}
		}
		return config;
	} catch {
		return { version: CLI_CONFIG_VERSION };
	}
}

/** Writes the config file atomically. Throws on failure. */
export function saveCliConfig(config: CliConfig, configPath: string = getConfigPath()): void {
	mkdirPrivateSync(path.dirname(configPath));
	writeFileAtomic(configPath, JSON.stringify({ ...config, version: CLI_CONFIG_VERSION }, null, '\t') + '\n');
}

/** Validates the `digest` block on load: invalid sections or fields are dropped, never throw. */
function sanitizeDigestConfig(value: unknown): DigestConfig | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
	const d = value as Record<string, unknown>;
	const out: DigestConfig = {};
	if (typeof d.webhookUrl === 'string' && d.webhookUrl.length <= 2048) { out.webhookUrl = d.webhookUrl; }
	if (Number.isInteger(d.dayOfWeek) && (d.dayOfWeek as number) >= 0 && (d.dayOfWeek as number) <= 6) { out.dayOfWeek = d.dayOfWeek as number; }
	if (typeof d.includeAnomalies === 'boolean') { out.includeAnomalies = d.includeAnomalies; }
	if (typeof d.lastSentPeriod === 'string' && d.lastSentPeriod.length <= 32) { out.lastSentPeriod = d.lastSentPeriod; }
	return Object.keys(out).length > 0 ? out : undefined;
}

/** The budget section of the config, or an empty object when unset. */
export function getBudgetConfig(configPath?: string): BudgetConfig {
	return loadCliConfig(configPath).budget ?? {};
}

/** The digest section of the config, or an empty object when unset. */
export function getDigestConfig(configPath?: string): DigestConfig {
	return loadCliConfig(configPath).digest ?? {};
}

/**
 * Merges a patch into the digest section and saves. `undefined` values remove the key.
 * Returns the updated digest section.
 */
export function updateDigestConfig(patch: Partial<DigestConfig>, configPath: string = getConfigPath()): DigestConfig {
	const config = loadCliConfig(configPath);
	const digest: DigestConfig = { ...(config.digest ?? {}) };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			delete (digest as Record<string, unknown>)[key];
		} else {
			(digest as Record<string, unknown>)[key] = value;
		}
	}
	if (Object.keys(digest).length === 0) {
		delete config.digest;
	} else {
		config.digest = digest;
	}
	saveCliConfig(config, configPath);
	return config.digest ?? {};
}

/**
 * Merges a patch into the budget section and saves. `undefined` values remove the key
 * (so `budget clear --tokens` works), numbers are validated by the caller. Returns the
 * updated budget section.
 */
export function updateBudgetConfig(patch: Partial<BudgetConfig>, configPath: string = getConfigPath()): BudgetConfig {
	const config = loadCliConfig(configPath);
	const budget: BudgetConfig = { ...(config.budget ?? {}) };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			delete (budget as Record<string, unknown>)[key];
		} else {
			(budget as Record<string, unknown>)[key] = value;
		}
	}
	if (Object.keys(budget).length === 0) {
		delete config.budget;
	} else {
		config.budget = budget;
	}
	saveCliConfig(config, configPath);
	return config.budget ?? {};
}
