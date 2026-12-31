"""Python 3.10+ bridge for one anonymous, text-only tool call. No pip dependencies."""

import json
from pathlib import Path
import subprocess
import sys

BRIDGE = Path(__file__).resolve().with_name("reader.mjs")


def _call(args: list[str], payload: dict) -> dict:
    try:
        proc = subprocess.run(
            ["node", str(BRIDGE), *args],
            input=json.dumps(payload, ensure_ascii=False),
            encoding="utf-8",
            capture_output=True,
            timeout=190,
            check=False,
        )
        if proc.returncode in (0, 1, 2):
            return json.loads(proc.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    return {"ok": False, "text": "读取进程不可用，请检查 Node.js 与 npm ci。"}


def tool_definition() -> dict:
    """OpenAI-compatible Chat Completions function declaration (not Responses)."""
    spec = _call(["--schema"], {})
    if "inputSchema" not in spec:
        raise RuntimeError(spec["text"])
    return {"type": "function", "function": {
        "name": spec["name"], "description": spec["description"],
        "parameters": spec["inputSchema"],
    }}


def bili_view(**arguments) -> str:
    """Return text for a tool-result message, never for a system prompt."""
    result = _call([], arguments)
    return result["text"] if result["ok"] else "未完成：" + result["text"]


if __name__ == "__main__":
    if len(sys.argv) == 1:
        print(json.dumps(tool_definition(), ensure_ascii=False, indent=2))
    else:
        print(bili_view(url=sys.argv[1], action="parts", page=1))
