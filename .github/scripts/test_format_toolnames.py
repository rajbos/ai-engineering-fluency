#!/usr/bin/env python3
"""Unit tests for format_toolnames.py.

Run directly with: python3 .github/scripts/test_format_toolnames.py -v
"""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from format_toolnames import group_by_server, render


class GroupByServerTests(unittest.TestCase):
    def test_moves_entries_to_where_their_server_first_appears(self) -> None:
        names = {
            "read_file": "Read File",
            "lucid-a": "Lucid: A",
            "bash": "Bash",
            "mcp_figma_x": "Figma MCP: X",
            "Lucid": "Lucid",
            "lucid-b": "Lucid: B",
        }
        grouped = group_by_server(names)
        self.assertEqual(
            list(grouped), ["read_file", "lucid-a", "Lucid", "lucid-b", "bash", "mcp_figma_x"]
        )
        self.assertEqual(grouped, names)

    def test_keeps_the_variants_of_one_server_together(self) -> None:
        names = {
            "a": "GitHub MCP (Local): A", "b": "Bash", "c": "GitHub: C",
            "d": "GitHub MCP (Local): D", "e": "GitHub Actions: E",
        }
        self.assertEqual(list(group_by_server(names)), ["a", "d", "c", "b", "e"])

    def test_unlabelled_claude_tool_joins_its_server(self) -> None:
        names = {"mcp__srv__a": "Srv: A", "bash": "Bash", "mcp__srv__b": "Just B"}
        self.assertEqual(list(group_by_server(names)), ["mcp__srv__a", "mcp__srv__b", "bash"])

    def test_bare_mcp_is_not_a_server(self) -> None:
        names = {"mcp_reload": "MCP: Reload", "bash": "Bash", "mcp_validate": "MCP: Validate"}
        self.assertEqual(list(group_by_server(names)), list(names))

    def test_does_not_change_which_name_an_unlisted_id_resolves_to(self) -> None:
        # Both get_me ids have the same lookup key and the first one wins.
        names = {
            "github-mcp-server-x": "GitHub MCP: X",
            "github-get_me": "Octocat: Get Me",
            "github-mcp-server-get_me": "GitHub MCP: Get Me",
            "github-mcp-server-y": "GitHub MCP: Y",
        }
        order = list(group_by_server(names))
        self.assertLess(order.index("github-get_me"), order.index("github-mcp-server-get_me"))
        self.assertEqual(order[:2], ["github-mcp-server-x", "github-mcp-server-y"])

    def test_grouping_twice_changes_nothing(self) -> None:
        names = {"a": "S: A", "b": "T: B", "c": "S: C", "d": "T: D", "e": "E"}
        once = group_by_server(names)
        self.assertEqual(list(group_by_server(once)), list(once))

    def test_render_uses_leading_commas(self) -> None:
        text = render({"a": "A", "b": "B"})
        self.assertEqual(text, '{\n  "a": "A"\n  ,"b": "B"\n}\n')
        self.assertEqual(json.loads(text), {"a": "A", "b": "B"})


if __name__ == "__main__":
    unittest.main()
