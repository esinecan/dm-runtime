# Plans — surface expansion (P9–P11) and generalization (G0–G9)

Three plans covering the three gaps identified 12.08.2026. Each is multi-phase; each phase
is one dispatchable brief cut from its plan at dispatch time, following the established
pi-queue discipline (agent-lane briefs live as `briefs/*.HOLD.md`, never in `todo/`).

| Plan | Gap | File | Blocking? |
|---|---|---|---|
| P9 | Versioned codebases show present-day code | `p9-git-surface.md` | no — self-contained, start here |
| P10 | CLI tools bypass MCP interception entirely | `p10-cli-surface.md` | no |
| P11 | Harness-ambient date leak on the claude lane | `p11-egress-interception.md` | **P11.0 is a kill gate** |

P7 (compiler skill) is in flight and P8 (tier-3 curator) is unstarted. Neither blocks these.

**`generalization-g0-g9.md` (added 13.08.2026) is the master plan for the next arc**: the
hook-based DM architecture, the archetype taxonomy, the DM contract, certification with
portable live oracles, the knowledge pack, and publication. It subsumes parts of P9–P11
per archetype (stated explicitly inside), starts with three sub-hour kill-gates (G0), and
records the decisions taken so far. Read it before dispatching anything hook-related.

## Dispatch policy (owner ruling, 12.08.2026)

**Effort is `mid` on both harnesses, every phase.** No xhigh. The P6-pre verdict that flash
drones need xhigh is superseded by this ruling — compensate with tighter briefs and
narrower phase scope, not with more thinking budget.

**Claude family stays cheap to avoid quota drain.** Opus is not assigned to any phase in
these plans. Use `haiku` for mechanical and adversarial-checklist work, `sonnet` only where
a phase spans several files or needs judgment at the gate.

**Lane assignment by shape:**

| Work shape | Lane | Model |
|---|---|---|
| Surgical, single-file, well-fenced | pi | `deepseek-v4-flash` |
| Multi-file build, integration | pi | `glm-5.2` |
| Mechanical / adversarial checklist | claude | `haiku` |
| Integration where the gate needs judgment | claude | `sonnet` |
| Anything testing the **claude lane itself** | claude | as above — cannot be delegated to pi |

Bias work onto pi. The claude lane is reserved for phases that must run there to be
meaningful, and for review gates.

## Test-phase requirement

**Every plan ends with a live verification phase, and it is not optional.**

This is the project's most expensive lesson, from P2: the mock suites were green every
single time, and three real defects were caught only by running against live endpoints.
A phase that passes offline tests has not been verified.

Each plan's final phase must produce:

1. Offline suite green (`npm test`, no network, no keys).
2. `npm run leak-probe` green against the new surface, with new adversarial checks added
   for that surface specifically — a probe that does not know about the new leak vector
   passes vacuously.
3. A **live run** against real endpoints or real repos, with artifacts persisted.
4. A transcript-level leak check on the player's visible context, to the P4 standard: grep
   the persisted session for real-date and real-environment content, independently of what
   the agent reports.

Point 4 is the standard P4 set when it closed the ambient leak on pi. Anything claiming to
close a leak meets it or the claim does not stand.

## Standing rules that bind every phase

- **Fail closed.** A surface reachable but unclassified errors on use, never passes through.
- **Period-authentic failure.** When something cannot be served for T, return what the real
  tool would plausibly have returned. Never anything shaped like "that is after the
  retrocast date". One anachronistic refusal breaks the simulation.
- **`DM_ASOF` is the only source of T** and the player can never see or set it.
- **Scrub before cache**, so cached entries are already clean.
- **Mock-mode runs never share a cache directory with live runs** (P5 hazard class).
- **Classify from a server's own schema, never a harness's rendered view** (P7 finding).
- Commits clean: no AI-attribution trailers or footers.
