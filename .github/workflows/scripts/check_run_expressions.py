#!/usr/bin/env python3
"""Fail when a `run:` script contains a `${{ ... }}` expression.

GitHub Actions substitutes `${{ ... }}` into the script text before the shell
parses it, so any value that reaches it (a step output, an input, an event
field) becomes shell code. Pass the value through the step's `env:` instead
and read it as a quoted shell variable ("$NAME", or $env:NAME in PowerShell).
Expressions in a shell comment are substituted too, so they are flagged as well.

Stdlib only, line-based: a `run:` key's script is its own line plus every
following line indented deeper than the key (blank lines included).

Usage: check_run_expressions.py [FILE ...]
With no arguments it scans .github/workflows/*.y*ml, .github/actions/**/*.y*ml
and the distributable github-action/action.yml.
"""

import glob
import re
import sys

RUN_KEY = re.compile(r"^(\s*)(-\s+)?run:(.*)$")
EXPR = re.compile(r"\$\{\{.*?\}\}")


def indent_of(line):
    return len(line) - len(line.lstrip(" "))


def scan(path):
    with open(path, encoding="utf-8") as handle:
        lines = handle.read().splitlines()
    findings = []
    i = 0
    while i < len(lines):
        match = RUN_KEY.match(lines[i])
        if not match:
            i += 1
            continue
        key_indent = len(match.group(1)) + len(match.group(2) or "")
        end = i + 1
        while end < len(lines) and (not lines[end].strip() or indent_of(lines[end]) > key_indent):
            end += 1
        for number in range(i, end):
            for expr in EXPR.findall(lines[number]):
                findings.append(f"{path}:{number + 1}: {expr} inside a run: script")
        i = end
    return findings


def main(argv):
    files = argv or sorted(
        glob.glob(".github/workflows/*.yml")
        + glob.glob(".github/workflows/*.yaml")
        + glob.glob(".github/actions/**/*.yml", recursive=True)
        + glob.glob(".github/actions/**/*.yaml", recursive=True)
        + glob.glob("github-action/action.yml")
    )
    findings = [finding for path in files for finding in scan(path)]
    for finding in findings:
        print(f"::error::{finding}")
    if findings:
        print(
            f"\n{len(findings)} expression(s) are interpolated straight into shell. "
            "Move each into the step's env: and reference it as a quoted variable."
        )
        return 1
    print(f"OK: no ${{{{ }}}} expressions inside run: scripts ({len(files)} files scanned).")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
