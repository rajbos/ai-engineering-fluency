// Desktop ESLint config — reuses the VS Code extension's ESLint install and rule set.
// Runs in Electron (not the VS Code extension host), so blocking *Sync calls in main-process
// settings/startup code are allowed while no-eval/no-new-func/no-implied-eval and HTML-sink
// XSS bans stay enforced as errors.
import base, { htmlSinkSelectors } from "../vscode-extension/eslint.config.mjs";

export default [
    ...base,
    // Match vscode-extension/ and root src/: unit tests are outside the default lint scope.
    { ignores: ["src/test/**"] },
    {
        files: ["**/*.ts"],
        rules: {
            "@typescript-eslint/no-explicit-any": "error",
            "no-restricted-properties": "off",
            "no-restricted-syntax": ["error", ...htmlSinkSelectors],
        },
    },
    {
        files: ["**/*.test.ts", "**/test/**/*.ts"],
        rules: { "@typescript-eslint/no-explicit-any": "off" },
    },
];
