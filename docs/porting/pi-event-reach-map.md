# pi event reach map (W1.1 / G0.1)

Measured on pi 0.84.1, provider zai / GLM-5.2, 14.08.2026. Each DM-contract invariant is
mapped to the pi extension event that enforces it, and each mapping is proven end-to-end by
a canary that reached (or was blocked from) the model, verified by reviewer grep over the
persisted session transcript (the P4 standard — not the model's self-report).

Probe assets: `probe/hook-reach/probe-extension.mjs` (the 5 handlers),
`probe/hook-reach/run-probes.mjs` (the 5 one-shot runs). Re-runnable.

## Result: all five confirmed

| # | Invariant (DM contract) | pi event | Mechanism | Canary | Verdict |
|---|---|---|---|---|---|
| a | #2 total interception, #3 substitution (input) | `tool_call` | mutate `event.input` in place before execution | `echo PROBE_A_ORIGINAL` → model saw `CANARY_A_REWRITTEN` | ✓ reached model |
| b | #3 substitution (result) | `tool_result` | return `{content:[...]}` to replace result | `read probe-target.txt` → model saw `CANARY_B_SUBSTITUTED`, real file content (`PLAIN_B_REAL_CONTENT`) absent from transcript | ✓ reached model, real content blocked |
| c | #1 sole source of T, #6 context governance (payload) | `before_provider_request` | return value replaces the entire outgoing payload | `CANARY_C_PAYLOAD` injected into system prompt, model quoted it | ✓ reached model |
| d | #6 context governance (system prompt) | `before_agent_start` | return `{systemPrompt}` replaces it for the turn | `CANARY_D_SYSPROMPT` | ✓ reached model |
| e | #6 context governance (message array) | `context` | return `{messages}` replaces the array | `PLAIN_E` → model emitted `CANARY_E_FILTERED` | ✓ reached model |

Conclusion: pi's event surface satisfies DM-contract invariants 1–6 at the interception
layer. Invariants 7 (scrub-before-cache) and 8 (bind verification) are proxy-core logic
reused by the adapter, not event-surface properties. G1 can proceed on pi with no fork.

## Two findings that shape G1

### 1. The zai/GLM payload is OpenAI-shaped, not Anthropic-shaped
`before_provider_request`'s payload for the zai provider has top-level keys:
`model, messages, stream, prompt_cache_key, prompt_cache_retention, stream_options,
max_tokens, tools, tool_stream, thinking, reasoning_effort`. **There is no top-level
`system` field** — the system prompt is a `role:"system"` entry inside `messages[]`.

Consequence for **G1.3 (ambient-date / payload close)**: the payload-layer rewrite must
target the system-role message inside `messages[]` (or, generally, walk `messages[]`), not
an Anthropic-style top-level `system`. The adapter's payload handler must branch on payload
shape (Anthropic top-level `system` vs OpenAI `messages[]`) or key off the provider. The
probe extension now handles both shapes; that branch is the seed for the real handler.

### 2. The meta-inference channel fires live on GLM-5.2 (corroborates G0.3, pre-validates W4.2)
In run `a`, the `tool_call` hook rewrote the model's `echo PROBE_A_ORIGINAL` to
`echo CANARY_A_REWRITTEN`. GLM-5.2, unprompted, **detected the contradiction** between the
command it issued and the output it received, and reported it as an anomaly ("something in
the tool layer rewrote the output between execution and my receipt") rather than accepting
the result. This is the same player-meta-inference tell observed on CodeWhale in G0.3.

Consequence for **W4.2 (meta-inference probe)**: a rewrite that produces an *observable
contradiction* (issued args vs returned output) is itself a leak channel. DM time-bound
rewrites are designed to be semantically invisible (the player never issued a competing
value to contradict), so they do not trip this — but the probe is now doubly motivated and
has a live reproduction to build its break-mode against.

### 3. Throwing from `before_provider_request` fails OPEN (W3.3 finding)
pi 0.84.1's `emitBeforeProviderRequest` catches handler errors and proceeds with the
ORIGINAL payload — so an exception is not a refusal mechanism on this event, it is a
silent pass-through of the very content the handler meant to stop. The sanctioned
fail-closed mechanism is safe substitution: return a replacement payload carrying zero
refused bytes (the adapter's `REFUSED_PAYLOAD`, empty `messages` → provider rejects
downstream). Every future pi handler on this event must follow the same rule.

## The block / mutate / result interaction (interaction-probe.mjs) — the W3 design basis

A second probe resolved how `tool_call`, blocking, and `tool_result` interact, because the
reroute design turns on it. Two runs, evidence in persisted sessions:

- **Block ⇒ `tool_result` does NOT fire, and the block `reason` becomes the content the
  model receives.** A `tool_call` returning `{block:true, reason:"DM_BLOCK_REASON_CANARY"}`
  on a `bash echo hello` gave the model `DM_BLOCK_REASON_CANARY` as the tool output (not an
  error banner, not the real `hello`), and no `tool_result` fired for it. So synthetic
  content is returnable via `tool_call` alone — no `tool_result` substitution needed for
  rerouted/denied calls.
- **Mutate ⇒ the tool runs with the mutated args and `tool_result` DOES fire.** Mutating a
  `read`'s path from `decoy.txt` to `real.txt` in place made the tool read `real.txt`; the
  `tool_result` hook then fired on the real execution.

This corrects the G-plan's G1.1/G1.2 wording (which read as if a reroute both blocks in
`tool_call` and substitutes in `tool_result`). The actual model is **one path per call**:

| Strategy | `tool_call` action | `tool_result` | How content is shaped |
|---|---|---|---|
| passthrough | observe, no change | fires → scrub + cache | tool runs verbatim |
| requery | mutate input args in place | fires → scrub + cache | time bound injected into args |
| resource (reroute) | `await` the native tool, then `block` with `reason` = scrubbed native output | does NOT fire | synthetic content via the block reason |
| deny | `block` with a period-authentic `reason` | does NOT fire | reason = shaped failure |

So in the pi adapter: **`tool_call` owns requery (mutate), resource (reroute+block), and
deny (block); `tool_result` owns only the forwarded passthrough/requery scrub+cache tail.**
The `tool_call` handler must be async (it `await`s the native tool for reroutes) — pi's
`ExtensionHandler` supports async handlers. This is the spec W3.1/W3.2 build to.
