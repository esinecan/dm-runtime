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
