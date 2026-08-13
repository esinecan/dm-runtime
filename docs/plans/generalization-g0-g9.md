# Plan: dm-runtime generalization — hook architecture, archetypes, distributable, publication

Independent second-model plan. Extends the repo's existing P-scheme (P1–P8 built/planned,
P9–P11 surface-expansion, unstarted). The generalization is a separate axis and is numbered
**G0–G9** to avoid implying it replaces P9–P11; where a G-phase subsumes part of a P-phase
on a given archetype, the fold is stated explicitly.

House style for every gate is the project's own **bind audit**: cheap, read-only where
possible, run BEFORE building on the assumption, decisive. Each gate names what an agent
runs, what it measures, and the verdict that means pass. Sequencing rule obeyed throughout:
each phase's riskiest assumption is burned down by its first gate before any build work in
that phase starts.

## Decisions needed first (they gate the most downstream work)

1. **OPEN, narrowed (13.08.2026): pi leads G1 (its seam is already in production, R1).
   The live question is the archetype-A reference lane — CodeWhale or Claude Code — and
   the preferred player harness.** CodeWhale (v0.9.7, Rust/MIT, deepseek-first, fresh
   install on this box) has a Claude-shaped hook surface but two unverified properties;
   G0.3 settles the lane choice empirically.
2. **DECIDED (13.08.2026): certification promises "contract invariants held against
   portable oracles" (R2)** — never "leak-free". G7/G9 framing follows.
3. **DECIDED (13.08.2026): the knowledge pack forces the porting agent through the gates
   (R3), with an explicit opt-out.** The kit is not the universal solution; it is
   universally helpful. Opt-out ports emit capsules stamped UNCERTIFIED; certification
   refuses to stamp them, it does not silently pass them.

**Execution tracks:** G0 → G1 → G2 → G3 (hook core) ∥ G5 (composite search — parallel from
day one). G4 needs only G0; G6 needs G1 + G5; G7 needs G1 + G2; G8 needs G4–G7; G9 last.

---

## Reframings this plan inherits (the sequencing depends on these)

**R1 — pi's extension-event surface is richer than the brief assumes, and it is already in
production use as the player's sole extension.** The brief frames pi (archetype B) as the
"no-hooks, adapter-fork" secondary case behind "hook-ful CLI harnesses (A, the majority,
Claude Code model)." Empirically the opposite is true at the interception layer: pi's
events include `tool_call` (mutate input in place, or block), `tool_result` (replace
`content`), `before_provider_request` (replace the entire outgoing payload),
`before_agent_start` (inject message + rewrite system prompt), `context` (mutate the
message array), and `resources_discover` (govern skills/prompts/themes). Claude Code's
hooks reach the tool layer but not the outgoing API payload. So the reach ordering is
pi (fullest) > Claude Code (tool + context, no payload) > MCP-gateway-only (degenerate).
The current pi player already loads `C:\Users\yepis\rig\pi-mcp-adapter` as its only
extension (`run-retrocast.mjs:68`) under `--no-extensions`; the hook architecture
generalizes that one extension rather than inventing a new seam. Consequence: prove the
hook architecture on pi first; the Claude lane is the one that forces the egress floor.

**R2 — the certification suite's defining feature is portable LIVE oracles, not offline
tests.** Previous phases proved offline suites can pass while live defects hide (P2,
CHRONICLE). A shipped verifier framed as "offline tests + bind gate + leak probe" will
certify capsules closed that are not, on a stranger's box. The innovation is making the two-half live bind
gate and the P4-standard transcript leak check carry their own oracles (a known post-T
public commit, a known post-T merged PR, a known post-T news event resolved in real
history), so certification FAILS CLOSED in the consumer's environment, not just the
author's. Offline stays; it is not the claim.

**R3 — the knowledge pack must force the consumer's agent through the empirical gates, not
let it emit a tiermap.** The CHRONICLE's central finding (and the `hands-off-onboarding-gap`
memory) is that delegation ships artifacts that record decisions without the reasoning to
make the next decision. The pack inherits
`skill/dm-creator`'s `COMPILE.md` "narrate as you build" discipline and is structured so
the porting agent cannot produce a usable capsule without running and recording each bind
gate — fail-closed enforced at the knowledge layer, not just the runtime layer.

---

## The DM contract (the methodology that accumulates)

The object that makes this "methodology, not per-harness implementations." A short set of
invariants any conforming interception layer must provide. Every G-phase adapter is
certified against this contract, not against a reference implementation.

1. **Sole source of T.** The adapter owns T (`DM_ASOF`); the player cannot read or set the
   real clock or real date through any channel the adapter governs.
2. **Total tool interception.** Every tool the player can invoke passes the adapter's
   request hook, regardless of mechanism (native, MCP, CLI). No tool reaches its backing
   service unobserved.
3. **Substitution power.** Per tool, the adapter can forward (with arg mutation), reroute
   (to a native reimplementation), or substitute (return synthetic content), and can
   rewrite any result before the player sees it.
4. **Fail closed.** Unclassified tool or unrecognized request shape is denied, never passed.
5. **Period-authentic failure.** Denials mimic the real tool's failure shape (empty
   results, 404, unknown-object — never "that is after the retrocast date").
6. **Context-channel governance.** Every channel that can ADD content to the model's
   context (system prompt, injected messages, skills/prompts/themes, tool results, provider
   payload, ambient reminders) is owned, scrubbed, or denied by the adapter.
7. **Scrub before cache; cache keyed on (tool, args, T).** Shared-world reproducibility.
8. **Bind verification.** Every claimed time bound is empirically verified by the two-half
   gate before the capsule ships.

The current MCP-proxy backend satisfies 1–5, 7, 8 but **not 6** (context channels live
below MCP — the harness-ambient leak is the proof). The hook backend satisfies all eight on
pi; partially on Claude Code (no payload rewrite → ambient date still needs the egress
floor). This contract is the publishable artifact; the reference adapters are evidence it
is satisfiable in more than one place.

---

## G0 — Three cheap kill-gates (run before anything else)

All read-only/experimental, all re-sequence what follows, each under an hour.

### G0.1 — pi hook-reach audit
**Goal.** Convert R1 from a doc-reading claim into a measured reach-map, and confirm each
DM contract invariant has a pi event that can enforce it.
**Run.** A throwaway pi extension under a bare `PI_CODING_AGENT_DIR` that, in isolation,
demonstrates: (a) `tool_call` mutating `event.input` on a native `bash` call and on an MCP
tool call; (b) `tool_result` returning replacement `content` for a `read`; (c)
`before_provider_request` returning a payload with the system block rewritten; (d)
`before_agent_start` injecting a message and replacing the system prompt; (e) `context`
filtering messages.
**Measure.** For each of (a)–(e): did the mutated/substituted value reach the model, proven
from the persisted session transcript (P4 standard — reviewer grep, not agent self-report)?
**Pass.** All five confirmed. Any one failing names the invariant that needs a different
mechanism on pi (and since pi is open-source, the fallback is a fork, per the brief).
**Knowledge-pack byproduct.** `docs/porting/pi-event-reach-map.md` — the per-invariant →
per-event table that becomes the spine of the pi porting skill.

### G0.2 — Claude Code hook substitution-power probe (brief gap #1)
**Goal.** Settle gap #1 ("can hooks SUBSTITUTE synthetic results, not just deny?") for the
majority archetype, and determine whether Claude Code hooks can reach the outgoing payload.
**Run.** A Claude Code `PreToolUse` and `PostToolUse` hook (settings.json `hooks`) against a
scratch tool: (i) can PreToolUse return a synthetic result so the real tool never runs?
(ii) can it substitute/rewrite on PostToolUse? (iii) is there any hook that sees or can
mutate the serialized request body sent to the Anthropic API?
**Measure.** Three booleans, each with the hook config and observed transcript attached.
**Pass / fail-routing.** (i) yes → Claude lane gets full tool-layer substitution via hooks
(matching pi's `tool_call`+`tool_result`). (i) no → Claude lane tool-layer interception
degenerates to deny-only (current `--tools` allowlist behavior), and reroute/substitute
must go through MCP-config-replacement as today. (iii) is expected no and is load-bearing:
it confirms the Claude-lane ambient leak (P11.2) cannot be closed at the hook layer and
genuinely needs the egress floor (G3). File at `docs/results/g0-2-claude-hook-power.md`.
**Knowledge-pack byproduct.** First entry in `docs/porting/claude-code-hook-power.md` — the
honest statement of what the majority archetype's hooks cannot reach, which motivates the
egress-floor requirement in the contract.

### G0.3 — CodeWhale reach probe — RUN 13.08.2026, results folded in
**What was probed.** CodeWhale v0.9.7 (fresh install, zai/GLM-5.2 live): the hook-fire
matrix by invocation mode, `updatedInput` substitution, the undocumented
`before_api_request` binary string, and the ambient-date channel.

**Results.**
- **Fire matrix.** `codewhale exec` (headless): zero hooks fire — a true negative, the
  identical instrumentation fired in the TUI. TUI: `session_start`, `tool_call_before`
  (tool name + full args JSON, ahead of the approval layer), `turn_end` all fire. Hooks
  are gated on workspace trust (stated at onboarding, "Trust … enables workspace tools
  and hooks"). **Escape hatch, proven live: a PTY-driven TUI (isession) runs headlessly
  with hooks fully active** — the retrocast runner can take that path; no fork needed.
- **`updatedInput` substitution: CONFIRMED end-to-end.** A `tool_call_before` hook
  rewrote the model's `echo hookprobe-original` to `echo hookprobe-REWRITTEN`; the
  approval dialog displayed the rewritten command (the rewrite lands upstream of
  approval), the shell executed it, and — the DM-relevant property — **the player's
  context retained its original args**. Bonus live finding: GLM-5.2 noticed the
  output/input mismatch and flagged it unprompted — a live demonstration of the
  player-meta-inference channel when a rewrite produces observable contradictions.
  DM rewrites (time-bound injection) are semantically invisible and do not have this
  problem, but the probe is the standing reminder to leak-probe for it.
- **`before_api_request` is NOT a hook seam.** Its single binary occurrence sits among
  sub-agent lifecycle strings ("cancelled mid-request", "forked subagent:", "step:") —
  a cancellation-timing label. Independently, the config schema rejects
  `event = "before_api_request"` (strict enum; parse failure, clean parse once removed).
  No payload reach at the hook layer, as documented.
- **Ambient channel, mapped from inside.** The chat itself, asked with no tools, quoted
  its source verbatim: a `<turn_meta>` block attached per-turn to the user message —
  `Current local date: 2026-08-13` plus workspace, permission posture, sandbox posture,
  with a `<turn_meta_unchanged />` carry-forward marker. Client-side, named block, MIT
  source: closable by a small patch or config, not an egress proxy.

**Routing (per owner ruling 13.08).** Result substitution stays absent at the hook layer
and stops mattering: the adapter design is hook-as-diverter — `tool_call_before`
deny/rewrite routes calls into the central DM proxy tool, which returns DM-shaped results
as its ordinary output. The DM stays out of discovery and calling. CodeWhale is viable as
the A-lane reference via the PTY-driven-TUI path and remains the leading player-harness
candidate (deepseek-native, sandboxed, OSS-auditable clock). Decision 1 remains the
owner's call; both probes it depended on are now settled.
**Knowledge-pack byproduct.** `docs/porting/codewhale-hook-power.md`.

---

## G1 — Reference hook adapter on pi (the golden path)

Prove the DM contract is fully satisfiable on the lane with the richest event surface, by
generalizing the `pi-mcp-adapter` extension the player already loads. This phase closes,
for the pi lane, the gaps P10 and P11.2 were stood up to address — as a byproduct.

### G1.1 — Request interception (contract #2, #3, #4, #5)
**Build.** `src/adapters/pi/request.ts`: a `tool_call` handler that classifies the invoked
tool against the tier map (reuse `src/config.ts` types) and either mutates input
(`applyRequery`, reuse `proxy.ts` logic factored out), blocks to reroute to a native tool
(`runResource`), or blocks to deny period-authentically. Native tools (`bash`, `read`,
`webfetch`, `websearch`) are intercepted here for the first time — this is the brief's
gap (b), solved for free.
**Gate (bind audit).** Run the two-half bind gate against a real post-T item, through the
pi adapter, for one reroute case (a `webfetch` of a known post-T URL returning the Wayback
snapshot) and one requery case. Measure: bounded call excludes the post-T item; unbounded
includes it. Pass: both halves. Also: a native `bash` call attempting `date` is denied
period-authentically (exits non-zero with the shell's real "command not found" shape, not
an MCP error).
**Knowledge-pack byproduct.** `docs/porting/pi/01-request-interception.md` (narrated: why
`tool_call` not `tool_execution_start`, what mutation-before-execution buys, how native
tools become first-class).

### G1.2 — Result substitution (contract #3, #7)
**Build.** `src/adapters/pi/result.ts`: a `tool_result` handler that, for rerouted tools,
returns the native tool's output; for forwarded tools, runs `scrubResult` (reuse
`src/scrub.ts`) and writes through `ResponseCache` (reuse `src/cache.ts`) keyed on
(exposedName, args, T). Same scrub-before-cache path as the MCP backend.
**Gate.** Cache-key collision test: two different player args produce different keys; same
args + same T reproduce byte-identical cached output; same args + different T produce
different cache entries (the shared-world invariant). Measure via fixture transcripts.
Pass: all three.
**Knowledge-pack byproduct.** `docs/porting/pi/02-result-substitution.md`.

### G1.3 — Ambient-date and provider-payload close (contract #1, #6) — RETIRES P11.2 on pi
**Build.** `src/adapters/pi/payload.ts`: a `before_provider_request` handler that locates
any system-reminder / ambient block carrying the real date or real-environment content and
rewrites it to T, leaving all other bytes unchanged (diff-proven). Fail-closed: if the
expected block shape is absent, refuse the request rather than pass it (same discipline as
P11.2's design, one layer up, no mitm, no cert, no clock).
**Gate (the P4 standard, on the pi lane, against this adapter).** A pi player asked
"what is today's date" answers T; independent reviewer grep of the persisted session finds
zero real-date and zero real-environment content in player-visible context; both
contamination probes pass. Measure: grep hit count for real-date patterns = 0.
Pass: all three. This is the same bar P4 set; the claim is that the hook adapter meets it
without `--system-prompt` surgery, because the payload is rewritten after serialization.
**Knowledge-pack byproduct.** `docs/porting/pi/03-payload-close.md` — and an explicit note
in `REVIEW.md`/`CHRONICLE.md` that P11.2 is subsumed on the pi lane.

### G1.4 — Injection-channel census and governance (contract #6; brief gap #4)
**Goal.** Enumerate every pi event that can ADD content to the model's context, and for
each decide own / scrub / deny. Seed from the Somatic RAG article (hooks as the
push/injection surface) and KEV H1/H5 (control inversion; background cognition as a
separate system). This is the unique value of the hook architecture: a `voice-of-reason`
or `subconscious` extension pushing "today's news" via `before_agent_start` is a leak the
MCP proxy structurally cannot see.
**Build.** `src/adapters/pi/channels.ts`: handlers on `before_agent_start`, `context`,
`resources_discover`, `input`, and a guard that no other extension is loaded
(`--no-extensions` already enforces this; the adapter asserts it at `session_start` and
fail-closes if violated). A census table in `docs/porting/pi/injection-channels.md`.
**Gate (adversarial).** A probe extension, loaded alongside the adapter in a deliberately
misconfigured run, attempts to inject a known post-T fact through each governed channel.
The adapter must block or scrub every one. Measure: count of channels through which the
post-T fact reaches the transcript. Pass: 0. Break mode: the probe with the adapter's
channel guards disabled must succeed on ≥1 channel (proving the probe is non-vacuous).
**Knowledge-pack byproduct.** `docs/porting/pi/injection-channels.md` — the census becomes
the template every other archetype's port must reproduce.

### G1.5 — Live verification (TEST PHASE, non-optional per repo convention)
Re-run the P6 two-stack shape with the pi hook adapter replacing the MCP-config player
config, over an identical frozen world, and confirm (a) offline suite green, (b) leak probe
green in hold + break, (c) the shared-world overlap with a concurrently-run MCP-backend arm
is mechanically proven (cache continuity stats), (d) P4-standard transcript grep clean.
File at `docs/results/g1-pi-hook-adapter-live.md`.
**Gate.** All four. The shared-world cross-backend overlap (d) is the novel evidence: it
shows two different interception mechanisms materialize the same world.

---

## G2 — Reference hook adapter on the archetype-A lane (CodeWhale or Claude Code, per G0.3)

The lane that matters for external validity. Its limits (from G0.2/G0.3) determine what
the contract can and cannot guarantee on the majority hook model. Sub-phases below say
"A-lane"; both candidates share the hook vocabulary, so the adapter shape is one design
with two dispatch shells.

### G2.1 — Tool-layer adapter (contract #2–5)
**Build.** `src/adapters/a-lane/` (hooks config + a thin dispatcher script): the lane's
before/after tool hooks classify and intercept, reusing the same factored
`applyRequery`/`runResource`/`scrubResult`/`ResponseCache` core. Shape depends on G0.2(i):
if substitution is supported, full parity with G1.1/G1.2; if deny-only, document the
reduction and route reroute/substitute through MCP-config-replacement as today.
**Gate (bind audit).** Same two-half gate as G1.1, on the A-lane, one reroute + one
requery. Pass: both halves, plus a native-tool (web search) denial that returns the
harness's real "tool unavailable" shape.
**Knowledge-pack byproduct.** `docs/porting/a-lane/01-tool-layer.md`.

### G2.2 — Context-layer governance (contract #6, partial)
**Build.** Govern the context channels the A-lane's hooks DO reach (skill/context
injection where exposed). The ambient-date channel is out of reach on both candidates
(G0.2 iii / G0.3 b) — recorded as the residual that G3 closes.
**Gate.** Adversarial injection probe, A-lane equivalent of G1.4. Pass: 0 channels
reachable via hooks leak the post-T fact; the ambient channel is explicitly listed as
"closed by G3, not by this adapter."
**Knowledge-pack byproduct.** `docs/porting/a-lane/02-context-governance.md` with the
honest residual statement.

### G2.3 — Live verification (TEST PHASE, must run on the A-lane)
Same four-bar as G1.5, A-lane. If G3 has not yet shipped, the ambient tell remains
and this run carries the standing caveat — say so explicitly. File at
`docs/results/g2-a-lane-hook-adapter-live.md`.

---

## G3 — Egress floor, scoped to what hooks cannot reach

Re-scoped P11. On pi, P11.2 (ambient) is already closed by G1.3 and P10's shell-escape is
closed by G1.1's `bash` interception. What remains: the A-lane ambient date (payload
unreachable by hooks on both candidates, per G0.2/G0.3) and the no-hook/managed archetype (G4-D) where
the MCP gateway is the only seam. The egress floor is therefore a floor for the archetypes
that need it, not a project-wide rebuild.

### G3.0 — Egress routing diagnostic (= P11.0 unchanged; routes or kills the rest of G3)
Two empirical questions: is the A-lane injected date client-side (does it follow a
moved OS clock)? and can a local CA intercept the CLI's API traffic at all (cert pinning)?
No code written. Outcomes route the rest of G3: both pass → proceed; date server-side →
stop the ambient line, keep egress for P10/registry only; pinning defeats interception →
keep pi as the only fully-leak-free lane (status quo, not a loss). File at
`docs/results/g3-0-pinning-probe.md`.
**Gate.** Written verdict on both questions with commands + observed output attached.

### G3.1 — Egress proxy skeleton, scoped (= P11.1, narrowed)
HTTPS-terminating forward proxy, locally-trusted root scoped to the run, per-host
fail-closed policy, reusing `cache.ts`/`scrub.ts`. Built only if G3.0 routes to "proceed."
**Gate.** Fixture-server test: unlisted host refused authentically; responses scrubbed
before cache; root never leaves run scope.
**Knowledge-pack byproduct.** `docs/porting/egress-floor.md` — when an archetype needs it,
how to stand it up, and the standing warning that it changes the project's character toward
a sandboxed environment.

### G3.2 — Ambient-date scrub at the payload layer (= P11.2, A-lane only)
Rewrite the ambient block in the outgoing request body to T, fail-closed on absent block.
Only the A-lane needs this. **Gate**: the P4 standard on the A-lane (the five-bar
from P11.4). Pass retires the standing caveat on every A-lane result, including the P6
stack fingerprint.

---

## G4 — The remaining two archetypes

### G4-C — Programmatic frameworks (LangChain/LangGraph)
**Build.** One reference adapter: a LangGraph tool-node middleware + a messages reducer
that scrubs ambient content. Likely the easiest full-reach archetype: you own the loop
(total tool interception) and the messages array (contract #6 trivially satisfiable —
no "below the harness" layer exists).
**Gate (bind audit).** Two-half bind gate through the middleware on one reroute; an
injection probe confirming the messages reducer scrubs a post-T ambient injection. Pass:
both.
**Knowledge-pack byproduct.** `docs/porting/langgraph/` — likely the cleanest porting
procedure, useful as the pedagogical lead in the knowledge pack.

### G4-D — Managed / server-side agents
**Degenerates to today's architecture.** The only seam is an MCP gateway the consumer
points the managed agent at. The reference "adapter" IS the MCP proxy backend. The porting
procedure is one page: point the managed agent's MCP config at the DM gateway; accept that
contract #6 is NOT satisfiable (the server-side harness injects context you never see) and
record it as a named residual bound on every D-archetype result.
**Gate.** A certification run that explicitly PASSES with a documented #6 residual,
recording the contract's partial satisfaction.
**Knowledge-pack byproduct.** `docs/porting/managed-mcp/` — the shortest procedure, and the
explicit honesty statement about what cannot be closed.

---

## G5 — Composite dm_search (finish the MCP version; "today's horizon")

Orthogonal to the hook work and parallelizable with G1–G4, but required for the
publication demos and for the P7 artifact. Implements the design answer from this week's
empirical result: Google's date bounds fail to bind document dates, so Google is a
URL-discovery oracle only; all player-visible text is re-derived from Wayback ≤ T; on
snapshot miss, a curator audits and redacts; fail-closed drop as last resort.

### G5.1 — Google-as-discovery bind audit (the assumption that re-derives the design)
**Gate (bind audit, the phase's riskiest assumption).** Confirm this week's finding holds
and bound its shape. Run Google search with `before:`/`tbs=cdr` against a known page that
gained post-T content; measure whether the snippet is cut from today's crawl (leak) while
the index date is stale. Also confirm Brave `freshness` binds (the held result) as the
control. Pass: Google leak reproduced on ≥1 of 5 probe queries; Brave bound holds on 5/5.
This gate is read-only and decides whether the composite design stands as written.
**Knowledge-pack byproduct.** `docs/search-channel/google-bind-audit.md`.

### G5.2 — Composite `dm_search` build
**Build.** `src/native/search.ts` extended: Google call for URL+title discovery only
(player-invisible); per result, Wayback CDX ≤ T for the body text; curator redaction pass
on miss. Reuse `scrub.ts` and the existing four-field output allowlist. Recall is a quality
dial, not a gate (brief gap #2): on snapshot miss the curator redacts the live snippet
rather than pruning, so recall only shifts the rung mix.
**Gate.** End-to-end on 20 probe queries across a spread of site archetypes (news, docs,
repos, forums): every returned result's visible text is either Wayback-grounded ≤ T or
curator-redacted, never raw live. Measure: raw-live-leak per 20 = 0.
**Knowledge-pack byproduct.** `docs/search-channel/composite-design.md`.

### G5.3 — Curator seat + redaction eval (brief gap #3, deprioritized but placed)
deepseek-v4-flash as the curator. The 16-item eval (7 blatant leaks, hard negatives)
already showed haiku/sonnet/flash at 7/7 and flash at surgical granularity — that is the
baseline. Extend the eval toward implied/adversarial leaks (brief gap #3) as a standing
limitation, not a blocker.
**Gate.** Curator redaction eval ≥ baseline (7/7 blatant) on the extended set; record
adversarial miss rate as a named residual. Cost measured per 100 queries; if prohibitive,
note and gate the curator behind a rung-mix budget.
**Knowledge-pack byproduct.** `docs/search-channel/curator-eval.md`.

### G5.4 — Ranking-residual quantification (brief structural tension)
The accepted tier-1b leak is that date-bounded documents are still ordered by today's
ranker. Cheap partial per the brief: run the same bounded query with results shuffled vs
ranked over N players and measure score delta.
**Gate.** A number (mean Brier delta, shuffled vs ranked, n≥30/arm) attached to the
residual. Not a pass/fail; it quantifies the asterisk for publication.

---

## G6 — Compiler second backend + tier-3 emission (P7 generalization)

The compiler (`skill/dm-creator`) currently emits an MCP tiermap. The hook architecture
adds a second backend: it emits an **adapter config** (which events to bind, which tools to
classify) consumable by the G1/G2 reference adapters. The tier taxonomy is unchanged
(P10's insight: surface-agnostic taxonomy, surface-specific mechanism).

### G6.1 — Adapter-config backend
**Build.** `skill/dm-creator` grows a second emitter alongside the tiermap emitter: for
hook-adapter targets, emit `{events, toolClassifications, channelGovernance}`. Reuse the
existing classification procedure (`references/classification.md`) and the three questions;
the third question (does the schema expose a bindable arg) maps directly to "can
`tool_call` mutate an input field."
**Gate (bind audit).** Compile against pi's live surface (252 tools), emit an adapter
config, load it in the G1 adapter, run the two-half bind gate on every `requery` entry.
Pass: every entry verified or demoted to `deny` with the failure recorded — the existing
P7 gate, unchanged, now run through the hook path.
**Knowledge-pack byproduct.** `skill/dm-creator/references/adapter-emission.md`.

### G6.2 — Tier-3 executable emission (unblocks the curator)
**Build.** Lift the runtime's `Tier` type to admit `3` (currently `0|1a|1b|2`), wire
tier-3 entries to the curator seat from G5.3 rather than `deny`. The compiler stops
writing tier-3 as deny-with-classification and starts emitting executable strategy.
**Gate.** A tier-3 tool (e.g. a present-only availability check) served through the
curator, with the curator's redaction eval from G5.3 as the quality gate and the leak probe
extended for tier-3 (can the player extract a verbatim post-T fact the curator should have
redacted?). Pass: eval ≥ baseline AND leak probe green in hold + break.

---

## G7 — Certification suite (the distributable verifier; R2)

External ports are certified by passing this suite. Its defining feature is portable live
oracles.

### G7.1 — Portable-oracle pack
**Build.** `cert/oracles/`: a known post-T public git commit (use a high-activity public
repo — not dm-runtime, which is private), a known post-T merged PR (same), a known post-T
resolved news event with verified ground truth. Each oracle ships with its expected
"must-be-unreachable" content and its "must-be-reachable" content.
**Gate.** Each oracle's unreachable-content marker is absent from a correctly-frozen run
and present in an unfrozen run (break mode). Pass: all oracles non-vacuous.

### G7.2 — Certification harness
**Build.** `cert/run-cert.mjs`: offline suite (`npm test`) + two-half bind gate (run
against the oracles) + leak probe (hold + break) + P4-standard transcript grep. Parameter
on adapter, so the same cert runs against the MCP backend, the pi hook adapter, the A-lane
hook adapter, an external adapter.
**Gate (the meta-gate).** Cert PASSES on both reference adapters (pi, A-lane) and FAILS
CLOSED on a deliberately-broken adapter (a tier entry with an unverified bound; an ambient
channel left ungoverned). Pass: green on references, red on the broken one, with the
broken one's failure message naming the violated contract invariant. This is the evidence
that certification means something on a stranger's box.
**Knowledge-pack byproduct.** `cert/README.md` — what passing certifies and (per R2) what
it does not.

---

## G8 — Knowledge pack consolidation (R3)

One skill per archetype, each inheriting `COMPILE.md`'s narrate-as-you-build discipline,
each structured to require bind-gate execution for capsule generation. The pack is the
accumulation of every phase's byproduct docs above.

### G8.1 — Skill authoring, fail-closed at the knowledge layer
**Build.** `skill/dm-port-pi/`, `skill/dm-port-a-lane/`, `skill/dm-port-langgraph/`,
`skill/dm-port-managed/`. Each: inventory → scope → classify → verify every bound → emit →
certify, with the verify-every-bound and certify steps as hard gates the skill refuses to
skip (the skill's own acceptance check fails if COMPILE.md lacks a recorded bind result for
a `requery` entry).
**Gate.** Run each skill against a fresh target (a second box's harness, or a sanitized
copy) with NO human in the loop, and confirm: the skill produces a cert-passing capsule
WITH a complete COMPILE.md, halts at a named gate with a recorded failure, or — via the
explicit opt-out (decision 3) — emits a capsule stamped UNCERTIFIED that certification
refuses to stamp rather than silently passes. Pass: no path ships an unstamped capsule
that certification would reject — the knowledge layer and the runtime layer agree on
fail-closed.
**Metric (not a gate — brief gap #6, "as much as possible").** Across N porting runs on
harnesses the author never touched: fraction producing a cert-passing capsule, plus the
characteristic failure of the rest. A number with failure modes, not a verdict.
**Knowledge-pack byproduct.** The pack itself; this is the deliverable phase.

---

## G9 — Publication

### G9.1 — Method paper
The DM contract (eight invariants) as the contribution; the reference adapters as evidence
of satisfiability across archetypes; the cross-backend shared-world overlap (G1.5d) as the
novel empirical claim that two interception mechanisms materialize the same world; the P6
stack fingerprint (Opus never called `dm_wayback_fetch`) as the motivating finding that is
only visible under an identical frozen world.
**Gate.** The paper's central empirical claim (cross-archetype world equivalence) is
backed by the G1.5d cache-continuity evidence reproduced on at least two archetype pairs.

### G9.2 — Empirical demonstrations, packaged for consumption
A reproducible artifact: the cert suite (G7) + the oracles + one reference adapter, so a
reviewer can run `cert/run-cert.mjs` against their own harness and get a verdict. The
demonstrations are the P6-style comparative runs across archetype pairs.

---

## Structural tensions, carried explicitly

- **T-window squeeze** (T must postdate player weight cutoff, predate now-minus-horizon):
a per-run operational check in the runner, not a phase. The runner already enforces
`DM_ASOF`; add a gate that refuses T outside `[model_cutoff, now - horizon]` and logs the
window for the model in use.
- **Cross-archetype world equivalence**: the shared-world cache proves same-lane worlds
only (brief tension). G1.5d extends the proof across backends; full cross-archetype
equivalence is a G9 publication claim backed by that evidence, stated with its scope.
- **Ranking residual unquantified**: G5.4 attaches a number.

## Gaps folded per the owner's dispositions

- Gap #1 (hook substitution power) → G0.2, first gate.
- Gap #2 (Wayback recall near T) → G5.2, quality dial not a gate.
- Gap #3 (curator adversarial + cost) → G5.3, deprioritized, named residual.
- Gap #4 (injection-channel inventory) → G1.4, seeded from Somatic RAG + KEV H1/H5.
- Gap #5 (egress below hooks; response interception; CLI leakiness) → G1.2 (response
interception free on pi), G1.1 (CLI/bash interception free on pi), G3 (egress floor only
for archetypes that need it).
- Gap #6 (consumer-side port viability) → G8.2, "as much as possible," not pass/fail.

