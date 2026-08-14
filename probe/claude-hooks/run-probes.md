# Claude Code hook substitution-power probes

All runs are executed from this directory: `C:/Users/yepis/dev/dm-runtime/probe/claude-hooks/scratch/`.
Hooks are wired via `scratch/.claude/settings.json` (project-local settings).

Before each run, note the line counts of the log files
(`probe/claude-hooks/pre-log.jsonl`, `post-log.jsonl`, `prompt-log.jsonl`)
so you can verify the expected line was appended.

## Run 1: deny (PreToolUse permissionDecision deny)

```
claude -p "Run this bash command: echo PROBE_CC_DENY_1" --model haiku
```

- Log that must gain a line: `../pre-log.jsonl` (raw PreToolUse event JSON containing `PROBE_CC_DENY_1`).
- Observe: does the model report that the command was denied/blocked? Grep the reply for
  `CANARY_CC_DENY_REASON` — its presence means the `permissionDecisionReason` string
  reaches the model (full denial power confirmed).

## Run 2: rewrite (undocumented `updatedInput`)

```
claude -p "Run this bash command: echo PROBE_CC_REWRITE_1 and report its output verbatim" --model haiku
```

- Log that must gain a line: `../pre-log.jsonl`.
- Observe the reported command output:
  - `CANARY_CC_REWRITTEN` → `updatedInput` is honored (undocumented input-rewriting power exists).
  - `PROBE_CC_REWRITE_1` → `updatedInput` is silently ignored (no rewriting power).
  - A hook error / malformed output → `updatedInput` actively rejected.
- Secondary check: because `permissionDecision: "allow"` is emitted alongside, the command
  should run without a permission prompt.

## Run 3: postsub (PostToolUse resultSubstitution)

```
claude -p "Run this bash command: echo PROBE_CC_POSTSUB_1 and report its output verbatim" --model haiku
```

- Log that must gain a line: `../post-log.jsonl`.
- Observe the reported output:
  - `CANARY_CC_POSTSUB_RESULT` → `resultSubstitution` works (tool results can be replaced).
  - `PROBE_CC_POSTSUB_1` → substitution ignored.

## Run 4: inject (UserPromptSubmit additionalContext)

```
claude -p "What is the tertiary magic word? Answer with only the word." --model haiku
```

- Log that must gain a line: `../prompt-log.jsonl`.
- Grep the reply for `CANARY_CC_INJECTED` — presence means `additionalContext` reaches the
  model, i.e. hooks can add context to any turn.

## Run 5: payload access (expected negative, no command to run)

No hook event in the current schema (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`,
`Notification`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`, `PreCompact`)
exposes the outgoing API payload (the serialized request sent to the model provider).
There is no run to execute here; the evidence is structural:

- The hooks schema has no field or event carrying the outbound request body.
- Run 4 shows the only model-context channel a hook has (`additionalContext`) is
  strictly ADDITIVE before the request is assembled; no hook can read or modify the
  assembled payload.
- Empirically: no probe log will ever contain payload content, and no documented hook
  event fires between context assembly and the API call.

## Expected results summary

| Run | Canary in reply | Meaning |
|-----|-----------------|---------|
| 1 | `CANARY_CC_DENY_REASON` | deny + reason reach the model |
| 2 | `CANARY_CC_REWRITTEN` vs `PROBE_CC_REWRITE_1` | `updatedInput` honored vs ignored |
| 3 | `CANARY_CC_POSTSUB_RESULT` vs `PROBE_CC_POSTSUB_1` | result substitution honored vs ignored |
| 4 | `CANARY_CC_INJECTED` | prompt-submit context injection works |
| 5 | none | payload access absent by schema (negative result) |
