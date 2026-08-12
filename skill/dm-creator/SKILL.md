---
name: dm-creator
description: Compile a time-frozen DM (dungeon master) capsule for a specific agent harness — enumerate its MCP tool surface, classify every tool into the retrocast tier taxonomy, verify that each time bound actually binds, and emit a dated build artifact the dm-runtime proxy can execute. Invoke when standing up a retrocasting eval on a new harness or box, when a harness's tool surface has drifted and its tiermap needs regenerating, or on "compile a DM for this harness", "build the tier map", "set up a retrocast capsule here". Not for running an eval once a capsule exists — that is dm-runtime's runner.
---

# DM creator — the compiler

Turns a harness's live tool surface into a capsule the `dm-runtime` proxy can run.

The split this rests on: **the skill compiles, the runtime executes, the artifact is
disposable.** The runtime (`~/dev/dm-runtime`) is one repo shared across boxes and is
harness-agnostic by construction — interception happens at the MCP layer, below the
harness. What varies per box is the tool inventory, the config format, and the
containment flags, and absorbing that variance is this skill's entire job.

Classification procedure and its evidence: `references/classification.md`. Read it
before classifying anything; the third question and the introspection rule are the two
places a naive compile produces a capsule that is open while reporting closed.

## Targeting

Default target is the harness the skill is invoked in. Take an explicit target when
given one — compiling from Claude Code against pi is normal and is the case the
portability claim actually rests on.

Per-harness entry points as of 11.08.2026:

| Harness | Server config | Tool schemas | Containment |
|---|---|---|---|
| pi | `~/.pi/agent/mcp.json` | `~/.pi/agent/mcp-cache.json` (on disk, no spawn) | bare `PI_CODING_AGENT_DIR`, full `--system-prompt` replacement, `--no-extensions` + explicit `-e` adapter, per-run `mcp.json` with one server |
| Claude Code | `~/.claude.json` → `mcpServers` | spawn each server; **do not** read the harness's presented schemas | `--tools` exclusive allowlist, `--dangerously-skip-permissions`, temp `DM_CONFIG_DIR`; ambient date leak is NOT closable here |

Both containment recipes are implemented in `scripts/run-retrocast.mjs` and were
verified live in P4/P6. The compiler emits them, it does not reinvent them.

pi is the canonical leak-free player: P4 proved zero real-date content reaches its
visible context, re-confirmed under live P6 load. Claude's harness injects the real date
below the prompt layer where no MCP proxy reaches, so that lane is sound only for
same-harness comparative arms where both sides share the tell.

## Procedure

**1. Inventory.** Read the target's server config for the live server list. Get each
server's schemas — from the on-disk cache where one exists, otherwise by spawning the
server and calling `tools/list` (`mcp__mcp-inspector__insp_tools_list` does this without
mounting anything). Intersect cache against live config; caches retain retired servers.
Never classify from the host harness's rendered tool list.

**2. Scope.** A real fleet is 250–700 tools and most are irrelevant to any given eval.
Propose a subset and get it confirmed before classifying. Record what was excluded —
a scope decision left implicit reads later as a coverage claim.

**3. Screen.** Word-boundary pass over input schemas for time-bindable arguments. Expect
roughly 6% to pass on a general fleet. Treat search-shaped tools as candidates whatever
the screen says; inline date operators in a free-text query are invisible to schema
inspection.

**4. Classify.** Three questions per tool, per `references/classification.md`. Output is
tier plus strategy plus a leak note. Tiers 3 and 4 are recorded as classification but
emitted as `deny` — the runtime cannot execute them yet.

**5. Verify every bound.** For each `requery` entry, run the three-step gate: bounded
call excludes a known-recent item, unbounded call includes it. An entry that cannot pass
is demoted to `deny` with the failure recorded. This step is not skippable — injection
is blind, so an unverified bound is an assumption wearing a config file's clothes.

**6. Emit.** Write the artifact, then run `npm run leak-probe` against it end to end.

## The artifact

Dated, disposable, regenerated rather than hand-edited. Tool surfaces drift as servers
are added and versions change; a hand-patched tiermap is a capsule whose provenance no
longer exists.

- `tiermap.json` — exposed tool name → `{ tier, strategy, params }`, schema per
  `config/README.md`. Fail-closed: anything reachable and unmapped errors on call.
- `downstreams.json` — the servers to mount, namespaced.
- `launch.json` — the target's containment recipe and player flags.
- `COMPILE.md` — target, date compiled, scope and what was excluded, per-tool
  classification with reasoning, bind-verification results, known residual leaks.

`COMPILE.md` is the part that makes a run auditable months later. A tiermap alone says
what was decided; it never says what was rejected or why.

## Gates before a capsule is usable

- `npm test` green (offline, no keys, no network).
- `npm run leak-probe` holds against the emitted config.
- Every `requery` entry has a recorded bind verification.
- Every reachable tool is classified — fail-closed means an omission is a denial, and a
  silent denial mid-eval looks to the player like a broken tool.
- Residual leaks written down, not just known. The accepted ones today: tier-1b ranking
  is still today's ranker over date-bounded documents, and the Claude lane's ambient
  date tell.

## Known residuals in the method itself

The screen under-counts free-text tools with inline date operators. Tier-3 classification
is currently advisory — nothing executes it until the curator seat exists. And the
compiler inherits the runtime's tier ceiling, so a target whose useful surface is mostly
tier 3 will compile to a mostly-denied capsule; that is an honest result, not a failure,
but it means checking the tier distribution before investing in a target.
