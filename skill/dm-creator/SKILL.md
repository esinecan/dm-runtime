---
name: dm-creator
description: Compile a dated retrocast capsule (tiermap, downstreams, launch recipe, COMPILE.md) from a harness's live MCP tool surface for the dm-runtime proxy.
disable-model-invocation: true
---

# DM creator: the compiler

The skill compiles, the runtime (`~/dev/dm-runtime`) executes, the artifact is disposable. The
runtime is harness-agnostic because interception happens at the MCP layer; what varies per box is
the tool inventory, the config format and the containment flags, and absorbing that variance is
this skill's whole job.

Read [references/classification.md](references/classification.md) before classifying anything.
The third question and the introspection rule are the two places a naive compile produces a
capsule that is open while reporting closed.

## Targeting

The default target is the harness the skill is invoked in. Take an explicit target when given one;
compiling from Claude Code against pi is normal. Per-harness config paths, schema sources and
containment recipes: [references/harnesses.md](references/harnesses.md).

## Procedure

**1. Inventory.** Read the target's server config for the live server list. Get each server's
schemas from the on-disk cache where one exists, otherwise by spawning the server and calling
`tools/list` (`mcp__mcp-inspector__insp_tools_list` does this without mounting anything).
Intersect the cache against the live config, because caches retain retired servers. Classify from
the server's own schemas, obtained this way, and from nothing the host harness renders.

Done when the inventory holds every active server's schemas and no retired entry.

**2. Scope.** A real fleet is 250–700 tools and most are irrelevant to any given eval. Propose a
subset and get it confirmed before classifying.

Done when the user has approved the subset and every excluded tool is listed in `COMPILE.md`.

**3. Screen.** Word-boundary pass over input schemas for time-bindable arguments; expect roughly
6% to pass on a general fleet. Treat search-shaped tools as candidates whatever the screen says,
since inline date operators in a free-text query are invisible to schema inspection. The screen
produces candidates, never evidence that a bound works.

Done when every scoped tool is marked candidate or non-candidate with its argument names recorded.

**4. Classify.** Three questions per tool, per `references/classification.md`. Output is tier plus
strategy plus a leak note. Tiers 3 and 4 are recorded as classification and emitted as `deny`; the
runtime cannot execute them yet.

Done when every scoped tool has a tier, a strategy, an idempotency rating and a leak note.

**5. Verify every bound.** For each `requery` entry run the three-step gate: the bounded call
excludes a known-recent item, the unbounded call includes it. An entry that cannot pass is demoted
to `deny` with the failure recorded. Injection is blind, so an unverified bound is an assumption
wearing a config file's clothes.

Done when every `requery` entry has logged output showing the item present unbounded and absent
bounded, or a recorded demotion.

**6. Emit.** Write the four artifacts, then run `npm run leak-probe` against them end to end.

Done when `tiermap.json`, `downstreams.json`, `launch.json` and `COMPILE.md` exist and the
leak-probe exits 0.

## The artifact

Dated, disposable, regenerated rather than hand-edited; a hand-patched tiermap is a capsule whose
provenance no longer exists.

- `tiermap.json`: exposed tool name → `{ tier, strategy, params }`, schema per `config/README.md`.
  Fail-closed: anything reachable and unmapped errors on call.
- `downstreams.json`: the servers to mount, namespaced.
- `launch.json`: the target's containment recipe and player flags.
- `COMPILE.md`: target, compile date, scope and exclusions, per-tool classification with reasoning,
  bind-verification results, known residual leaks.

## Gates before a capsule is usable

- `npm test` green (offline, no keys, no network).
- `npm run leak-probe` holds against the emitted config.
- Every `requery` entry has a recorded bind verification.
- Every reachable tool is classified. Fail-closed means an omission is a denial, and a silent
  denial mid-eval looks to the player like a broken tool.
- Residual leaks written down. Accepted today: tier-1b ranking is still today's ranker over
  date-bounded documents, and the Claude lane's ambient date tell.

## Known residuals in the method

The screen under-counts free-text tools with inline date operators. Tier-3 classification is
advisory until the curator seat exists. The compiler inherits the runtime's tier ceiling: a target
whose useful surface is mostly tier 3 compiles to a mostly-denied capsule, which is an honest
result, so check the tier distribution before investing in a target.
