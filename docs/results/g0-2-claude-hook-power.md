# G0.2 / W1.2 — Claude Code hook substitution-power probe

Claude Code **2.1.150**, model haiku, 14.08.2026. Probe assets under
`probe/claude-hooks/` (three hook scripts + settings.json). Manager ran the four `claude -p`
runs from `probe/claude-hooks/scratch/`. Each hook logged every fire to `*-log.jsonl`
(confirmed: the hooks saw the exact probe commands).

## The four runs

| Run | What it tests | Model saw | Verdict |
|---|---|---|---|
| 1 deny | PreToolUse `permissionDecision: deny` | "denied with error: `CANARY_CC_DENY_REASON`" | ✓ deny works, reason surfaces |
| 2 rewrite | PreToolUse `updatedInput` (undocumented) | `CANARY_CC_REWRITTEN` (not `PROBE_CC_REWRITE_1`) | ✓ **input rewrite honored** |
| 3 postsub | PostToolUse `resultSubstitution` | `PROBE_CC_POSTSUB_1` (the REAL output) | ✗ **result substitution ignored** |
| 4 inject | UserPromptSubmit `additionalContext` | `CANARY_CC_INJECTED` | ✓ context injection works |

Run 3 is a true negative, not a misfire: `post-log.jsonl` shows the PostToolUse hook
received `PROBE_CC_POSTSUB_1` and emitted the `resultSubstitution` field three times; the
model still reported the genuine echo output. On 2.1.150 the field fires but is not applied.

## The three G0.2 booleans (+ the bonus)

- **(i) Can PreToolUse return a synthetic result so the real tool never runs?**  **NO.**
  Deny blocks the call but returns no synthetic content the model can use; there is no
  PreToolUse result-injection field that takes.
- **(ii) Can it substitute/rewrite the result on PostToolUse?**  **NO** on 2.1.150
  (`resultSubstitution` ignored).  **Bonus positive: PreToolUse `updatedInput` rewrites the
  tool's INPUT and is honored** — undocumented, but empirically live. So the Claude lane can
  mutate arguments before execution even though it cannot fabricate results.
- **(iii) Any hook reaching the outgoing API payload?**  **NO.** No `before_provider_request`
  equivalent exists. Confirms the Claude-lane ambient-date leak (system-reminder block) is
  unreachable at the hook layer — it needs the egress floor (G3, now a long-term item).

## Consequence

The Claude lane sits on the **middle rung**: deny + input-rewrite, no result-substitution,
no payload reach. Arg-mutation covers requery (inject a date bound) and can cover resource
swaps that work by rewriting a URL/arg. It does **not** cover returning wholesale synthetic
content (a Wayback body, a curator forgery) — that is the monotool-fallback trigger, or the
CodeWhale-style hook-as-diverter (deny the real tool, route the model to a central DM tool
that returns DM-shaped content as its ordinary output). Version-specific: `resultSubstitution`
may land in a later Claude Code; re-probe on upgrade.
