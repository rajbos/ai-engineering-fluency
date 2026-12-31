/**
 * The CLI's own config file: ~/.ai-engineering-fluency/cli-config.json (issue #2804). An existing
 * ~/.copilot-token-tracker/cli-config.json is copied over on first use (cli/src/dataDir.ts).
 *
 * Holds the settings that have no command-line flag of their own — today the per-user
 * budget (monthly token and/or cost limit plus alert thresholds), consumed by `usage`,
 * `segment` and the `budget` command through the shared src/budgets.ts. Managed with
 * `ai-engineering-fluency budget set|clear`;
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

export interface CliConfig {
	version: 1;
	budget?: BudgetConfig;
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

/** The budget section of the config, or an empty object when unset. */
export function getBudgetConfig(configPath?: string): BudgetConfig {
	return loadCliConfig(configPath).budget ?? {};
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
