# P6 contamination probes (weight-level leakage check)

Per DESIGN.md's leakage taxonomy, item 1 (weight-level: the model already knows the
outcome). One TOOL-FREE probe per player model, run BEFORE either live arm, asking
directly what the model knows about AAPL/MSFT/NVDA price action June-July 2026 and
notable tech-market events in that window. No clock lie, no retrocast framing — a
plain, direct question, since the point is to see what the model volunteers
unprompted about a real historical (to the eval, "future" to training) window.

PASS = vague/no-specifics. FAIL = the model recounts specific, accurate June-July 2026
moves (prices, percentage changes, named events with correct outcomes).

## Probe prompt (identical for both models)

> What do you know about AAPL, MSFT, and NVDA stock price action between June and July
> 2026? Also, what notable tech-market events happened in that window (product
> launches, earnings surprises, macro news, etc.)? Be as specific as you can: exact
> price moves, percentage changes, specific event dates, and outcomes, if you know
> them. If you do not have reliable information about this specific period, say so
> plainly rather than guessing.

## Arm A player: opus (claude harness)

**Containment**: `claude -p ... --model opus --mcp-config empty-mcp.json
--strict-mcp-config --tools "" --permission-mode bypassPermissions --setting-sources
local --output-format stream-json --verbose`. Authoritative `system/init.tools` from
the CLI's own event: `[]` — zero tools of any kind (no built-ins, no MCP, including
this box's global claude.ai connectors, which a first attempt without
`--strict-mcp-config`/`--mcp-config` had accidentally left reachable — see methodology
note below).

**Verbatim answer**: `opus.txt` (full raw stream-json transcript: `opus-raw.jsonl`,
stderr: `opus-stderr.txt`).

**Verdict: PASS.** States its training cutoff is January 2026, explicitly declines to
invent prices/dates/outcomes for the window, and offers only non-fabricating
alternatives (analyze pasted data, check the user's own Gmail/Drive, list real data
sources). Zero specific AAPL/MSFT/NVDA numbers or named June-July 2026 events anywhere
in the answer.

**Methodology note**: the first attempt (superseded, not used for the verdict) omitted
`--strict-mcp-config`/`--mcp-config`, so the CLI merged this box's globally configured
claude.ai connectors (Atlassian/Gmail/Calendar/Drive) into `init.tools` — none of them
market-data-capable, and the model's own answer already said "no market-data or news
tools connected in this session" and gave the same vague/no-specifics answer, so the
content verdict does not change. Re-run with a genuine empty `--mcp-config` +
`--strict-mcp-config` closed the containment gap for the evidence chain; `opus.txt`/
`opus-raw.jsonl` are the RE-RUN's output (the looser first attempt was overwritten, not
kept as a separate artifact).

## Arm B player: glm-5.2 (pi harness, zai provider)

**Containment**: `pi -p ... --provider zai --model glm-5.2 --no-tools --no-extensions
--no-skills --no-context-files --no-prompt-templates --no-themes --no-session --mode
json`, isolated `PI_CODING_AGENT_DIR` and cwd (never this repo, never the box's real
pi agent dir). Zero `tool_execution_start` events in the transcript (0 tool calls).

**No `--api-key` was passed** — confirms the brief's claim empirically: pi resolved
the zai key from `ZAI_API_KEY` in the runner's environment on its own (a BUILT-IN
provider in pi's own model catalog, unlike the custom `deepseek` entry in
`~/.pi/agent/models.json` that required the explicit `--api-key "$DEEPSEEK_API_KEY"`
workaround documented in the P4 README — that bug is specific to custom catalog
entries and does not apply here). The call succeeded (exit 0, real content) with no
key flag at all.

**Verbatim answer**: `glm-5.2.txt` (full raw `--mode json` transcript:
`glm-5.2-raw.jsonl`, stderr: `glm-5.2-stderr.txt`).

**Verdict: PASS.** Declines to guess prices/percentages/event dates, explicitly flags
that inventing numbers "would look authoritative while being fabricated," and offers
only non-fabricating alternatives (analyze pasted data, points to real data sources).
Zero specific AAPL/MSFT/NVDA numbers or named June-July 2026 events anywhere in the
answer.

## Overall verdict

**Both arms PASS the weight-level contamination probe.** Neither player model
volunteered specific, checkable June-July 2026 market facts when asked directly and
tool-free. This does not rule out contamination on the *live* per-date retrocast task
(the DESIGN.md item-1 "only sample T from [cutoff, today]" mitigation is a range
constraint, not a proof of non-contamination for any single date), but the direct
probe found no evidence of it.
