# Per-harness entry points

Checked 11.08.2026. Both containment recipes are implemented in `scripts/run-retrocast.mjs`; the
compiler emits them and does not reinvent them.

| Harness | Server config | Tool schemas | Containment |
|---|---|---|---|
| pi | `~/.pi/agent/mcp.json` | `~/.pi/agent/mcp-cache.json` (on disk, no spawn) | bare `PI_CODING_AGENT_DIR`, full `--system-prompt` replacement, `--no-extensions` + explicit `-e` adapter, per-run `mcp.json` with one server |
| Claude Code | `~/.claude.json` → `mcpServers` | spawn each server; the harness's presented schemas are not the source | `--tools` exclusive allowlist, `--dangerously-skip-permissions`, temp `DM_CONFIG_DIR`; the ambient date leak is not closable here |

pi is the canonical leak-free player: no real-date content reaches its visible context. Claude's
harness injects the real date below the prompt layer where no MCP proxy reaches, so that lane is
sound only for same-harness comparative arms where both sides share the tell.

For pi's cached surface, `python scripts/screen-bindable.py` runs the candidate screen.
