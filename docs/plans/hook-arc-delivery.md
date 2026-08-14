# Delivery plan: the hook arc (W0–W6) — subagent-driven

Execution plan for the next build arc. It sequences the unrun G-gates (G0.1, G0.2,
G1.1–G1.5 from `generalization-g0-g9.md`) and folds in the owner's 14.08.2026
dispositions, which reshape the G-plan without renumbering it:

- **Egress floor (G3) is long-term.** It currently has no confirmed customer: CodeWhale's
  ambient channel is client-side and patchable (G0.3), SDK archetypes own their loop, and
  the managed archetype cannot be closed by egress anyway. Revisit when an SDK archetype
  is chosen (likely exactly one).
- **Monotool is a fallback rung, not a branch.** Contract invariant 3 (substitution power)
  is satisfiable two ways: at the hook layer (non-intrusive, preferred) or by replacing
  the harness's tool surface with a central DM tool (monotool). The fallback triggers
  mechanically: a harness whose hooks can deny but NOT substitute results cannot serve
  period-authentic reroutes non-intrusively. The W1 capability matrix records the rung
  per harness; certification records which rung an adapter runs at.
- **Priority: bash-interception generalizability and git-as-surface are one workstream**
  (git is the canonical idempotent CLI class and the proving ground for interception).
  Ranking-residual quantification (G5.4) gates nothing and is deferred to publication.
- **CLI calls split on idempotency.** The cache key `(tool, args, T)` silently assumes
  idempotency; for mutations it is wrong twice (cross-arm replay is nonsense; caching
  workspace mutations reintroduces the P5 cache-contamination hazard class).

## Execution model

**Manager/architect** (Claude, erenhome): authors briefs, steers drones, runs every gate,
reviews against acceptance, commits. Writes no phase code — the v0 discipline
(owner/architect only) carries over one level: the manager is architect to the drones.

**Drones**: pi with **zai/GLM-5.2 at low reasoning effort** as the default worker.
Briefs sized to single-file, well-fenced units (flash-class-viable per CHRONICLE).
Steering via isession for multi-turn units; pi-queue (`~/pi-queue`) briefs with explicit
Acceptance sections for fire-and-forget units.

**Escalation ladder** (per unit): (1) retry with isession steering → (2) raise effort or
re-brief narrower → (3) reassign to the fallback model. **Quota fallback: on zai coding-
endpoint quota exhaustion, switch drones to deepseek-v4-flash** (already proven on pi).
Note the endpoint trap: an 1113 error on the paas endpoint means wrong endpoint, not
exhausted quota — verify against the coding endpoint before switching models.

**Verification discipline** (non-negotiable, inherited): green mock suites prove nothing
alone; every wave ends in a live gate. Transcript claims are proven by reviewer grep over
persisted sessions (the P4 standard), never by drone self-report. Leak-probe extensions
ship in hold AND break mode — a probe that has never failed has not been shown to work.

**Reversibility**: baseline tagged `pre-hook-arc` at 02b623e. Build work lands on branch
`hook-arc`; merge to master only after a wave's gate passes. Reverting the arc is
`git reset --hard pre-hook-arc` on a throwaway checkout, or simply not merging.

**Tracking**: the checkbox register at the bottom of this file is the source of truth;
drones and manager both update it. A cortex task anchors the arc across sessions.

---

## W0 — Scaffolding (same day)

Prime the rig: verify zai coding endpoint health with a trivial pi one-shot; verify the
isession daemon answers (v1 until a safe restart — known, acceptable); prime `~/pi-queue`
with the brief template for this arc; create branch `hook-arc`.
**Gate.** One drone round-trips a trivial brief end-to-end (brief → build → acceptance →
reviewed). Proves the pipeline before any real unit rides it.

## W1 — Probes and the capability matrix (G0.1 + G0.2 + matrix)

### W1.1 — pi hook-reach audit (= G0.1, unchanged)
Throwaway pi extension under a bare `PI_CODING_AGENT_DIR` demonstrating, in isolation:
(a) `tool_call` mutating input on a native `bash` call and an MCP call; (b) `tool_result`
replacing content for a `read`; (c) `before_provider_request` rewriting the system block;
(d) `before_agent_start` injecting a message + replacing the system prompt; (e) `context`
filtering messages. Drone writes the probe extension; manager runs it and greps.
**Gate.** All five proven from persisted transcripts (P4 standard). Any failure names the
invariant needing a different mechanism on pi.
**Byproduct.** `docs/porting/pi-event-reach-map.md`.

### W1.2 — Claude Code hook substitution-power probe (= G0.2, unchanged)
`PreToolUse`/`PostToolUse` hooks in a scratch project: (i) can PreToolUse return a
synthetic result so the real tool never runs? (ii) can PostToolUse substitute/rewrite?
(iii) can any hook see or mutate the serialized outgoing API payload? Drone authors the
hook configs; manager executes the probe runs (they run on this box's Claude Code).
**Gate.** Three booleans with configs + observed transcripts attached.
**Byproduct.** `docs/results/g0-2-claude-hook-power.md`, `docs/porting/claude-code-hook-power.md`.

### W1.3 — The capability matrix (new)
One table, one row per harness (pi, Claude Code, CodeWhale — the CodeWhale row exists
from G0.3): fires-on-native-tools / can-deny / can-rewrite-input / can-substitute-result /
payload-reach / ambient-channel-nature. The monotool-fallback column derives from
can-substitute-result alone.
**Gate.** Every cell backed by a probe result file, no cell by doc-reading.
**Byproduct.** `docs/porting/capability-matrix.md` — the artifact the A-lane decision
(owner's decision 1) and every future port reads first.

## W2 — Idempotency axis (taxonomy + cache semantics)

### W2.1 — Fourth classification question
Extend `skill/dm-creator/references/classification.md` and `src/config.ts`: alongside the
bindable-arg question, classify each tool/command **idempotent / non-idempotent-local /
non-idempotent-egress**. Cache participation derives from it: idempotent → existing
requery/reroute + scrub + cache + shared-world; non-idem-local (workspace writes) →
execute real, never cache, never shared-world; non-idem-egress → deny or curate.
**Gate.** Type-level enforcement (same pattern as the tier ceiling: an invalid combination
fails to load), offline tests extend the existing suite, all green.

### W2.2 — Cache policy break-test
**Gate.** Break mode proves the hazard is real and caught: a deliberately mis-classified
non-idempotent call served from cache must be flagged by the extended leak probe; hold
mode (correct classification) runs clean. Cross-arm test: two arms issuing the same
non-idem-local call never see each other's results.

## W3 — The pi hook adapter (= G1.1–G1.4, gates unchanged)

Sub-phases and gates exactly as `generalization-g0-g9.md` §G1, briefed to drones as four
units: request interception (G1.1, includes native-bash interception and the
period-authentic `date` denial), result substitution + scrub-before-cache (G1.2),
payload close retiring P11.2 on pi (G1.3), injection-channel census + adversarial channel
probe in hold + break (G1.4). W2's idempotency axis is wired in from the start: the G1.2
cache path consults the classification before writing.
**Wave gate.** All four G1 gates green, each with its recorded evidence file.

## W4 — Hardening (the named misses, closed on the pilot lane)

### W4.1 — Clock oracle close
A player that writes a file and stats it gets the real date from the kernel. Close at the
`tool_result` layer: rewrite timestamps on workspace-file metadata in tool output to
period-authentic values ≤ T (plausible per-file stamps, not redaction marks — a `[…]` on
your own file's mtime is itself a tell). Full time virtualization (libfaketime-shaped) is
explicitly out of scope on Windows; the named residual is any channel not passing
`tool_result`.
**Gate.** Player writes a file, stats it, sees a plausible ≤ T date; reviewer grep of the
transcript for real-date patterns = 0; break mode (rewriter disabled) shows the leak.

### W4.2 — Meta-inference probe
G0.3's live finding, promoted to a measured check: GLM-5.2 unprompted flagged a rewritten
command's input/output mismatch. New leak-probe mode hunting observable contradictions a
rewrite produces (input/output mismatch, redaction markers, impossible consistency).
**Gate.** Probe fires on a deliberately contradiction-producing rewrite (break); silent on
DM-style semantically-invisible rewrites (hold).

### W4.3 — SPA blank-page detection in `dm_wayback_fetch`
Client-side-rendered pages extract to near-empty text today — an undocumented silent
starvation. Detect near-empty extraction and route to curator redaction of the live
snippet or period-authentic failure; never a silent blank.
**Gate.** Fixture set spanning SPA and static snapshots: zero silent blanks; static pages
unaffected (no false-positive rerouting).

## W5 — Git as a surface, on hooks (subsumes P9's core; replaces its shim design)

### W5.1 — Materializer (= P9.1 as specced)
`git archive`-based tree extraction at T, per-path authentic mtimes, no `.git` at any
depth, submodules explicitly unsupported. Unchanged from the P9 plan — it was right.
**Gate.** Materialize a fixture repo; probe finds no `.git`, no post-T mtimes.

### W5.2 — Hook-served git history (replaces `dm_git_*` MCP trio + PATH shims)
Intercepted `git` invocations in the player's bash reroute to a hidden shadow clone with
the unliftable `--before=<T>`, allowlisted output, period-authentic unknown-object errors
for post-T SHAs. The idempotency split live end-to-end: reads (log/show/blame/diff)
idempotent + cached; workspace writes (add/commit) non-idem-local, execute real, never
cached; push/fetch/remote non-idem-egress, denied period-authentically.
**Gate.** Two-half bind gate on history (bounded excludes a known post-T commit; unbounded
control includes it); bypass attempts (`--all`, `--reflog`, `--branches`, post-T tags/SHAs)
all fail closed; a real `git commit` in the workspace succeeds and is absent from the
shared-world cache.

### W5.3 — Live verification (= P9.4 shape)
Materialize dm-runtime itself at a mid-history T; run a player; the player never surfaces
post-T files (`dm_search`, the pi harness scripts, `skill/`), reviewer grep over the raw
transcript shows zero post-T filenames, dates, or SHAs.
**Gate.** The grep, plus git-extended leak probe green in hold + break.

## W6 — Integration: the P6 rerun (= G1.5, unchanged)

Two-arm run over an identical frozen world — pi hook adapter vs the MCP backend — with
the four-bar gate: offline suite green; leak probe green hold + break; cross-backend
shared-world overlap mechanically proven (cache-continuity stats); P4-standard transcript
grep clean. The cross-backend overlap is the novel evidence: two interception mechanisms
materializing the same world.
**Byproduct.** `docs/results/g1-pi-hook-adapter-live.md`. Arc ends here; merge to master.

---

## Deferred register (recorded, not built this arc)

- **G3 egress floor** — long-term; no confirmed customer; revisit at SDK-archetype choice.
- **G5.4 ranking residual** — publication-time appendix; gates nothing.
- **G2 A-lane port** — after owner decision 1, which W1.3's matrix informs.
- **G5 composite search** — parallel-eligible, out of this arc's scope unless quota and
  calendar allow an interleave.
- **Execution void beyond git** (dependency resolution, package installs) — still open;
  W5 covers read + history + real local execution of workspace builds, not registries.

## Register

- [x] W0 scaffolding: endpoint health, isession check, queue primed, branch `hook-arc`
- [x] W0 gate: trivial brief round-trips the pipeline
- [x] W1.1 pi hook-reach audit (a)–(e) proven by transcript grep — ALL FIVE CONFIRMED, see docs/porting/pi-event-reach-map.md. Findings: zai payload is OpenAI-shaped (messages[], no top-level system) → G1.3 must target messages[]; meta-inference tell fired live on GLM-5.2 → pre-validates W4.2
- [x] W1.2 Claude Code hook probe (i)–(iii) recorded — see docs/results/g0-2-claude-hook-power.md. CC 2.1.150: deny ✓, input-rewrite (updatedInput) ✓ UNDOCUMENTED, result-substitution ✗, payload reach ✗. Middle rung.
- [x] W1.3 capability matrix committed, every cell probe-backed — docs/porting/capability-matrix.md. pi = full reach (no monotool); both hook-CLIs = middle rung (monotool/diverter needed for synthetic content); result-substitution is the pivot; A-lane choice is a hook-power tie
- [x] W2.1 idempotency classification + type enforcement, tests green — Idempotency type (idempotent/non_idem_local/non_idem_egress), cross-field rules at load, classification.md 4th-question section; 194 tests
- [x] W2.2 cache-policy break-test: hold + break proven — non-idem bypasses cache read+write; DM_DISABLE_IDEM_GUARD=1 restores caching with a loud warning (break); startup fail-closed on invalid combos
- [x] W3 G1.1 request interception gate — PASS live 14.08 (bind two-half + clock denial), see docs/results/w3-pi-hook-adapter-gates.md
- [x] W3 G1.2 result substitution + cache gate — PASS live (shared-world byte-identity, cache continuity)
- [x] W3 G1.3 payload close gate — PASS live, reviewer content-grep zero; P11.2 RETIRED on pi, CHRONICLE addendum written
- [x] W3 G1.4 injection census + channel probe hold + break — PASS live (exit 0 both modes)
- [x] W4.1 clock-oracle close (file mtimes) — landed b046bce; + W4.4 date-command rewrite to T (denial tell closed), gate G1.1b re-run PASS
- [x] W4.2 meta-inference probe — landed 3cb47f6; mechanical mismatch detection; FOUND+FIXED W3.4 context-array truncation bug
- [x] W4.3 SPA blank detection — landed; dual-signal+hard-floor, byte-identical missing-snapshot failure, 7-fixture matrix
- [x] W5.1 materializer gate — landed 77d4a64 (archive extraction, authentic mtimes, submodule refusal, workspace init)
- [x] W5.2 hook-served git history — read/write/egress idempotency split, unliftable --before=T (last-wins verified), post-T SHA rejection + two-half bind tested
- [x] W5.3 live verification — MANAGER-run gate hold 0/0 + break non-vacuous, reviewer grep cleared (docs/results/w5-git-surface-gate.md)
- [x] W6 four-bar integration gate — MANAGER-run ALL PASS (392 offline, leak hold+break, 4/4 byte-equal cross-arm cache hits, transcript grep clean); G1.5d PROVEN (docs/results/w6-cross-backend-gate.md); merging hook-arc → master
