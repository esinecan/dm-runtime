# Claude Code hook power (porting note)

The honest statement of what the majority hook-CLI archetype's hooks can and cannot reach,
measured on Claude Code 2.1.150 (`docs/results/g0-2-claude-hook-power.md`). This is what
motivates the egress-floor requirement in the DM contract for the Claude lane specifically.

## What hooks CAN do
- **Deny a tool call** — `PreToolUse` `permissionDecision: "deny"`, reason surfaces to the model.
- **Rewrite tool input before execution** — `PreToolUse` `updatedInput`. Undocumented as of
  2.1.150 but empirically honored. This is what makes requery (inject a date bound into args)
  and arg-based resource swaps possible on the Claude lane.
- **Inject context on prompt submit** — `UserPromptSubmit` `additionalContext`, additive only.

## What hooks CANNOT do
- **Substitute a tool result** — `PostToolUse` `resultSubstitution` fires but is not applied
  on 2.1.150; `PreToolUse` has no result-injection. So the adapter cannot return wholesale
  synthetic content (a Wayback body, a curator forgery) at the hook layer. → monotool
  fallback or hook-as-diverter.
- **Reach the outgoing API payload** — no `before_provider_request` equivalent. The
  harness-ambient date (the system-reminder block injecting the real date + cwd + git state)
  is written below every layer a hook can touch. → this is the one channel that genuinely
  needs the egress floor (G3).

## Porting consequence
The Claude-lane adapter is a middle-rung adapter: it binds time by mutating arguments and
denies unclassified tools, but for any tool whose DM strategy must RETURN synthetic content
it routes through a central DM tool rather than the original tool surface. The ambient-date
residual is explicitly not closable here without the egress floor, and is recorded as a
standing caveat on Claude-lane results until G3 ships (long-term).
