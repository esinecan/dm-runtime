"""P7 prototype v2: precise screen for time-bindable args, plus the brave check."""

import json
import re
from pathlib import Path

AGENT = Path.home() / ".pi" / "agent"

# Word-boundary tokens only. v1's substring tokens (to, age, min_, max_, range,
# day, period) fired on max_rent / min_rooms / page / totalThoughts / radius and
# made the screen useless. Precision matters more than recall here because every
# candidate costs a live probe.
NAME_RE = re.compile(
    r"(^|_)(date|dates|datetime|since|until|before|after|freshness|cutoff|"
    r"asof|as_of|timestamp|start_date|end_date|from_date|to_date|"
    r"published|created_before|created_after|updated_before|updated_after|"
    r"newer_than|older_than|time_range|date_range|tbs|daterange)($|_)",
    re.I,
)
DESC_RE = re.compile(
    r"\b(ISO.?8601|YYYY-MM-DD|epoch seconds|older than|newer than|"
    r"published (?:before|after)|time range|date range|freshness)\b",
    re.I,
)


def load():
    cfg = json.loads((AGENT / "mcp.json").read_text(encoding="utf-8"))
    cache = json.loads((AGENT / "mcp-cache.json").read_text(encoding="utf-8"))["servers"]
    live = set((cfg.get("mcpServers") or {}).keys())
    return live, cache


def hits_for(tool):
    props = (tool.get("inputSchema") or {}).get("properties") or {}
    out = []
    for arg, spec in props.items():
        spec = spec if isinstance(spec, dict) else {}
        desc = str(spec.get("description", ""))
        if NAME_RE.search(arg):
            out.append((arg, "name", spec.get("type", "?")))
        elif DESC_RE.search(desc):
            out.append((arg, "desc", spec.get("type", "?")))
    return out


def main():
    live, cache = load()
    total = 0
    rows = []
    print("=== precise screen: tools with a genuine time-bound argument ===")
    for srv in sorted(live & set(cache)):
        for t in cache[srv].get("tools") or []:
            total += 1
            h = hits_for(t)
            if h:
                rows.append((srv, t["name"], h))

    for srv, name, h in rows:
        pretty = ", ".join(f"{a}[{via}:{ty}]" for a, via, ty in h)
        print(f"  {srv}_{name}: {pretty}")

    print()
    print(f"{total} tools on the live+cached surface")
    print(f"{len(rows)} ({100*len(rows)/total:.0f}%) expose a genuine time-bound arg -> "
          f"`requery` CANDIDATES (still need a live probe to confirm the bound binds)")
    print(f"{total-len(rows)} ({100*(total-len(rows))/total:.0f}%) do not -> cannot be "
          f"`requery` at any tier; must be native / resource / deny")

    print()
    print("=== brave_web_search full schema (v0 recon said query/count/offset only) ===")
    for t in cache.get("brave-search", {}).get("tools") or []:
        if t["name"] == "brave_web_search":
            props = (t.get("inputSchema") or {}).get("properties") or {}
            print("  args:", list(props.keys()))
            fr = props.get("freshness")
            if fr:
                print("  freshness spec:", json.dumps(fr)[:700])


if __name__ == "__main__":
    main()
