---
description: "Pick one large function flagged by ESLint max-lines-per-function and refactor it into smaller, focused helpers without breaking tests."
name: "Refactor Large Function"
tools: ["execute/getTerminalOutput", "execute/runInTerminal", "read/terminalLastCommand", "read/terminalSelection", "search/codebase", "read/problems", "execute/testFailure"]
---

# Refactor Large Function

An ESLint complexity or `max-lines-per-function` rule is producing warnings for functions that are too long. Pick **one** of those functions and refactor it into smaller, focused private helpers.

## Step 1 - Identify the target

`vscode-extension/lint-baseline.json` (key `max-lines-per-function`) records which files hold violations. For the function names and sizes, run:

```bash
cd vscode-extension && node_modules/.bin/eslint src --rule '{"max-lines-per-function": ["warn", 80]}' --format stylish
```

Keep the file name line above each `max-lines-per-function` hit.

Choose **one** function to refactor, following these priorities:

1. Prefer a function outside `vscode-extension/src/extension.ts`. `extension.ts` is still a valid target; see Step 5 for how to refactor it.
2. Prefer files that already have unit tests (check `test/unit/` for a matching test file).
3. Among the remaining candidates, pick the one with the clearest logical sections (wizard steps, processing phases, format branches, etc.) - those decompose most cleanly.

Skip functions with a deliberate `eslint-disable` for this rule.

## Step 2 - Read the instructions file

Before touching any code, read `AGENTS.md` and the relevant sub-project instructions file. For `vscode-extension/` work, read `.github/instructions/vscode-extension.instructions.md`.

## Step 3 - Understand the function

Read the full function body and identify natural decomposition boundaries:

- **Wizard / multi-step UI flows**: each step becomes a private method returning `null` on cancellation.
- **Format dispatch** (e.g. JSONL vs JSON vs delta): each format branch becomes its own function.
- **Multi-phase processing**: setup / main loop / finalization each become their own function.
- **Complex sub-operations** inside a branch that push complexity above the threshold: extract them too.

Introduce small result interfaces or types at the top of the file (not exported) to carry data between steps cleanly, rather than long parameter lists.

## Step 4 - Run the baseline tests

Before changing anything, compile and run the existing unit tests to establish a green baseline:

```bash
cd vscode-extension
node_modules/.bin/tsc --noEmit              # type-check
pnpm run test:node                            # unit tests
```

Record which tests cover the target file so you know what to watch.

## Step 5 - Refactor

Where the code goes depends on the file:

- **Outside `extension.ts`:** extract private helpers (leading `_`) in the same file.
- **In `extension.ts`:** move the logic into one module, new or existing, at the destination `docs/adr/EXTENSION-TS-DECOMPOSITION.md` gives for it, and keep the original method as a thin caller. Private helpers alone would make the file longer. Pass dependencies explicitly, not the whole class instance.

Rules for both:

- The public/exported API must not change - only internal structure changes.
- Behaviour must stay identical.
- Each extracted helper should have a single clear responsibility, stated in its name.
- Return `null` (not `undefined`) from a new helper to signal user cancellation or an unrecoverable error; the caller does an early `if (!result) { return; }` guard.
- Do not add new comments unless the code is genuinely non-obvious after extraction.

Tests:

- Logic moved to another module needs unit tests for its main branches and error paths, in a new test file if none fits.
- Helpers that stay in the same file rely on the existing tests. Add a case to an existing test file if the changed behaviour path has none.
- Some tests read the source as text. Keep them passing without weakening what they check.

## Step 6 - Lint and update the baseline

```bash
cd vscode-extension
pnpm run lint:baseline:update
git diff lint-baseline.json
pnpm run lint
```

The baseline diff may only lower or remove counts that this refactor explains. If it raises a count or adds a file or rule, fix the code. Do not fix unrelated warnings.

## Step 7 - Run the full test suite and build

```bash
cd vscode-extension
node_modules/.bin/tsc --noEmit              # type-check
pnpm run test:node                            # unit tests
node esbuild.js --production                # production bundle
```

If the change touches webview HTML, webview messages or a panel, also run `pnpm run check:contract` and `pnpm run check:interaction`.

All checks must pass. If a test fails, fix the refactoring - do not modify the tests unless the test itself was wrong before your change.

## Step 8 - Commit

Write a commit in this format, followed by the co-author trailer your own environment defines, if any:

```
refactor: decompose <FunctionName> into focused helpers

<One or two sentences describing which logical sections were extracted
and why the split makes sense.>
```

## Step 9 - Open a PR

Open a pull request to `main`. The PR description should:

- Lead with the motivation (ESLint rule violation, cognitive overhead).
- List the extracted helpers in a small table (method name | responsibility).
- Confirm that all unit tests pass and the production build succeeds.
- Note any pre-existing warnings that were not introduced by this change.

## Constraints

- Change only the file being refactored, the one destination module (`extension.ts` targets only), their test files and `vscode-extension/lint-baseline.json`. If more is needed, pick another function.
- Never raise a lint limit or baseline count to get a check to pass.
- Do not change any exported function signatures or public class method signatures.
- If `tsc` or unit tests fail after your change, revert and choose a different decomposition strategy rather than patching around the failure.
