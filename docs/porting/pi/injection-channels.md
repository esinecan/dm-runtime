# pi injection-channel census (W3.4 / G1.4)

Measured against pi 0.84.1 extension-event type declarations
(`dist/core/extensions/types.d.ts` of the installed `@earendil-works/pi-coding-agent`
package), read directly — not guesswork. This table is the deliverable other
archetypes' ports reproduce: every pi event that can ADD or ALTER model-visible
context, each with a governance decision, the enforcing module, and residual
risk. Events ruled non-injecting are listed with the reason, because
completeness beats brevity.

Governance decisions: **own** (the adapter is the sole legitimate writer on
this seam), **scrub** (content may flow but is rewritten/redacted), **deny**
(nothing may flow), **observe** (no write path exists; watch only).

## Injection channels (can add/alter model-visible context)

| pi event | What it can inject | Decision | Enforcing module | Residual risk |
|---|---|---|---|---|
| `before_agent_start` (result `message`) | An arbitrary CustomMessage appended to the conversation for the turn | own — adapter never returns `message`; foreign customs dropped downstream | `src/adapters/pi/channels.ts` (`onBeforeAgentStart` + `onContext` role filter) | A sibling's `message` is pushed by the runner regardless of handler order; it only dies in the `context` filter, i.e. one LLM call later it is model-visible ONLY if `context` filtering is bypassed. Arbitrary TEXT in an injected message carries no date to scrub — the role filter is the only barrier. |
| `before_agent_start` (result `systemPrompt`) | Replacement system prompt for the turn; sibling results are CHAINED | scrub — adapter rewrites post-T dates out of whatever prompt text reached it and returns the rewrite | `src/adapters/pi/channels.ts` (`onBeforeAgentStart`), reinforced at the wire by `payload.ts` (W3.3) | Arbitrary canary text without a post-T date survives date rewriting; a sibling loading AFTER the adapter chains on top of the scrubbed prompt and nothing downstream can tell. Only the sibling guard + runner discipline (`--no-extensions`) close this. |
| `context` (result `messages`) | Wholesale replacement of the message array the LLM sees | own + scrub — adapter returns the filtered + scrubbed array; only `user`/`assistant`/`toolResult` and adapter-namespaced (`dm:`) customs survive; prefix invariance against the previously approved array; at most one new user-role message per LLM call | `src/adapters/pi/channels.ts` (`onContext`) | (1) A sibling loading after the adapter receives the filtered array and can return its own `messages` — the adapter's filter is last-writer-wins only when it loads LAST (runner must order `-e <sibling> -e <adapter>`). (2) A first-turn user-role injection indistinguishable from the player's input cannot be provenance-filtered (mitigated by the one-user-message-per-pass cap). (3) Dropping `compactionSummary`/`branchSummary` messages breaks long compacted sessions — accepted degradation under the retrocast profile (short scripted runs). |
| `resources_discover` | Additional skill / prompt-template / theme paths; a smuggled SKILL.md reaches the system prompt | deny — adapter contributes nothing; asserts the retrocast profile structurally | `src/adapters/pi/channels.ts` (`onResourcesDiscover`) | The runner MERGES sibling contributions; a sibling's paths cannot be revoked from this handler. Structural coverage is `--no-skills --no-context-files --no-prompt-templates --no-themes` + the sibling guard. |
| `session_start` (via sibling extension) | Not itself a write path, but the point where sibling presence is asserted | own — fail-close the session if another extension's surface (commands, tools) is observed | `src/adapters/pi/channels.ts` (`onSessionStart`) | Detection is BEST-EFFORT: pi 0.84.1 exposes no API to enumerate loaded extensions. A sibling that registers no command and no tool is undetectable via the sanctioned API. Runners must still pass `--no-extensions` + this adapter alone. |
| `input` (result `action:"transform"`) | Rewrites the player's submitted text before the agent loop | scrub — adapter (when wired) scrubs the final chained text; player-authored otherwise | `src/adapters/pi/channels.ts` census ruling; wiring optional per host | Arbitrary appended TEXT by a sibling survives date scrubbing; the transform chain cannot be denied from inside (no access to pre-chain text). Same last-writer-wins ordering caveat as `context`. |
| `tool_call` (input mutation / block reason) | Mutation of tool arguments (model-visible as its own tool-call echo) and substitution of the model-visible result via `block.reason` | own (model-authored args; adapter-mutated requery bounds are period data) + scrub of substituted reasons | `src/adapters/pi/request.ts` (W3.1) | A SIBLING can mutate `event.input` of any tool; bash passthrough output is scrubbed only at `tool_result`/payload layers; the mutated ARGS text itself is model-visible pre-execution. Sibling-guard residual. |
| `tool_result` (result `content`) | Wholesale substitution of a tool's model-visible output | own + scrub | `src/adapters/pi/result.ts` (W3.2) | A sibling handler chained after the adapter's can substitute content again (last-writer-wins). Sibling-guard residual. |
| `before_provider_request` (payload replacement) | Replacement of the ENTIRE outgoing provider payload | own + scrub (ambient-date channel; safe-substitution refusal) | `src/adapters/pi/payload.ts` (W3.3) | Same chaining caveat: a sibling after the adapter replaces the guarded payload wholesale. Sibling-guard residual. |
| `sendMessage` / `sendUserMessage` (ExtensionAPI, not an event) | Any extension can push a custom/user message into the session at any time | own — messages land in the array and are filtered at `context` | `src/adapters/pi/channels.ts` (`onContext`) | Same as the `context` residuals; `sendUserMessage` user-role injections hit the one-per-pass cap. |

## Events ruled non-injecting (with reason)

| pi event | Reason |
|---|---|
| `project_trust` | Trust decision only; no model-visible write path. |
| `session_info_changed`, `session_before_switch`, `session_before_fork`, `session_shutdown`, `session_tree` | Session lifecycle / UI; no model-visible write path. (`session_before_compact` CAN inject: see below.) |
| `session_before_compact` (result `compaction`, `summary`, `customInstructions`) | Compaction summary text becomes model-visible via the `compactionSummary` message → INJECTING. Ruled: the `context` filter drops `compactionSummary`/`branchSummary` roles (fail-closed provenance); adapter never supplies its own. Residual: same sibling chain caveats as `context`; compacted long sessions degrade. (Listed here because the naive classification "lifecycle event" is wrong — the summary text is the channel.) |
| `before_provider_headers` | HTTP headers only; never model-visible. |
| `after_provider_response` | Post-response observation only; return value ignored. |
| `agent_start` / `agent_end` / `agent_settled` | Notification only; no result shape (`agent_end` carries messages read-only). |
| `turn_start` / `turn_end` | Notification only; no result shape. |
| `message_start` / `message_update` | Streaming observation; no result shape. |
| `message_end` (result `message`) | Can REPLACE the finalized assistant message → technically a write path, but the replacement is the model's own output for the turn; a sibling could swap in arbitrary text. Ruled: scrub-class; enforced downstream because the replaced message re-enters via `context` on the next call (prefix invariant freezes approved assistant text after first approval). Residual: within-turn swap before approval — sibling-guard residual. (Listed here for completeness; no dedicated handler.) |
| `tool_execution_start` / `tool_execution_update` / `tool_execution_end` | Execution telemetry only; no result shape (the model-visible result flows through `tool_result`, governed above). |
| `model_select` / `thinking_level_select` | Selection side-effects on which model runs — a model-capability channel, not a content channel. Out of scope for the T-freeze contract (the runner pins the model). |
| `user_bash` (result `result`) | Replaces the `!`-command execution record; `bashExecution` role messages are dropped by the `context` filter (`excludeFromContext` or not) → non-injecting UNDER THIS ADAPTER, enforced by `onContext`. |
| `registerTool` / `registerCommand` / `registerFlag` / `registerProvider` (ExtensionAPI) | Surface-shaping, not message content. `registerTool` descriptions reach the system prompt — covered by `session_start` sibling guard (any non-builtin tool is foreign evidence). `registerProvider`/`streamSimple` could bypass W3.3 by hijacking transport — runner discipline (`--no-extensions`) + sibling guard are the answer; recorded as the strongest remaining reason the adapter must be the only loaded extension. |
| UI surface (`ui.*`, widgets, renderers, themes) | Human-visible only; never model-visible. |

## Enforcement summary

Layered, with the census explicit about which layer is load-bearing:

1. **Runner discipline** (load-bearing): `--no-extensions` + this adapter as the
   only `-e`; `--no-skills --no-context-files --no-prompt-templates --no-themes`.
2. **Sibling guard** (`onSessionStart`, fail-close): detects extensions that
   register commands or tools. Best-effort by necessity (no enumeration API in
   pi 0.84.1) — the census records this honestly.
3. **Per-channel guards** (`channels.ts`): defense in depth — role filter +
   prefix invariant + date scrub on `context`; seam ownership + date rewrite on
   `before_agent_start`; deny-all on `resources_discover`.
4. **Existing modules**: `request.ts` (tool_call), `result.ts` (tool_result),
   `payload.ts` (before_provider_request) — W3.1/W3.2/W3.3.

Adversarial proof: `probe/injection/probe-injector.mjs` (hostile extension
attempting a canary through every census channel above) +
`probe/injection/run-probe.mjs` (hold: guards on, canary must reach the model
through ZERO channels; break: `DM_DISABLE_CHANNEL_GUARDS=1`, canary must reach
through >= 1). Offline guard logic: `test/adapters/pi-channels.test.ts`.
