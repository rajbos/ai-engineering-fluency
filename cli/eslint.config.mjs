// CLI ESLint config — reuses the VS Code extension's ESLint install and rule set.
// ESLint walks up from each linted file, so cli/src/** resolves this config while
// shared <repo>/src/** keeps using the root eslint.config.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import base, { htmlSinkSelectors } from "../vscode-extension/eslint.config.mjs";

const cliRoot = path.dirname(fileURLToPath(import.meta.url));
const baselinePath = path.join(cliRoot, "lint-baseline.json");
const baselineRules = fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, "utf8")).rules ?? {}
    : {};
const toPattern = (repoRel) => repoRel.startsWith("cli/")
    ? repoRel.slice("cli/".length)
    : "**/" + repoRel;
const legacyAnyFiles = Object.keys(baselineRules["@typescript-eslint/no-explicit-any"] ?? {}).map(toPattern);

export default [
    ...base,
    // Match vscode-extension/ and root src/: unit tests are outside the default lint scope.
    { ignores: ["src/test/**"] },
    {
        // CLI runs in Node, not on the VS Code extension host: blocking *Sync calls are allowed,
        // while no-eval/no-new-func/no-implied-eval and HTML-sink XSS bans stay at error.
        // Override base legacyAnyFiles so @typescript-eslint/no-explicit-any is an error everywhere
        // except the files recorded in cli/lint-baseline.json.
        files: ["**/*.ts"],
        rules: {
            "@typescript-eslint/no-explicit-any": "error",
            "no-restricted-properties": "off",
            "no-restricted-syntax": ["error", ...htmlSinkSelectors],
        },
    },
    ...(legacyAnyFiles.length ? [{
        // Legacy files that still contain explicit `any`: warn only (counts held by cli/lint-baseline.json).
        files: legacyAnyFiles,
        rules: { "@typescript-eslint/no-explicit-any": "warn" },
    }] : []),
    {
        files: ["**/*.test.ts", "**/test/**/*.ts"],
        rules: { "@typescript-eslint/no-explicit-any": "off" },
    },
];
