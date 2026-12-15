#!/usr/bin/env python3
"""Unit tests for benchmark_toolnames.py. The model is always a stub.

Run directly with: python3 .github/scripts/test_benchmark_toolnames.py -v
"""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from benchmark_toolnames import CASES_PATH, GROUPS, RULES_ONLY, report, run_model, same_name, sign_test
from toolnames_utils import find_friendly_duplicates, find_invalid_friendly_names

KNOWN = {"read_file": "Read File", "nuget": "NuGet", "wait": "Wait"}
CASES = [
    {"pr": 1, "corrected": {"nuget": "NuGet"}, "accepted": {"read_file": "Read File"}},
    {"pr": 2, "accepted": {"wait": "Wait"}},
]


class RunModelTests(unittest.TestCase):
    def test_hides_only_the_tested_entries(self) -> None:
        seen = []
        run_model("m", CASES, KNOWN, lambda ids, known: seen.append((ids, known)) or {})
        self.assertEqual(seen, [
            (["nuget", "read_file"], {"wait": "Wait"}),
            (["wait"], {"read_file": "Read File", "nuget": "NuGet"}),
        ])

    def test_keeps_raw_and_final_names_apart(self) -> None:
        result = run_model("m", CASES, KNOWN, lambda ids, _: {i: "Playwright MCP: Click" for i in ids})
        self.assertEqual({a.raw for a in result.answers}, {"Playwright MCP: Click"})
        self.assertEqual([a.final for a in result.answers], ["Nuget", "Read File", "Wait"])
        self.assertEqual([a.group for a in result.answers], ["corrected", "accepted", "accepted"])

    def test_failed_request_is_counted_and_does_not_stop_the_run(self) -> None:
        def ask(ids: list[str], _: dict) -> dict:
            if "wait" in ids:
                raise TimeoutError("too slow")
            return {i: "Name" for i in ids}
        result = run_model("m", CASES, KNOWN, ask)
        self.assertEqual((result.requests, result.failed_requests, len(result.answers)), (2, 1, 3))


class ScoreTests(unittest.TestCase):
    def test_case_and_optional_mcp_are_ignored(self) -> None:
        self.assertTrue(same_name("Dart: Hot reload", "Dart MCP: Hot Reload"))
        self.assertTrue(same_name("GitHub (Remote): Get Me", "GitHub MCP (Remote): Get Me"))
        self.assertFalse(same_name("Get MCP Server", "Get Server"))
        self.assertFalse(same_name("Bicepschema", "Bicep Schema"))
        self.assertFalse(same_name(None, "Wait"))
        self.assertFalse(same_name({"a": "b"}, "Wait"))

    def test_sign_test(self) -> None:
        self.assertEqual(sign_test(0, 0), 1.0)
        self.assertEqual(sign_test(5, 5), 1.0)
        self.assertAlmostEqual(sign_test(0, 6), 2 / 64)
        self.assertEqual(sign_test(6, 0), sign_test(0, 6))

    def test_report_shows_accuracy_comparison_and_mismatches(self) -> None:
        good = run_model("good", CASES, KNOWN, lambda ids, _: {i: KNOWN[i] for i in ids})
        bad = run_model("bad", CASES, KNOWN, lambda ids, _: {i: "x | `y`" if i == "nuget" else "File Tool" for i in ids})
        rules = run_model(RULES_ONLY, CASES, KNOWN, lambda *_: {})
        text = report([good, bad, rules])
        self.assertIn("| good | 100.0% (3/3) | 100.0% (3/3) |", text)
        self.assertIn("| bad | 0 | 1 | 0 | 1 | 1.000 |", text)
        self.assertIn("| `read_file` | Read File | File Tool | File Tool |", text)
        self.assertNotIn("x | `y`", text)
        self.assertIn(f"| {RULES_ONLY} | - |", text)
        self.assertIn("good: 0 final names differ", text)


class FixtureTests(unittest.TestCase):
    def test_cases_are_unique_valid_and_attainable(self) -> None:
        cases = json.loads(CASES_PATH.read_text(encoding="utf-8"))
        names: dict[str, str] = {}
        for case in cases:
            self.assertLessEqual(set(case), {"pr", *GROUPS})
            for group in GROUPS:
                for tool_id, name in case.get(group, {}).items():
                    self.assertNotIn(tool_id, names)
                    # make_unique would change a repeated name, so no model could get it right.
                    self.assertFalse(find_friendly_duplicates(name, names), f"{tool_id}: {name}")
                    names[tool_id] = name
        self.assertGreater(len(names), 200)
        self.assertEqual(find_invalid_friendly_names(names), [])


if __name__ == "__main__":
    unittest.main()
