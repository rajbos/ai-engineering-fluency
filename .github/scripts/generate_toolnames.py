#!/usr/bin/env python3
"""Name unknown tools from an issue with a small local model (check-toolnames.yml).

  extract   read ISSUE_BODY, write the tool ids missing from toolNames.json
  generate  name those ids with Ollama and add them to toolNames.json
  smoke     name a few made-up ids and check the result (lint-toolnames.yml)

The model is good at readable wording but not at following rules, so everything
that can be checked is checked here: each requested id gets a name, a server we
already know keeps its label, and no tool is dropped because its name is taken.
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from itertools import takewhile
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from format_toolnames import TOOL_NAMES_PATH, claude_server_id, server_label, write_grouped  # noqa: E402
from sync_toolnames import friendly_name  # noqa: E402
from toolnames_utils import (  # noqa: E402
    find_friendly_duplicates,
    find_matches_for_new_tool,
    load_tool_names,
    looks_like_json_fragment,
)

MODEL = "qwen2.5:1.5b"
OLLAMA_URL = "http://localhost:11434"
BATCH_SIZE = 20
MAX_BODY_LEN = 100_000
MAX_NAME_LEN = 100

# Only ids of this shape are ever sent to the model, so issue text cannot reach it.
MODEL_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_.:\-]{1,128}$")
# A server can be registered under a name with spaces or slashes, such as
# "pylance mcp server". Those are accepted only as a list item, the form the
# extension reports, because elsewhere backticks hold paths and code.
LISTED_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:\-/ ]{0,126}[A-Za-z0-9_.:\-]$")

PLACEHOLDERS = {"tool name not found", "unknown", "not found", "n/a", "none", "unknown tool"}
ACRONYMS = {
    "mcp": "MCP", "github": "GitHub", "api": "API", "url": "URL", "http": "HTTP",
    "https": "HTTPS", "cli": "CLI", "ui": "UI", "io": "IO", "id": "ID",
    "vscode": "VSCode", "json": "JSON", "html": "HTML", "css": "CSS", "sql": "SQL",
    "git": "Git", "ccd": "CCD", "pr": "PR", "sdk": "SDK", "aws": "AWS",
}

PROMPT_RULES = """Convert each tool ID in the INPUT array to a friendly display name.

RULES:
- Replace _, -, . with spaces; split camelCase (readFile -> Read File); Title Case all words.
- A tool of an MCP server is named "<Server>: <Action>". IDs look like
  mcp_<server>_<tool> (server name cut off at 13 characters), <server>-<tool>,
  or mcp__<server>__<tool>.
- Take the server name from the ID itself. Never use a server that is not in the ID.
- A tool ID without a server is just its words in Title Case.
- Keep every word of the action; do not shorten or reinterpret it.
"""


def extract_candidates(issue_body: str) -> list[str]:
    body = issue_body[:MAX_BODY_LEN]
    found = {m for m in re.findall(r"`([^`\n]+)`", body) if MODEL_SAFE_ID_RE.match(m)}
    found |= {m for m in re.findall(r"(?m)^\s*[-*] `([^`\n]+)`", body) if LISTED_ID_RE.match(m)}
    return sorted(found)


def find_missing(tool_ids: list[str], known: dict[str, str]) -> list[str]:
    missing = []
    for tool_id in tool_ids:
        matches = find_matches_for_new_tool(tool_id, known)
        reason = next((kind for kind, hits in matches.items() if hits), None)
        if reason:
            print(f"Skipping {tool_id!r}: {reason} ({matches[reason][0][1]})")
        else:
            missing.append(tool_id)
    return missing


def _squash(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def clean_name(name: str) -> str:
    """Collapse whitespace and restore acronyms the model title-cases."""
    name = " ".join(name.split())
    return re.sub(r"\b\w+\b", lambda m: ACRONYMS.get(m.group(0).lower(), m.group(0)), name)


def title(value: str) -> str:
    return clean_name(friendly_name(value))


def learn_server_prefixes(known: dict[str, str]) -> dict[str, str]:
    """Map id prefixes to the server label existing entries use for them.

    "mcp_figma_get_screenshot": "Figma MCP: Get Screenshot" shows that the
    prefix "mcp_figma_" means "Figma MCP". One entry is enough for the
    unambiguous mcp__<server>__ form; other prefixes need two that agree.
    """
    votes: dict[str, Counter[str]] = defaultdict(Counter)
    for tool_id, friendly in known.items():
        label = server_label(friendly)
        if not label:
            continue
        server = claude_server_id(tool_id)
        if server:
            votes[f"mcp__{server}__"][label] += 1
            continue
        action = _squash(friendly.partition(":")[2])
        for i in range(len(tool_id) - 1, 0, -1):
            if tool_id[i - 1] in "_-." and _squash(tool_id[i:]) == action:
                votes[tool_id[:i].lower()][label] += 1
                break
    prefixes = {}
    for prefix, counter in votes.items():
        label, count = counter.most_common(1)[0]
        enough = 1 if prefix.startswith("mcp__") else 2
        if prefix not in {"mcp_", "mcp.", "mcp-"} and count >= enough and count * 2 > counter.total():
            prefixes[prefix] = label
    # The server's own entry ("ccd_view": "CCD View") names it when its tools do not.
    for tool_id, friendly in known.items():
        if ":" not in friendly and not claude_server_id(tool_id):
            prefixes.setdefault(f"mcp__{tool_id.lower()}__", friendly)
    return prefixes


def find_server(tool_id: str, prefixes: dict[str, str]) -> tuple[str, str] | None:
    """Return (id prefix, label) when the tool belongs to a server we already name."""
    lowered = tool_id.lower()
    hits = [p for p in prefixes if lowered.startswith(p) and _squash(lowered[len(p):])]
    if not hits:
        return None
    prefix = max(hits, key=len)
    return tool_id[: len(prefix)], prefixes[prefix]


def rule_name(tool_id: str) -> str:
    """Name a tool without the model."""
    server = claude_server_id(tool_id)
    action = title(tool_id[len(f"mcp__{server}__"):]) if server else ""
    return f"{title(server.removeprefix('plugin_'))}: {action}" if server and action else title(tool_id) or tool_id


def usable_model_name(tool_id: str, raw: Any) -> str | None:
    """Return the cleaned model answer, or None when it cannot be right."""
    if looks_like_json_fragment(raw):
        return None
    name = clean_name(raw)
    if not name or "_" in name or len(name) > MAX_NAME_LEN or name.lower() in PLACEHOLDERS:
        return None
    label = server_label(name)
    if claude_server_id(tool_id) and not label:
        return None
    # The model likes to borrow a server from the examples ("Playwright MCP"
    # for an Azure tool) or to describe another action. Both parts have to
    # share a word with the id.
    squashed_id = _squash(tool_id)
    id_words = [w for w in re.split(r"[^a-z0-9]+", tool_id.lower()) if len(w) >= 4]
    for part in filter(None, [label, name.partition(":")[2] if label else name]):
        words = [_squash(w) for w in re.sub(r"\bMCP\b|\(.*?\)", " ", part).split()]
        if not any(w and (w in squashed_id or any(i in w for i in id_words)) for w in words):
            return None
    return name


def choose_name(tool_id: str, raw: Any, prefixes: dict[str, str]) -> str:
    server = find_server(tool_id, prefixes)
    if not server:
        return usable_model_name(tool_id, raw) or rule_name(tool_id)
    prefix, label = server
    tail = tool_id[len(prefix):]
    # Keep the model's word breaks ("bicepschema" -> "Bicep Schema") if the letters match.
    action = clean_name(raw).rpartition(": ")[2] if isinstance(raw, str) else ""
    return f"{label}: {action if _squash(action) == _squash(tail) else title(tail)}"


def make_unique(tool_id: str, name: str, known: dict[str, str], prefixes: dict[str, str]) -> str:
    """Tell a tool apart from one that already has this name (the lint forbids repeats)."""
    if not find_friendly_duplicates(name, known):
        return name
    server = find_server(tool_id, prefixes)
    namespace = re.match(r"^([A-Za-z0-9]+)[.\-](.+)$", tool_id)
    if not server and namespace:
        candidate = f"{title(namespace.group(1))}: {title(namespace.group(2))}"
        if not find_friendly_duplicates(candidate, known):
            return candidate
    qualifier = server[0].strip("_-.") if server else tool_id
    candidate = f"{name} ({qualifier})"
    return candidate if not find_friendly_duplicates(candidate, known) else f"{name} ({tool_id})"


def related_examples(tool_ids: list[str], known: dict[str, str], per_tool: int = 3) -> dict[str, str]:
    """Existing entries closest to the new ids, so the model sees that server's naming."""
    examples: dict[str, str] = {}
    for tool_id in tool_ids:
        def shared(other: str, target: str = tool_id.lower()) -> int:
            return sum(1 for _ in takewhile(lambda pair: pair[0] == pair[1], zip(target, other.lower())))
        closest = sorted(known, key=shared, reverse=True)[:per_tool]
        # "mcp__" alone says nothing about the server.
        examples |= {k: known[k] for k in closest if shared(k) >= 7}
    general = ["run_in_terminal", "mcp_figma_get_screenshot", "openviking-add_skill", "mcp__ccd_session__mark_chapter"]
    return examples | {k: known[k] for k in general if k in known}


def build_prompt(tool_ids: list[str], known: dict[str, str]) -> str:
    examples = "\n".join(
        f"{json.dumps(k)} -> {json.dumps(v)}" for k, v in related_examples(tool_ids, known).items()
    )
    return (
        f"{PROMPT_RULES}\nEXISTING NAMES (use the same server name for the same server):\n{examples}\n\n"
        f"INPUT:\n{json.dumps(tool_ids, indent=2)}\n\nOUTPUT: a flat JSON object with every INPUT ID as key."
    )


def response_schema(tool_ids: list[str]) -> dict[str, Any]:
    """Forces the exact ids as keys; the model otherwise rewrites some of them."""
    return {
        "type": "object",
        "properties": {tool_id: {"type": "string"} for tool_id in tool_ids},
        "required": tool_ids,
        "additionalProperties": False,
    }


def _ollama(path: str, payload: dict[str, Any] | None = None, timeout: int = 300) -> dict[str, Any]:
    request = urllib.request.Request(
        f"{OLLAMA_URL}{path}",
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as err:
        # Only the response body says what went wrong.
        raise OSError(f"Ollama {path}: HTTP {err.code}: {err.read().decode(errors='replace')[:500]}") from err


def pull_model(model: str = MODEL) -> None:
    result = _ollama("/api/pull", {"model": model, "stream": False}, timeout=600)
    if result.get("status") != "success":
        raise RuntimeError(f"could not pull {model}: {result}")
    for local in _ollama("/api/tags").get("models", []):
        print(f"Model {local['name']} ({local['digest'][:12]})")


def ask_model(tool_ids: list[str], known: dict[str, str], model: str = MODEL) -> dict[str, Any]:
    answer = _ollama("/api/generate", {
        "model": model,
        "prompt": build_prompt(tool_ids, known),
        "format": response_schema(tool_ids),
        "stream": False,
        "think": False,  # for models that reason first, such as qwen3
        "options": {"temperature": 0, "seed": 42, "num_ctx": 8192, "num_predict": 2048},
    }).get("response", "")
    print(f"Model response:\n{answer}")
    try:
        parsed = json.loads(answer)
    except json.JSONDecodeError as err:
        print(f"::warning::The model did not return valid JSON ({err}); using rule-based names for this batch.")
        return {}
    return parsed if isinstance(parsed, dict) else {}


def name_tools(
    tool_ids: list[str],
    known: dict[str, str],
    ask: Callable[[list[str], dict[str, str]], dict[str, Any]] = ask_model,
) -> dict[str, str]:
    """Return a unique friendly name for every id. Does not change `known`."""
    askable = [t for t in tool_ids if MODEL_SAFE_ID_RE.match(t)]
    raw: dict[str, Any] = {}
    for start in range(0, len(askable), BATCH_SIZE):
        raw |= ask(askable[start:start + BATCH_SIZE], known)

    all_names = dict(known)
    added: dict[str, str] = {}
    # A server's own id comes before its mcp__<server>__ tools, so it can name them.
    for tool_id in sorted(tool_ids, key=lambda t: claude_server_id(t) is not None):
        # Learned again each time, so several tools of one new server share a label.
        prefixes = learn_server_prefixes(all_names)
        name = make_unique(tool_id, choose_name(tool_id, raw.get(tool_id), prefixes), all_names, prefixes)
        all_names[tool_id] = added[tool_id] = name
    return {tool_id: added[tool_id] for tool_id in tool_ids}


def run_extract(missing_file: Path) -> None:
    tool_ids = extract_candidates(os.environ.get("ISSUE_BODY", ""))
    missing = find_missing(tool_ids, load_tool_names(TOOL_NAMES_PATH))
    print(f"Missing tools: {missing}")
    missing_file.write_text(json.dumps(missing), encoding="utf-8")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
        f.write(f"has_missing={'true' if missing else 'false'}\nmissing_count={len(missing)}\n")


def run_generate(missing_file: Path, names_file: Path) -> None:
    known = load_tool_names(TOOL_NAMES_PATH)
    pull_model()
    added = name_tools(json.loads(missing_file.read_text(encoding="utf-8")), known)
    write_grouped(TOOL_NAMES_PATH, known | added)
    names_file.write_text(json.dumps(added, indent=2), encoding="utf-8")
    print(f"Added {len(added)} name(s):\n{json.dumps(added, indent=2)}")


def run_smoke() -> int:
    """Exercise the pinned Ollama version and the model with ids of every shape."""
    tool_ids = [
        "mcp__smoke_server__list_items", "mcp__smoke_server__get_item", "Smoke-Test-read_page",
        "smoke.wait", "smokeReadFile", "mcp_figma_smoke_test", "smoke test server",
    ]
    known = load_tool_names(TOOL_NAMES_PATH)
    pull_model()
    askable = [t for t in tool_ids if MODEL_SAFE_ID_RE.match(t)]
    raw = ask_model(askable, known)
    if set(raw) != set(askable):
        print(f"::error::The model did not answer for exactly the requested ids: {sorted(raw)}")
        return 1
    print(json.dumps(name_tools(tool_ids, known, lambda *_: raw), indent=2))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Name unknown tools with a local model.")
    parser.add_argument("command", choices=["extract", "generate", "smoke"])
    parser.add_argument("--missing-file", type=Path, default=Path("/tmp/missing-tools.json"))
    parser.add_argument("--names-file", type=Path, default=Path("/tmp/slm-names.json"))
    args = parser.parse_args()
    if args.command == "extract":
        run_extract(args.missing_file)
    elif args.command == "generate":
        run_generate(args.missing_file, args.names_file)
    else:
        return run_smoke()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
