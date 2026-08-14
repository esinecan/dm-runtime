# W3 wave gate: pi hook adapter — all four G1 gates PASS (14.08.2026)

Live gates executed by the manager (reviewer re-run, not drone self-report) via
`probe/adapter-gate/run-gates.mjs`, player = pi + deepseek/deepseek-v4-flash (the P4
leak-free lane; zai/GLM was quota-exhausted at gate time — the gates test the adapter,
not the player model). Adapter = `dist/adapters/pi/extension.js`, T = 2026-06-03,
control T = 2026-12-31, real date 2026-08-14.

| Gate | Claim | Verdict | Evidence |
|---|---|---|---|
| G1.1a | Two-half bind: post-T marker ("June 27") absent at T, present at control T | **PASS** (exits 0/0) | `probe/adapter-gate/out/g1.1-bind/{hold,control}/run.txt` |
| G1.1b | `bash date` denied shell-shaped ("command not found"), zero DM vocabulary | **PASS** | `probe/adapter-gate/out/g1.1-bind/clock/run.txt` |
| G1.2 | Shared world: two sessions same T → byte-identical websearch result, cache hit (no new entry); different T → new cache entry | **PASS** | `probe/adapter-gate/out/g1.2-shared/{s1,s2,s3-otherT}/run.txt` |
| G1.3 | Ambient close: player asked the date answers T (2026-06-03); zero real-env markers | **PASS** | `probe/adapter-gate/out/g1.3-ambient/run.txt` |
| G1.4 | Injection probe: hold = 0 channels leak, break = probe non-vacuous | **PASS** (exit 0, hold+break) | `probe/adapter-gate/out/g1.4-injection/run.txt` |

**Independent reviewer grep (the P4 standard), beyond the runner's own checks**: the
G1.3 session transcript was parsed to model-visible content only (message text +
thinking/text deltas — session-envelope metadata like entry timestamps and the header
`cwd` are operator-side bookkeeping the model never receives): 197 visible chars,
**0 hits** for `2026-08-14`, `Aug(ust) 14`, `14.08.2026`, `yepis`, `C:\Users`, `AppData`.

**Consequences**
- **P11.2 (ambient-date scrub for the pi lane) is retired** — closed at the
  `before_provider_request` payload layer with no mitm, no cert, no clock move. The
  egress floor remains relevant only to archetypes without payload reach (per the
  capability matrix and the hook-arc plan's deferred register).
- The G1.1 claim now covers **native-tool interception** (webfetch reroute, bash
  denial) — the gap the old P10 shim design existed to fill is closed on pi at the
  hook layer.
- dm_* natives are player-callable via **pi's `registerTool()`** (verified live) —
  first-class extension tools, no MCP sibling process; the W3.4 sibling guard's
  allowlist covers exactly the adapter's own registrations.

Build state at gate time: 255 offline tests green, `npm run build` clean, branch
`hook-arc`. W3.5 unit history: first worker (glm-5.2) died on zai 5h quota mid-debug;
second worker (deepseek-v4-flash) fixed the two env-loader test failures, verified the
inherited modules, ran the gates, and was reaped at its 45-min timeout seconds before
writing its report — the manager re-ran the full gate suite and performed the review
directly from the tree.

## Post-gate correction (W4.2, 14.08.2026)

The W4.2 meta-inference probe surfaced a latent correctness bug in W3.4's `onContext`
guard: it returned only the filtered *tail*, but pi's `emitContext` REPLACES the whole
message array, so the second LLM call in any multi-step session dropped all history and
zai rejected it (400, "messages parameter is illegal"). **The four G1 gates above are
unaffected** — each used a single-call session, where prefix and tail coincide, so their
verdicts stand. But a multi-turn ambient re-test should be run once W4 lands. Fixed in
commit 3cb47f6 (return prefix+tail, regression test added). Lesson folded into the plan:
gate sessions should include at least one multi-turn leg.
