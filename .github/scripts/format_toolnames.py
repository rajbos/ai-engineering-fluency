#!/usr/bin/env python3
"""Group src/toolNames.json by MCP server.

New entries used to be appended at the end, which scattered one server over
many places. This moves every entry to where its server first appears and
leaves everything else in its existing order, so running it twice changes
nothing. Run it after editing the file by hand:

    python3 .github/scripts/format_toolnames.py          # rewrite
    python3 .github/scripts/format_toolnames.py --check  # report only
"""

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from toolnames_utils import canonicalize_tool_id, load_tool_names  # noqa: E402

TOOL_NAMES_PATH = Path(__file__).resolve().parents[2] / "src" / "toolNames.json"
_CLAUDE_MCP_RE = re.compile(r"^mcp__(.+?)__")


def server_label(friendly: str) -> str | None:
    """Server part of "<Server>: <Tool>"; None for no label or a bare "MCP"."""
    label, colon, _ = friendly.partition(":")
    label = label.strip()
    return label if colon and label and label.lower() != "mcp" else None


def claude_server_id(tool_id: str) -> str | None:
    """Server id of a Claude Code style `mcp__<server>__<tool>` id."""
    match = _CLAUDE_MCP_RE.match(tool_id)
    return match.group(1).lower() if match else None


def first_server_labels(tool_names: dict[str, str]) -> dict[str, str]:
    """First label per `mcp__<server>__` id, as getMcpServerLabels() in toolUtils.ts."""
    labels: dict[str, str] = {}
    for tool_id, friendly in tool_names.items():
        server, label = claude_server_id(tool_id), server_label(friendly)
        if server and label:
            labels.setdefault(server, label)
    return labels


def _family(label: str) -> str:
    """Key that puts "GitHub MCP (Local)", "GitHub MCP" and "GitHub" together."""
    bare = re.sub(r"\(.*?\)|\bmcp\b", " ", label.lower())
    return re.sub(r"[^a-z0-9]", "", bare)


def _first_ids(tool_names: dict[str, str]) -> dict[str, str]:
    """First id per lookup key. toolUtils.ts uses the first match for ids that are not listed."""
    first: dict[str, str] = {}
    for tool_id, friendly in tool_names.items():
        first.setdefault(f"tool {canonicalize_tool_id(tool_id)}", tool_id)
        server = claude_server_id(tool_id)
        if server and server_label(friendly):
            first.setdefault(f"server {server}", tool_id)
    return first


def _group(tool_names: dict[str, str], keep_in_place: set[str]) -> dict[str, str]:
    claude_labels = first_server_labels(tool_names)
    labels = {label.lower() for label in map(server_label, tool_names.values()) if label}

    families: dict[str, dict[str, list[str]]] = {}
    for tool_id, friendly in tool_names.items():
        label = server_label(friendly) or claude_labels.get(claude_server_id(tool_id) or "")
        if not label and friendly.lower() in labels:
            label = friendly  # the entry for the server itself, e.g. "Lucid"
        # An entry without a server gets a key of its own and so stays in place.
        family = _family(label) if label and tool_id not in keep_in_place else ""
        key = family or f"\0{tool_id}"
        families.setdefault(key, {}).setdefault((label or "").lower(), []).append(tool_id)

    return {
        tool_id: tool_names[tool_id]
        for by_label in families.values()
        for tool_ids in by_label.values()
        for tool_id in tool_ids
    }


def group_by_server(tool_names: dict[str, str]) -> dict[str, str]:
    """Return the same entries with each server's entries next to each other.

    An entry that would move ahead of another one for the same lookup key stays
    in place when that would change the name an unlisted tool id resolves to.
    """
    first_before = _first_ids(tool_names)
    keep_in_place: set[str] = set()
    while True:
        grouped = _group(tool_names, keep_in_place)
        overtaking = {
            tool_id
            for key, tool_id in _first_ids(grouped).items()
            if _shown_name(key, tool_id, tool_names) != _shown_name(key, first_before[key], tool_names)
        }
        if not overtaking:
            return grouped
        keep_in_place |= overtaking


def _shown_name(key: str, tool_id: str, tool_names: dict[str, str]) -> str | None:
    friendly = tool_names[tool_id]
    return server_label(friendly) if key.startswith("server ") else friendly


def render(tool_names: dict[str, str], newline: str = "\n") -> str:
    """Render in the file's leading-comma style."""
    entries = [f"{json.dumps(k)}: {json.dumps(v)}" for k, v in tool_names.items()]
    return newline.join(["{", "  " + f"{newline}  ,".join(entries), "}", ""])


def write_grouped(path: Path, tool_names: dict[str, str]) -> None:
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(render(group_by_server(tool_names)))


def main() -> int:
    parser = argparse.ArgumentParser(description="Group src/toolNames.json by MCP server.")
    parser.add_argument("--check", action="store_true", help="exit 1 if the file is not grouped")
    args = parser.parse_args()

    tool_names = load_tool_names(TOOL_NAMES_PATH)
    with open(TOOL_NAMES_PATH, encoding="utf-8", newline="") as f:
        current = f.read()
    if current == render(group_by_server(tool_names)):
        print("toolNames.json is grouped by server.")
        return 0
    if args.check:
        print("toolNames.json is not grouped by server. Run: python3 .github/scripts/format_toolnames.py")
        return 1
    write_grouped(TOOL_NAMES_PATH, tool_names)
    print("Grouped toolNames.json by server.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
