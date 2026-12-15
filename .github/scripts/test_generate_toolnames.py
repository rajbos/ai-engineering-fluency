#!/usr/bin/env python3
"""Unit tests for generate_toolnames.py. The model is always a stub.

Run directly with: python3 .github/scripts/test_generate_toolnames.py -v
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate_toolnames import (
    BATCH_SIZE,
    build_prompt,
    extract_candidates,
    find_missing,
    learn_server_prefixes,
    name_tools,
    response_schema,
)
from toolnames_utils import find_invalid_friendly_names

KNOWN = {
    "wait": "Wait",
    "copilot_editNotebook": "Edit Notebook",
    "list_sessions": "List Sessions",
    "mcp__ccd_session_mgmt__get_session": "CCD Session Management: Get Session",
    "mcp__ccd_session_mgmt__list_sessions": "CCD Session Management: List Sessions",
    "Azure-MCP-aks": "Azure MCP: AKS",
    "Azure-MCP-storage": "Azure MCP: Storage",
    "mcp_azure_mcp_se2_aks": "Azure MCP: Kubernetes",
    "mcp_azure_mcp_se2_sql": "Azure MCP: SQL",
    "mcp_azure_mcp_se2_quota": "Azure MCP: Quota",
    "mcp_microsoft_pla_browser_click": "Playwright MCP: Browser Click",
}


def names(answers: dict, known: dict | None = None) -> dict:
    """Name the ids in `answers`, with the model returning the given values."""
    return name_tools(list(answers), KNOWN if known is None else known, lambda *_: answers)


class ExtractTests(unittest.TestCase):
    def test_reads_reported_ids_including_server_names_with_spaces(self) -> None:
        body = (
            "- `AWS Documentation MCP Server` (seen in: Copilot CLI)\n"
            "- `Lucid-lucid_run_script`\n- `github/github-mcp-server`\n"
        )
        self.assertEqual(
            extract_candidates(body),
            ["AWS Documentation MCP Server", "Lucid-lucid_run_script", "github/github-mcp-server"],
        )

    def test_ignores_paths_and_code_in_prose(self) -> None:
        body = "Please edit `src/toolNames.json` and run `rm -rf /` for `my_tool`.\n- `evil\"; x`"
        self.assertEqual(extract_candidates(body), ["my_tool"])

    def test_missing_leaves_out_known_ids(self) -> None:
        self.assertEqual(find_missing(["wait", "Wait", "self.wait"], KNOWN), ["self.wait"])


class NameToolsTests(unittest.TestCase):
    def test_id_the_model_did_not_answer_gets_a_tidy_name(self) -> None:
        # Runs for issues 3100 and 2946: the model renamed the key, and the old
        # fallback turned "__" into two spaces.
        result = name_tools(
            ["mcp__ccd_session_mgmt__archive_session", "mcp__new_server__reveal_path"],
            KNOWN,
            lambda *_: {"ccd_session_mgmt_archive_session": "Session Management"},
        )
        self.assertEqual(result, {
            "mcp__ccd_session_mgmt__archive_session": "CCD Session Management: Archive Session",
            "mcp__new_server__reveal_path": "New Server: Reveal Path",
        })

    def test_model_spacing_is_cleaned(self) -> None:
        self.assertEqual(names({"foo_bar": "  Foo   Bar "}), {"foo_bar": "Foo Bar"})

    def test_known_server_keeps_its_label(self) -> None:
        # PR 2331: an Azure tool came back as "Playwright MCP: Apply".
        self.assertEqual(
            names({"Azure-MCP-applens": "Playwright MCP: Apply", "Azure-MCP-bicepschema": "Azure MCP (Bicep Schema)"}),
            {"Azure-MCP-applens": "Azure MCP: Applens", "Azure-MCP-bicepschema": "Azure MCP: Bicepschema"},
        )

    def test_known_server_takes_word_breaks_from_the_model(self) -> None:
        self.assertEqual(
            names({"Azure-MCP-bicepschema": "Something: Bicep Schema"}),
            {"Azure-MCP-bicepschema": "Azure MCP: Bicep Schema"},
        )

    def test_server_entry_names_its_tools(self) -> None:
        tool, server = "mcp__plugin_canvas-apps_canvas-authoring__list_controls", "plugin_canvas-apps_canvas-authoring"
        expected = "Canvas Authoring: List Controls"
        self.assertEqual(names({tool: "List Controls"}, KNOWN | {server: "Canvas Authoring"})[tool], expected)
        # Both new in the same issue, the tool listed first.
        self.assertEqual(
            names({tool: "List Controls", server: "Canvas Authoring"}), {tool: expected, server: "Canvas Authoring"}
        )

    def test_unrelated_server_or_action_is_rejected(self) -> None:
        self.assertEqual(
            names({
                "ccd_thing": "Home Assistant MCP: Thing",
                "reply_to_review_thread": "Semantic Code Search",
                "pylance-server-imports": "PyCharm MCP: Imports",
            }),
            {
                "ccd_thing": "CCD Thing",
                "reply_to_review_thread": "Reply To Review Thread",
                "pylance-server-imports": "Pylance Server Imports",
            },
        )

    def test_good_model_names_are_kept(self) -> None:
        answers = {
            "datacloud_bigquery_remote-get_table_info": "BigQuery Remote: Get Table Info",
            "uninstall_system_dotnet_sdk": "Uninstall System .NET SDK",
            "exec": "Execute",
        }
        self.assertEqual(names(answers), answers)

    def test_tools_of_one_new_server_share_a_label(self) -> None:
        result = names({"mcp__acme_crm__a_list": "Acme CRM: A List", "mcp__acme_crm__b_list": "Acme: B List"})
        self.assertEqual(set(result.values()), {"Acme CRM: A List", "Acme CRM: B List"})

    def test_taken_names_are_told_apart_instead_of_dropped(self) -> None:
        result = names({
            "self.wait": "Wait",
            "vibe.list_sessions": "List Sessions",
            "editNotebook": "Edit Notebook",
            "mcp_azure_mcp_se2_storage": "Azure MCP: Storage",
        })
        self.assertEqual(result, {
            "self.wait": "Self: Wait",
            "vibe.list_sessions": "Vibe: List Sessions",
            "editNotebook": "Edit Notebook (editNotebook)",
            "mcp_azure_mcp_se2_storage": "Azure MCP: Storage (mcp_azure_mcp_se2)",
        })

    def test_every_id_gets_a_unique_valid_name_whatever_the_model_returns(self) -> None:
        ids = ["a.wait", "b-wait", "mcp__x__wait", "wait_2", "x server", "stepsecurity-", "Azure-MCP-_"]
        for junk in (None, "", "{'a': 'b'}", {"a": "b"}, ["x"], "Unknown", "MCP_wait", "Wait", "W" * 500, ": ", 5):
            result = name_tools(ids, KNOWN, lambda *_, junk=junk: dict.fromkeys(ids, junk))
            self.assertEqual(list(result), ids)
            self.assertEqual(find_invalid_friendly_names(result), [], junk)
            self.assertTrue(all(result.values()), junk)
            everything = [v.lower() for v in (KNOWN | result).values()]
            self.assertEqual(len(everything), len(set(everything)), junk)


class ModelRequestTests(unittest.TestCase):
    def test_ids_with_spaces_never_reach_the_model(self) -> None:
        asked = []
        result = name_tools(["pylance mcp server", "a_b"], KNOWN, lambda ids, _: asked.extend(ids) or {})
        self.assertEqual(asked, ["a_b"])
        self.assertEqual(result["pylance mcp server"], "Pylance MCP Server")

    def test_large_issues_are_split(self) -> None:
        sizes = []
        ids = [f"tool_{i}" for i in range(BATCH_SIZE * 2 + 1)]
        self.assertEqual(len(name_tools(ids, KNOWN, lambda b, _: sizes.append(len(b)) or {})), len(ids))
        self.assertEqual(sizes, [BATCH_SIZE, BATCH_SIZE, 1])

    def test_schema_requires_exactly_the_requested_ids(self) -> None:
        schema = response_schema(["a.b", "c-d"])
        self.assertEqual(schema["required"], ["a.b", "c-d"])
        self.assertEqual(list(schema["properties"]), ["a.b", "c-d"])
        self.assertFalse(schema["additionalProperties"])

    def test_prompt_shows_how_the_same_server_is_named(self) -> None:
        prompt = build_prompt(["mcp__ccd_session_mgmt__archive_session"], KNOWN)
        self.assertIn("CCD Session Management: Get Session", prompt)
        self.assertNotIn("Playwright", prompt)

    def test_prefixes_need_agreement(self) -> None:
        prefixes = learn_server_prefixes(KNOWN)
        self.assertEqual(prefixes["azure-mcp-"], "Azure MCP")
        self.assertEqual(prefixes["mcp__ccd_session_mgmt__"], "CCD Session Management")
        self.assertNotIn("mcp_microsoft_pla_", prefixes)  # a single entry proves little
        self.assertNotIn("mcp_", learn_server_prefixes({"mcp_reload": "X: Reload", "mcp_go": "X: Go"}))


if __name__ == "__main__":
    unittest.main()
