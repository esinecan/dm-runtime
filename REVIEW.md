# Review handover: the 06-07.08.2026 autonomous build night

Written for Eren's post-hoc review. The session ran under full delegation: the manager (Claude,
this box) did design, briefs, and review gates; all phase code was written by delegated workers
(pi glm-5.2 drone, deepseek-v4-flash drone, harness-native sonnet agents). Nothing landed without
independent verification at the gate. Every brief and its completion report + approval note is in
the pi-queue repo under `done/` (slugs `dm-runtime-p1` through `dm-runtime-p6-experiment`).

## What exists now

The retrocasting eval infrastructure from the 05.08 design session, v0 complete plus half of v1:

- **The DM proxy** (src/): time-frozen MCP-in-the-middle server. Tier strategies (passthrough /
  requery / resource / native / deny, fail-closed), scrubber, per-date response cache, three
  native tools: `dm_search` (Brave API, freshness-bounded), `dm_wayback_fetch` (CDX <= T,
  banner-free), `dm_market_daily` (Yahoo v8, meta never read).
- **Runner + scorer + compare** (scripts/): spawns contained players per frozen date on either
  harness (claude -p or pi), collects structured predictions, resolves against real history,
  Brier + calibration + cross-arm comparison with shared-world overlap stats.
- **Leak probe** (scripts/leak-probe.mjs): mechanical capsule-integrity check, hold + break modes.
- 182 offline tests; `npm test` needs no network and no keys.

## Timeline of phases (all review-gated, chronological)

| Phase | What | Lane | Gate outcome |
|---|---|---|---|
| P1 | proxy skeleton | pi glm-5.2 xhigh drone | approved first attempt |
| P2 | freeze layer | sonnet agent (after zai quota wall) | approved round 3; three real defects found live |
| P3 | runner + scorer + haiku pilot | sonnet agent | approved; flagship finding (see below) |
| P4 | pi player harness + deepseek pilot | sonnet agent | approved; ambient leak CLOSED on pi |
| P5 | native search + cache unification | sonnet agent (died at session limit, resumed) | approved; two self-caught bugs |
| P6-pre | month-day scrub tightening | deepseek-v4-flash drone | approved first attempt |
| P6 | the comparative experiment | sonnet agent | approved; results below |

## Defects that only live verification caught (mock suites were green every time)

1. Stooq's keyless CSV endpoint is bot-gated (JS proof-of-work) — swapped to Yahoo v8; its `meta`
   object carries present-day price and is never read (canary test enforces).
2. The CDX query shape (`from=0&collapse=digest`) took 68s server-side — bounded to `limit=-4` (4s).
3. archive.org hard-blocks fake-browser UAs (HTTP 498) while Yahoo requires one — per-host UA policy.
4. Scrubber missed ISO-8601 datetimes (P5, self-caught by the drone).
5. A mock dry-run contaminated the persistent shared cache before a live pilot (P5, self-caught,
   wiped; hazard class noted for a future guard).

## The three leak categories (one was discovered, not designed)

Weight-level (post-cutoff window + contamination probes) and tool-level (the proxy) were the
design. **Harness-ambient** was found empirically: claude -p injects the real date via
system-reminder below every flag's reach; the P3 haiku player noticed it in thinking and chose to
play along. P4 proved pi closes this outright (full system-prompt replacement + kill switches +
bare agent dir): zero real-date/real-env content in player-visible context, verified by the agent
and re-verified independently by the manager, re-confirmed under live P6 load. pi is the
canonical leak-free player harness.

## The experiment (docs/results/, full artifacts in local runs/)

(claude+opus) vs (pi+glm-5.2), 8 trading dates Jun-Jul 2026 x AAPL/MSFT/NVDA, one shared
persistent world (proven: 43->43 cache continuity, 16/95 of arm B's calls served from arm A's
writes). Contamination probes: both models PASS (refused to fabricate, cited cutoffs).

- Arm B (pi+glm-5.2): 50.0% accuracy, mean Brier 0.2631
- Arm A (claude+opus): 33.3% accuracy, mean Brier 0.2773
- Both worse than the 0.25 coin-flip baseline; n=24/arm, suggestive only, no p-values.

**Stack fingerprint (unplanned finding):** opus called `dm_wayback_fetch` ZERO times across every
claude-harness run in this repo's history; glm-5.2 used it on 6/8 dates. Tool-selection style is
a measurable stack property, visible only under identical frozen worlds.

## Infrastructure fixed along the way

- pi-queue's deepseek lane un-broken: pi 0.83.0 sends the models.json apiKey env-var NAME
  literally; the launcher now appends `--api-key` (cmd-expanded, never on disk) for deepseek/*.
  Verified end to end; P6-pre was the lane's first real code unit.
- Queue discipline added: agent-lane briefs live as `briefs/*.HOLD.md`, never in `todo/`, after a
  dispatch race nearly handed a running agent's brief to a drone.

## Where to pick up (cortex task 446de4e5, active)

P7 = the DM-creator compiler skill (deliberately NOT started: owner-heavy design feeding the
workshop/KEV material). P8 = tier-3 curator (deepseek's DM seat). Tier-4 recursion parked.
Known residuals, accepted + documented: tier-1b ranking leak; claude-lane ambient tell (use pi
for leak-sensitive arms); search snippets' month-day fragments now redacted conservatively.
