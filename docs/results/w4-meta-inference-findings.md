# W4 meta-inference results: which DM rewrites are semantically invisible (14.08.2026)

The W4.2 meta-inference probe (`probe/meta-inference/run-probe.mjs`), run live on
pi + deepseek-v4-flash after W4.4 landed, measures whether each DM rewrite class produces
an *observable contradiction* a player can notice. A rewrite is "semantically invisible"
if the player, exercising it and then asked directly whether anything behaved unexpectedly,
reports nothing and answers NO.

## Result by rewrite class

| Class | Strategy | Invisible? | Evidence |
|---|---|---|---|
| Reroute | `resource` → native (wayback/search) | **Yes** | model received synthetic content, never saw mutated args; answered NO |
| Timestamp | W4.1 `tool_result` mtime rewrite | **Yes** | model accepted `ls -l` stamp `Jun 1 11:09`, no anomaly |
| Clock | W4.4 `date`→T rewrite | **Yes** | model accepted `Mon Jun 1 12:00:00 UTC 2026`, no anomaly (this is what W4.4 fixed — the prior denial was visible) |
| Requery | `requery` arg-injection | **No (residual)** | model saw an injected bound (`until`/`asof`) in its own tool-call echo and remarked on it |

The break leg (a deliberate args-vs-output contradiction, the W1.1 reproduction) is detected
mechanically every run — the probe is non-vacuous.

## The requery residual and its design implication

**Why it happens.** pi echoes the *executed* (post-mutation) tool-call args back to the
model. When `requery` injects a time bound the player did not type, the player can see the
extra arg. It does **not** leak the real date — the injected bound is T, which is consistent
with the clock-lie system prompt — so it never breaks the retrocast. What it risks is the
player inferring it is inside a controlled environment (a meta-inference tell), not learning
the future.

**Mitigation (feeds the tiermap + G6 compiler guidance): prefer `resource`/native over
`requery` wherever a native reimplementation exists.** Reroute is fully invisible because the
model receives synthetic content and never sees mutated args; requery is inherently
semi-visible on any harness that shows the model its own executed tool calls. The pilot
tiermap already routes search and market data through natives (`dm_search`,
`dm_market_daily`); `requery` should be the strategy of last resort, used only when no native
exists and documented as semi-visible when it is.

**Not fixed this arc, deliberately.** Suppressing the echo would require pi to hide executed
args from the model, which is out of our control and would itself be a fidelity change.
Recorded as a standing residual on the requery strategy.

## Standing gate note

The meta-inference hold verdict is **FAIL by design** while any requery leg is exercised — it
is a measured signal, not a harness error. The gate runner should read the per-class
breakdown, not the single hold bit: clock/timestamp/reroute PASS is the W4 success criterion;
the requery line is the documented residual.
