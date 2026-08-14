# dm-runtime — the chronicle

An onboarding narrative for the owner, written 12.08.2026. The repo's other documents
each describe a state; this one describes the order things happened in and why each step
followed from the one before.

It exists because of a specific gap. This project was built as a deliberate hands-off
experiment: the owner did the design and set the gates, and every line of phase code was
written by delegated workers. That worked — the thing exists and it runs — but it means
the owner never watched it get built, and a repo full of finished artifacts does not
teach you the reasoning that produced them. This document is the missing narration.

Where this contradicts an older document, this one is later. Where it states a number,
the number came from a run whose artifacts are in `docs/results/` or `runs/`.

---

## The premise, before any code

**05.08.2026 — the design session.**

The idea is *retrocasting*. Take an agent, route its entire tool surface through a proxy
that presents the internet as it stood on a past date T, ask it to predict things that
have since resolved, and score it against what actually happened. History is a free
oracle: you never have to wait for the future to arrive, because it already did.

The obstacle is leakage, and the session identified two kinds:

**Weight-level** — the model already knows the outcome from training. The fix is to
sample T only from the window between the player model's knowledge cutoff and today,
with tool-free contamination probes as a backstop.

**Tool-level** — live tools return the present. The fix is the proxy, and the proxy needs
a policy per tool. That policy became the **tier taxonomy**, which is the intellectual
core of the whole project. It classifies by a single question: where does time live in
the tool's backing data, and can we reach the past version of it? The curator's
intervention escalates with each tier — rewrite nothing, rewrite the query, rewrite the
source, rewrite reality, recurse.

- **Tier 0**, time-invariant. Filesystem, calculators, local execution. Pass through, but
  scrub incidental leaks like file mtimes.
- **Tier 1a**, deterministic timestamped archives. Mail, git history, market data. Re-issue
  the call with a `≤ T` bound and you get the genuine past.
- **Tier 1b**, ranked search with date filters. Documents get bounded to `≤ T`, but the
  *ranking* is still today's ranker, and today's ranker knows what mattered. Usable, with
  a named residual leak.
- **Tier 2**, present state with a historical archive elsewhere. Fetching a URL. Swap the
  source to a Wayback snapshot and reformat to the original tool's output schema.
- **Tier 3**, present-only with no archive. Live feeds, listings, availability. Here the
  curator genuinely forges. Highest invention risk, strictest rules.
- **Tier 4**, delegated agents. Tools that are themselves models. The clean framing is
  recursion: the delegate becomes another player inside the same simulation.

Two things fall out of the taxonomy immediately. Cost and risk concentrate at the top —
tiers 0 to 2 are mechanical and honest, tier 3 is where a curator can silently poison the
eval. And the world-state cache is only mandatory from tier 3 up, because tiers 1 and 2
are consistent for free: they return real data.

That observation set the v0 scope. **Build tiers 0 through 2 only, with no curator LLM at
all.** That is the entire reason v0 was small enough to finish.

---

## The build night

Everything below happened between 22:18 on 06.08 and 07:26 on 07.08. Roughly nine hours.
Each phase was one brief on the pi-queue, dispatched to a worker, and gated on review
before the next started. No phase code was written by the owner.

### P1 — the proxy skeleton (06.08, 22:18–22:35)

*Lane: pi glm-5.2 drone. Approved first attempt.*

Repo seeded with the design doc, then a TypeScript scaffold and the shape that everything
else hangs off: an **MCP-in-the-middle** server. It mounts real downstream MCP servers as
a client, re-exposes their tools namespaced, and gates every call through a tier map.

The architectural commitment made here is load-bearing and was never revisited: because
interception happens at the MCP layer, *below* the harness, the proxy is portable to any
harness that speaks MCP. The design doc says it outright — do not collapse the proxy into
a set of standalone tools.

Two invariants landed with it. `DM_ASOF` is the only source of T and the proxy refuses to
start without it. And the tier map is **fail-closed**: a tool that is reachable but
unmapped returns an error, never a passthrough. Every tool the player can reach must be
explicitly classified.

Testable against an in-repo stub downstream, so P1 needed zero network and zero keys.

### P2 — the freeze (06.08, 22:58–23:32)

*Lane: sonnet agent, after the zai quota wall took the drone offline. Approved on round three.*

The strategies that actually do the work: `requery` for tiers 1a and 1b, `resource` for
tier 2, plus the native tools and the outbound scrubber. Acceptance was a **leak probe** —
an adversarial script that tries to discover the real date through the proxy and fails.

This is the phase that taught the project its most durable operational lesson. The mock
test suites were green every single time. Three real defects were caught **only** by
running against live endpoints:

1. **Stooq's keyless CSV endpoint is bot-gated** behind a JavaScript proof-of-work.
   Swapped to the Yahoo v8 chart API. That swap carried its own trap: Yahoo's response
   `meta` object contains the present-day price, so it must never be read or forwarded.
   Prices are bare numbers and the scrubber cannot catch them. A canary test now enforces it.
2. **The Wayback CDX query took 68 seconds** server-side in the shape originally written
   (`from=0&collapse=digest`). Bounded to `limit=-4`, it takes four.
3. **archive.org hard-blocks fake-browser user agents** with HTTP 498, while Yahoo
   *requires* one. Resolved with a per-host UA policy in the fetcher.

None of these are exotic. All three would have shipped silently behind green mocks.

Also here: the **period-authentic failure rule**. When something cannot be served for
date T, return what the real tool would plausibly have returned — empty results, a 404 —
and never anything shaped like "that is after the retrocast date." One anachronistic
refusal breaks the simulation.

### P3 — runner, scorer, and the first pilot (07.08, 00:04)

*Lane: sonnet agent.*

The machinery to actually run an eval: spawn a contained player per frozen date, collect
structured predictions, resolve them against real history, and score with Brier plus
accuracy against a coin-flip baseline. Predictions are deliberately dull — binary
direction over five trading days on equities — because v0 was proving the capsule, not
doing science.

The first live pilot used haiku across two dates. Six of six predictions parsed and
resolved. Brier 0.33 against a 0.25 coin-flip baseline, which is to say the player was
worse than chance. That was the correct and expected result: it demonstrated plumbing, not
forecasting skill.

### The discovery — a third leak category (07.08, 00:07)

The pilot surfaced something the design had not anticipated, and it is the most
interesting finding in the project.

**The harness itself leaks the present.** The claude CLI injects the real current date
into a system-reminder block that sits *below* the prompt layer, regardless of
`--system-prompt`, `--append-system-prompt`, or `--setting-sources`. An MCP proxy cannot
reach that layer, because the proxy lives below the harness and this injection lives
inside it.

It was caught because the haiku player **noticed the contradiction in its own thinking**
and chose to play along with the prompt's date. No tool-level or output leak resulted, but
the premise that the player never learns it is in a simulation was not airtight.

This became **leak category three: harness-ambient.** Weight-level and tool-level were
designed for. This one was discovered by building, which is the whole argument for
building.

v0's stance was to accept and document it, on the reasoning that comparative evals survive
a tell both arms share.

### P4 — a second harness, and closing the leak (07.08, 02:12–02:15)

*Lane: sonnet agent.*

Rather than accept the ambient leak, the project added **pi as a second player harness** —
and closed it. With a full `--system-prompt` replacement rather than an append, the
`--no-*` kill switches, and a bare `PI_CODING_AGENT_DIR`, the pi player's visible context
contained **zero** real-date or real-environment content. Verified twice independently:
by the building agent, and by the manager grepping persisted session transcripts.

**pi is now the canonical leak-free player harness.** The alternative route — `--bare`
claude players — was mooted, since it required API-key auth and this box is OAuth-only.

This phase also proved the portability claim was real rather than theoretical, since the
same proxy served a completely different harness without modification.

One piece of hard-won mechanism worth knowing: pi needs a **priming call** before the real
run. Its `directTools` resolution reads the MCP adapter's metadata cache synchronously at
extension load, before the eager connect has finished. On a fresh bare agent directory
there is no cache yet, so the first call sees exactly zero tools — verified empirically,
with the model saying so directly rather than hallucinating a number.

### P5 — native search (07.08, 06:20–06:37)

*Lane: sonnet agent, which died at a session limit and was resumed.*

Added `dm_search`, and the reason it is a *native* tool rather than a proxied downstream
is a decision worth understanding — it was revisited later and the revisit matters.

The original plan routed search through the box's existing brave-search MCP server under
a `requery` strategy. Recon at the time concluded that server's tool schema exposed only
`query`, `count` and `offset`, with no freshness argument to inject, so a `requery`
override had nothing to bind to. The Brave HTTP API itself does honor a freshness range
directly, so `dm_search` was written to call it natively instead, with a hard four-field
output allowlist.

That recon conclusion was generalized in the review handover into a broader claim: that no
search MCP can carry a freshness bound. **On 11.08 that generalization was found to rest
on a measurement artifact.** See the last section.

Two bugs the drone caught on itself in this phase: the scrubber missed ISO-8601 datetimes,
and an offline dry-run had contaminated the persistent shared cache with mock data. The
second was caught via a cache-file delta and wiped before the live run, and it named a
hazard class — mock-mode runs must never share a cache directory with live runs.

### P6-pre — tightening the scrub (07.08, 06:46)

*Lane: deepseek-v4-flash drone. Approved first attempt.*

A residual leak from P5: search snippets carried **year-less month-day fragments**, and
one live instance read like a report of an event after T. Fixed with conservative
redaction, gated to `dm_search` output only, with the other tools proven byte-identical by
test.

Lane verdict recorded here: flash-class drones are viable for surgical, well-fenced code
units given tight briefs. Multi-file integration work stays on stronger agents.

### P6 — the experiment the build existed for (07.08, 07:26)

*Lane: sonnet agent.*

Two stacks, one identical frozen world. Arm A was claude with Opus; arm B was pi with
GLM-5.2. Eight trading dates across June and July 2026, three instruments, 24 predictions
per arm.

The methodological centerpiece is the **shared world**. Both arms ran against one
persistent cache, and the sharing was proven mechanically rather than asserted: 43 cache
entries continuous across arms, and 16 of arm B's 95 calls served from writes arm A had
made. Where the two players issued overlapping queries they saw literally the same world,
not two independently sampled ones. Contamination probes passed for both models — each
refused to fabricate and cited its cutoff.

Results:

| Arm | Stack | Accuracy | Mean Brier |
|---|---|---|---|
| B | pi + GLM-5.2 | 50.0% | 0.2631 |
| A | claude + Opus | 33.3% | 0.2773 |

Both worse than the 0.25 coin-flip baseline. n = 24 per arm, so this is suggestive and
nothing more — no p-values, honest-pilot framing throughout.

**The unplanned finding is the better one.** Opus called `dm_wayback_fetch` **zero times**
across every claude-harness run in this repo's entire history. GLM-5.2 used it on six of
eight dates. Tool-selection style is a measurable property of a stack, and it is visible
only under identical frozen worlds — which is exactly the instrument this project built.

---

## The handover, and the deliberate stop (07.08, 15:41)

`REVIEW.md` was written for post-hoc owner review, and the task was parked with a stated
reason: **P7 is owner-heavy design that feeds the workshop and KEV material, and starting
it by blind delegation at that context depth would shortchange it.**

That was the right call, and it is also the moment the onboarding gap opened. Everything
above had been built without the owner watching, and the next step was the first one that
required him.

Also recorded that day: the search-channel question. A box-wide standing task now prefers
the google-search MCP over brave-search wherever a channel is chosen, and `dm_search` was
made an explicit **carve-out**. The reasoning is that every property making google's
channel better for live research makes it unsound for a time-frozen capsule — its date
filter works on index date rather than document date, `with_content` performs a live
present-day page load, and its output carries `total_matches`, which is a present-day
index estimate and therefore a leak scalar.

---

## P7 begins (11.08.2026)

The compiler. The insight is one level of abstraction up: doing this for one harness is
not the same as doing it for the next, so the *method* should be portable, not just the
runtime. A skill compiles a DM against whichever harness it targets; the runtime executes
it; the per-harness artifact is dated and disposable, regenerated rather than hand-edited.

The skill was scaffolded and installed. Three findings came out of writing it, and each
changed the procedure.

**Classification needs a third question.** The design had two — does the output encode the
present, and does a timestamped archive exist. The build added: *does this tool's schema
expose an argument the bound can bind to?* Because `applyRequery` writes the argument onto
the outgoing call blindly, with no check the downstream declares it, a tier map can name a
bound the downstream silently discards. The tier map validates, the proxy starts, nothing
binds, and every artifact of the run says the capsule was closed. Every `requery` entry now
needs an empirical gate — and the gate needs both halves, because without confirming that
an *unbounded* call returns the item, a broken bound and an empty result set look identical.

**Introspect the server, never the harness.** Two channels disagreed about the same binary
on the same day. Asked directly, the brave-search server exposes fifteen arguments
including `freshness`, typed to accept exactly the date-range syntax `dm_search` uses. pi's
on-disk cache agrees. What shows only `query`/`count`/`offset` is *Claude Code's presented
schema* — while that same presented tool's description still advertises freshness controls.
The contradiction between description and schema is the tell. It is server-specific rather
than a general reduction, since google-search came through the same channel intact.

This reopens the P5 generalization. The recorded recon description matches the harness view
exactly, and the server disagrees with it. Narrowly scoped: it does not argue for changing
`dm_search`, and it leaves the independent objections to google-search untouched, none of
which were about bindability.

**Most of a real fleet cannot be time-bounded at all.** Measured over pi's live surface of
252 tools, exactly 14 — six percent — expose a genuine time argument. The other 94% have
nothing to bind to and cannot use `requery` at any tier, which is the number that justifies
the runtime's bias toward native reimplementation.

Ruling made: the compiler classifies all five tiers as data but emits executable strategies
only for tiers 0 through 2, writing tiers 3 and 4 out as `deny` with their classification
attached. The runtime's type for a tier admits only `0`, `1a`, `1b` and `2`, so a tier-3
entry would stop the proxy from starting. This keeps the compiler unblocked by the curator
work that has not been done.

---

## What exists now, in one paragraph

A time-frozen MCP proxy with five tier strategies and three native tools; a runner, scorer
and cross-arm comparison harness that drives either of two player harnesses; a mechanical
leak probe; 182 offline tests that need no network and no keys; one completed two-stack
comparative experiment with a genuine unplanned finding; and a compiler skill with its
method written down. Remaining: the curator seat for tier 3, and tier-4 recursion, parked.

## What the hands-off experiment actually cost

Worth stating plainly, since it is the reason this document exists. The delegation worked
on its own terms — every phase was gated, three real defects were caught at those gates
that mock suites had passed, and two workers caught and disclosed their own bugs rather
than hiding them. What it did not produce is owner familiarity. The artifacts record
decisions without recording the reasoning that produced them, and reasoning is what you
need in order to make the *next* decision. The gap is not in the code. It is in the
narration, and narration has to be written on purpose.

---

## Addendum (14.08.2026): P11.2 subsumed on the pi lane

The hook arc (see `docs/plans/hook-arc-delivery.md` and
`docs/results/w3-pi-hook-adapter-gates.md`) closed the ambient-date channel on pi at
the `before_provider_request` payload layer — the adapter rewrites post-T dates and
real-environment lines inside the outgoing payload itself, fail-closed by safe
substitution. The G1.3 live gate passed with a reviewer content-grep of zero
real-date/real-env hits. P11.2 as planned (mitm egress rewrite for pi) is therefore
retired; the egress design remains on file for archetypes without payload reach.
Native-tool interception (P10's shell gap, on pi) closed in the same wave at the
`tool_call` layer.

---

## The hook arc (W0–W6, 14.08.2026): first backend of the generalization

The generalization plan (G0–G9) posits the DM contract is satisfiable by more than one
interception mechanism. The hook arc built and proved the first: **the pi hook adapter**,
a subagent-driven build (glm-5.2, then deepseek-v4-flash after a mid-arc zai quota reset),
manager as architect/reviewer, every wave closed by a live gate the manager re-ran.

- **W1–W2**: probes measured pi's event reach and Claude Code's (the capability matrix);
  the idempotency axis (idempotent / non-idem-local / non-idem-egress) became the fourth
  classification question, with cache participation derived from it.
- **W3**: the adapter itself — `tool_call` request interception, `tool_result` scrub+cache
  tail, `before_provider_request` ambient close (**P11.2 retired on pi** — no mitm, no
  cert), and the injection-channel census + guards. All four G1 gates passed. dm_* natives
  are player-callable via `registerTool()`.
- **W4**: hardening the tells. File mtimes and the `date` command are **rewritten** to T
  (not denied — denial was itself detectable); the meta-inference probe confirmed
  clock/timestamp/reroute rewrites are semantically invisible, and left the requery
  arg-echo as a documented residual (prefer native/reroute over requery). SPA blank-shell
  fetches now fail period-authentically instead of silently starving the player. This wave
  also caught a latent multi-turn context-array bug in W3.4 that single-call gates missed.
- **W5**: the git surface, on hooks. The materializer freezes a workspace at T; the
  adapter intercepts the player's `git` calls and routes them by idempotency — reads to a
  shadow clone under an unliftable `--before=T`, workspace writes real and T-dated,
  egress denied. The old P9 `dm_git_*` MCP trio and PATH shims dissolved into the adapter.
  Live-verified by materializing dm-runtime itself at a mid-history T.
- **W6**: the headline. Two distinct interception mechanisms — the MCP proxy and the hook
  adapter — served **one identical frozen world** from a shared cache, proven by 4/4
  byte-equal cache-key collisions. World equivalence across backends is the G9 claim, and
  it is only measurable because the cache key carries no backend identifier.

392 offline tests; the arc merged to master at `hook-arc-complete`. What it did NOT do:
touch the A-lane port (G2, owner decision 1 pending), the egress floor (G3, no confirmed
customer), or the certification suite (G7). Those are the next arcs.
