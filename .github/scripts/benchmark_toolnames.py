#!/usr/bin/env python3
"""Compare local models for generate_toolnames.py on names a maintainer reviewed.

    python3 .github/scripts/benchmark_toolnames.py                     # the current MODEL
    python3 .github/scripts/benchmark_toolnames.py qwen2.5:1.5b gemma3:1b

Needs a running Ollama (start_ollama.sh) and downloads each model. The
"Benchmark Tool Names" workflow runs it on the kind of runner that uses the
model. The first model is the one the others are compared with.

toolnames_benchmark.json holds tool ids from merged add-toolnames/issue-* PRs,
one case per PR. "corrected" names were changed or added by the maintainer, so
the current model got most of them wrong; "accepted" names are model output that
was merged unchanged, which favours the model that wrote it (qwen2.5:1.5b until
December 2026). Read the two groups separately. Left out are names that are
wrong, that break the prompt's own rules, that another id already uses, that
name a server in a way the id cannot tell, or that the checks in name_tools
never produce, even from a model that answers with the reviewed name.
"""

import argparse
import json
import math
import os
import re
import sys
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from format_toolnames import TOOL_NAMES_PATH  # noqa: E402
from generate_toolnames import MODEL, ask_model, name_tools, pull_model  # noqa: E402
from toolnames_utils import load_tool_names  # noqa: E402

CASES_PATH = Path(__file__).resolve().parent / "toolnames_benchmark.json"
GROUPS = ("corrected", "accepted")
RULES_ONLY = "no model (rules only)"

Ask = Callable[[list[str], dict[str, str]], dict[str, Any]]


@dataclass
class Answer:
    pr: int
    tool_id: str
    group: str
    expected: str
    raw: Any
    final: str


@dataclass
class Result:
    model: str
    answers: list[Answer] = field(default_factory=list)
    seconds: float = 0.0
    requests: int = 0
    failed_requests: int = 0


def comparable(name: Any) -> str | None:
    """Ignore letter case and the optional "MCP" after a server name.

    Reviewed names use both "Dart MCP: Hot Reload" and "Terminal: Read Terminal",
    so neither form is a mistake.
    """
    if not isinstance(name, str):
        return None
    return re.sub(r" mcp(?=( \([^)]*\))?:)", "", " ".join(name.lower().split()))


def same_name(name: Any, expected: str) -> bool:
    return comparable(name) == comparable(expected)


def run_model(model: str, cases: list[dict[str, Any]], known: dict[str, str], ask: Ask) -> Result:
    """Name every case with its own entries hidden, as if its issue had just come in."""
    result = Result(model)
    for case in cases:
        expected = {tool_id: name for group in GROUPS for tool_id, name in case.get(group, {}).items()}
        visible = {tool_id: name for tool_id, name in known.items() if tool_id not in expected}
        raw: dict[str, Any] = {}

        def timed_ask(tool_ids: list[str], names: dict[str, str]) -> dict[str, Any]:
            started = time.monotonic()
            try:
                answer = ask(tool_ids, names)
            except OSError as err:  # includes timeouts and HTTP errors
                print(f"::warning::{model} failed on PR {case['pr']}: {err}")
                answer = {}
            result.seconds += time.monotonic() - started
            result.requests += 1
            result.failed_requests += not answer
            raw.update(answer)
            return answer

        final = name_tools(list(expected), visible, timed_ask)
        result.answers += [
            Answer(case["pr"], tool_id, group, name, raw.get(tool_id), final[tool_id])
            for group in GROUPS for tool_id, name in case.get(group, {}).items()
        ]
    return result


def sign_test(better: int, worse: int) -> float:
    """Chance of a difference at least this uneven if both models were equally good."""
    total = better + worse
    tail = sum(math.comb(total, k) for k in range(min(better, worse) + 1))
    return min(1.0, 2 * tail / 2**total)


def share(hits: int, total: int) -> str:
    return f"{100 * hits / total:.1f}% ({hits}/{total})" if total else "-"


def report(results: list[Result]) -> str:
    """Markdown tables, followed by the names each model got wrong."""
    lines = [
        "A name counts as correct when it equals the reviewed name, ignoring letter case and the",
        "optional \"MCP\" after a server name. \"Final\" is the name after the checks in `name_tools`.",
        "",
        "| Model | Raw model answer | Final | Final, exactly equal | Final, corrected names "
        "| Final, accepted names | Run time | Failed requests |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for result in results:
        answers = result.answers
        groups = [[a for a in answers if a.group == group] for group in GROUPS]
        uses_model = result.model != RULES_ONLY
        lines.append("| " + " | ".join([
            result.model,
            share(sum(same_name(a.raw, a.expected) for a in answers), len(answers)) if uses_model else "-",
            share(sum(same_name(a.final, a.expected) for a in answers), len(answers)),
            share(sum(a.final == a.expected for a in answers), len(answers)),
            *(share(sum(same_name(a.final, a.expected) for a in group), len(group)) for group in groups),
            f"{result.seconds / 60:.1f} min" if uses_model else "-",
            f"{result.failed_requests}/{result.requests}" if uses_model else "-",
        ]) + " |")

    baseline = results[0]
    if len(results) > 1:
        lines += [
            "",
            f"Final names compared with {baseline.model}. Tools of one server tend to go right or wrong "
            "together, so p is based on PRs, not names: the chance of a split this uneven between "
            "equally good models.",
            "",
            "| Model | Names only this one has right | Names only the first has right "
            "| PRs where this one is better | PRs where the first is better | p |",
            "| --- | --- | --- | --- | --- | --- |",
        ]
    for result in results[1:]:
        gains, losses = Counter(), Counter()
        for ours, first in zip(result.answers, baseline.answers, strict=True):
            right = same_name(ours.final, ours.expected)
            if right != same_name(first.final, first.expected):
                (gains if right else losses)[ours.pr] += 1
        prs = gains.keys() | losses.keys()
        better = sum(gains[pr] > losses[pr] for pr in prs)
        worse = sum(gains[pr] < losses[pr] for pr in prs)
        lines.append(
            f"| {result.model} | {gains.total()} | {losses.total()} | {better} | {worse} "
            f"| {sign_test(better, worse):.3f} |"
        )

    for result in results:
        wrong = [a for a in result.answers if not same_name(a.final, a.expected)]
        lines += [
            "", f"<details><summary>{result.model}: {len(wrong)} final names differ</summary>", "",
            "| Tool id | Reviewed name | Model answer | Final name |", "| --- | --- | --- | --- |",
        ]
        lines += [
            f"| `{a.tool_id}` | {a.expected} | {cell(a.raw)} | {cell(a.final)} |" for a in wrong
        ]
        lines += ["", "</details>"]
    return "\n".join(lines) + "\n"


def cell(value: Any) -> str:
    """Model output as harmless table text."""
    text = " ".join(str("" if value is None else value).split())[:120]
    return re.sub(r"([\\`|<>\[\]@])", r"\\\1", text)


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare local models on reviewed tool names.")
    parser.add_argument("models", nargs="*", default=[MODEL], help=f"Ollama model names (default: {MODEL})")
    args = parser.parse_args()

    cases = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    known = load_tool_names(TOOL_NAMES_PATH)
    results = []
    for model in args.models:  # all first, so a failed download does not waste a long run
        pull_model(model)
    for model in args.models:
        # One unmeasured request, so loading the model does not count as naming time.
        ask_model(["warm_up"], known, model)
        results.append(run_model(model, cases, known, lambda ids, names, m=model: ask_model(ids, names, m)))
    results.append(run_model(RULES_ONLY, cases, known, lambda *_: {}))

    text = report(results)
    print(text)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
