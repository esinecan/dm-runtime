# Harness capability matrix (W1.3)

The artifact every port and the A-lane decision (owner decision 1) reads first. One row per
harness, every cell backed by a probe result, not by documentation. The **monotool-fallback**
column derives from `can-substitute-result` alone: a harness that cannot substitute a tool
result cannot serve wholesale synthetic content (Wayback bodies, curator forgeries) at the
hook layer, so its DM adapter needs either the monotool (replace the tool surface with one
central DM tool) or the hook-as-diverter pattern.

| Harness | fires on native tools | can deny | can rewrite input | can substitute result | payload reach | ambient-date channel | monotool needed? | evidence |
|---|---|---|---|---|---|---|---|---|
| **pi 0.84.1** (zai/GLM-5.2) | ✓ | ✓ | ✓ (`tool_call` in-place) | ✓ (`tool_result` `{content}`) | ✓ (`before_provider_request`) | closable at payload layer (G1.3) | **no** | `docs/porting/pi-event-reach-map.md` |
| **Claude Code 2.1.150** | ✓ | ✓ | ✓ (`updatedInput`, undocumented) | ✗ (`resultSubstitution` ignored) | ✗ (no such hook) | system-reminder block, hook-unreachable → egress floor | **yes** (or hook-as-diverter) | `docs/results/g0-2-claude-hook-power.md` |
| **CodeWhale 0.9.7** (zai/GLM-5.2) | ✓ (TUI/PTY only; `exec` fires none) | ✓ | ✓ (`updatedInput`, upstream of approval) | ✗ (absent at hook layer) | ✗ (`before_api_request` not a hook seam) | client-side `<turn_meta>` block, closable by patch/config | **yes** (hook-as-diverter, per 13.08 ruling) | `docs/plans/generalization-g0-g9.md` §G0.3 |

## Reading the matrix

- **pi is the only full-reach lane.** All six capabilities present; it needs no monotool and
  no egress floor. This is why pi leads G1 as the pilot — hygiene is provable at the hook
  layer alone.
- **Both hook-CLI archetypes (Claude Code, CodeWhale) are middle-rung**: deny + input-rewrite,
  no result-substitution. Identical rung → the A-lane adapter is one design with two dispatch
  shells, exactly as G2 assumes. The A-lane choice (decision 1) turns on other axes (ambient
  channel closability, deepseek-native, OSS auditability), not on hook power, which is a tie.
- **Result-substitution is the pivot.** It cleanly separates pi (does everything at the hook
  layer) from the CLI archetypes (must divert to a central DM tool for synthetic content).
  The monotool is therefore a fallback rung, not a branch — invoked precisely where this
  column is ✗.
- **Payload reach and ambient closure track together but are not the same.** pi closes the
  ambient date at the payload layer (it has the reach). Neither CLI has payload reach, but
  CodeWhale's ambient channel is a client-side block closable by a small patch, so it does
  NOT force the egress floor; Claude Code's is the one case that genuinely needs G3. Since
  CodeWhale is the leading A-lane candidate, the egress floor currently has no confirmed
  near-term customer — consistent with treating G3 as long-term.

## Open

- The **SDK archetype** (LangGraph/managed, one will be chosen) has no row yet — its
  interception is the framework loop / MCP gateway, not hooks, so the columns above do not
  apply unchanged. A row gets added when the SDK lane is scoped.
- `resultSubstitution` on Claude Code is version-specific (✗ on 2.1.150); re-probe on upgrade
  and update this row.
